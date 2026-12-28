import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import type { WorkspaceDocEntry, WorkspaceDocReadResult } from '@wrenyard/protocol/workspace'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { registerCoreHandlers } from '../lib/server/handlers/core.mts'
import { createPiModelDirectory } from '../lib/daemon/services/pi-model-directory.mts'
import { registerModelSettingsHandlers } from '../lib/server/handlers/model-settings.mts'
import { registerWorkspaceDocHandlers } from '../lib/server/handlers/workspace-doc.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

// Pause or fail only the selected filesystem operation. All other I/O uses the temporary workspace.
vi.mock('node:fs/promises', async original => {
  const real = await original<typeof fs>()
  return { ...real, opendir: vi.fn(real.opendir), open: vi.fn(real.open), rename: vi.fn(real.rename), readFile: vi.fn(real.readFile) }
})
const realFs = await vi.importActual<typeof fs>('node:fs/promises')
const identity = { project: 'sample', kind: 'spec', name: '2026-01-03-plan' } as const
const rootPath = 'docs/specs/2026-01-03/plan.md'
const legacyDir = 'projects/sample/docs/specs'
const legacyPath = `${legacyDir}/${identity.name}.md`
const original = '---\nprojects: [sample]\n---\n# Plan\n> 状态：草案\n> 更新：2026-01-03\n'
const revision = original.replace('草案', '已完成')
let root: string
let configPath: string
let rpc: RpcRouter
let persistence: ReturnType<typeof createJsonlPersistence>

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'workspace-document-')))
  const stateRoot = join(root, 'state')
  configPath = join(root, 'config.json')
  await write('projects/sample/sample.wyproj', JSON.stringify({ name: 'sample', description: 'Sample project', hosts: { [hostname()]: root } }))
  persistence = createJsonlPersistence({ workspaceRoot: root, stateRoot })
  await persistence.init()
  rpc = new RpcRouter()
  registerCoreHandlers(rpc, { startedAt: Date.now(), workspaceRoot: root, envName: 'test' })
  registerWorkspaceDocHandlers(rpc, new WorkspaceDocService(root, createDocumentAuthority({ workspaceRoot: root, stateRoot, persistence })))
  registerModelSettingsHandlers(rpc, configPath, { directory: createPiModelDirectory(async () => ({ available: false, status: 'no_auth', models: [] })) })
})

afterEach(async () => {
  vi.resetAllMocks()
  await persistence.close()
  await fs.rm(root, { recursive: true, force: true })
})

async function write(path: string, text: string): Promise<void> {
  const file = join(root, path)
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function readDoc(name: string = identity.name): Promise<WorkspaceDocReadResult> {
  return rpc.invoke('workspace.doc.read', { ...identity, name }) as Promise<WorkspaceDocReadResult>
}

function updateDoc(base_version: string, content: string) {
  return rpc.invoke('workspace.doc.update', { ...identity, base_version, content })
}

function versionOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8)
}

it('keeps the probe responsive while merging and filtering documents in both layouts', async () => {
  await write(rootPath, original)
  await write(legacyPath, '# Shadowed\n')
  await write(`${legacyDir}/2026-01-04-plan.md`, original)
  await write('docs/reports/2026-01-03/report.md', original)
  await write('docs/specs/2026-02-30/invalid.md', original)
  for (let index = 0; index < 48; index++) {
    await write(`docs/specs/2026-01-03/other-${index}.md`, '---\nprojects: [another]\n---\n# Other project\n')
  }
  const entered = deferred<boolean>()
  const release = deferred<void>()
  vi.mocked(fs.opendir).mockImplementation(async (...args) => {
    if (args[0] === join(root, legacyDir)) {
      entered.resolve(true)
      await release.promise
    }
    return realFs.opendir(...args)
  })
  const list = rpc.invoke('workspace.doc.list', { project: identity.project, kind: 'spec' }) as Promise<{ documents: WorkspaceDocEntry[] }>
  try {
    expect(await Promise.race([entered.promise, list.then(() => false)])).toBe(true)
    await expect(rpc.invoke('health.ping', {})).resolves.toMatchObject({ ok: true })
    await expect(readDoc()).resolves.toMatchObject({ content: original, version: versionOf(original) })
  } finally {
    release.resolve()
    await list
  }
  expect((await list).documents).toEqual([
    { ...identity, path: rootPath, title: 'Plan', status: '草案', updated: '2026-01-03' },
    { ...identity, name: '2026-01-04-plan', path: `${legacyDir}/2026-01-04-plan.md`, title: 'Plan', status: '草案', updated: '2026-01-03' },
  ])
  await expect(readDoc('2026-01-04-plan')).resolves.toMatchObject({ content: original, version: versionOf(original) })
  await expect(readDoc('2026-01-03-other-1')).rejects.toMatchObject({ data: { code: 'missing' } })
})

it('rejects a second edit that read the old version while the first edit was saving', async () => {
  await write(rootPath, original)
  const path = join(root, rootPath)
  const saving = deferred<boolean>()
  const release = deferred<void>()
  const secondRead = deferred<boolean>()
  vi.mocked(fs.rename).mockImplementationOnce(async (from, to) => {
    saving.resolve(true)
    await release.promise
    await realFs.rename(from, to)
  })
  const { version } = await readDoc()
  const first = updateDoc(version, revision)
  let second: Promise<unknown> | undefined
  try {
    expect(await Promise.race([saving.promise, first.then(() => false)])).toBe(true)
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await realFs.open(...args)
      if (args[0] === path) secondRead.resolve(true)
      return handle
    })
    second = rpc.invoke('workspace.doc.edit', { ...identity, base_version: version, edits: [{ old: '# Plan', new: '# Other' }] })
    void second.catch(() => undefined)
    expect(await Promise.race([secondRead.promise, second.then(() => false)])).toBe(true)
    await expect(rpc.invoke('health.ping', {})).resolves.toMatchObject({ ok: true })
  } finally {
    release.resolve()
    await first
  }
  await expect(first).resolves.toMatchObject({ change: 'updated', version: versionOf(revision) })
  await expect(second).rejects.toMatchObject({ message: expect.stringContaining('before commit'), data: { code: 'conflict' } })
  await expect(fs.readFile(path, 'utf8')).resolves.toBe(revision)
  await expect(rpc.invoke('workspace.doc.delete', { ...identity, base_version: version })).rejects.toMatchObject({ data: { code: 'conflict' } })
})

it.each([
  { stage: 'file', code: 'write_failed', persists: false },
  { stage: 'directory', code: 'durability_failed', persists: true },
])('reports the file state when $stage sync fails', async ({ stage, code, persists }) => {
  if (stage === 'directory' && process.platform === 'win32') return
  await write(rootPath, original)
  const path = join(root, rootPath)
  const events: string[] = []
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await realFs.open(...args)
    const kind = args[0] === dirname(path) ? 'directory' : args[1] === 'wx' ? 'file' : undefined
    if (kind) {
      const sync = handle.sync.bind(handle)
      handle.sync = async () => {
        events.push(kind)
        if (kind === stage && events.filter(event => event === stage).length === 1) {
          throw Object.assign(new Error('Injected sync failure'), { code: 'EIO' })
        }
        await sync()
      }
    }
    return handle
  })
  vi.mocked(fs.rename).mockImplementationOnce(async (from, to) => {
    await realFs.rename(from, to)
    events.push('rename')
  })
  await expect(updateDoc(versionOf(original), revision)).rejects.toMatchObject({
    data: { code },
    message: expect.stringContaining(persists ? 'already changed' : 'before publishing'),
  })
  const final = persists ? revision : original
  expect(events).toEqual(persists ? ['file', 'rename', 'directory'] : ['file'])
  expect(await fs.readdir(dirname(path))).toEqual(['plan.md'])
  await expect(fs.readFile(path, 'utf8')).resolves.toBe(final)
  await expect(readDoc()).resolves.toMatchObject({ content: final, version: versionOf(final) })
  if (!persists) await expect(updateDoc(versionOf(original), revision)).resolves.toMatchObject({ version: versionOf(revision) })
})

it('answers the probe while waiting for the model config file', async () => {
  await write('config.json', JSON.stringify({ models: { default: { model: 'sample/default' } } }))
  const entered = deferred<boolean>()
  const release = deferred<void>()
  vi.mocked(fs.readFile).mockImplementationOnce(async (...args) => {
    expect(args[0]).toBe(configPath)
    entered.resolve(true)
    await release.promise
    return realFs.readFile(...args)
  })
  const read = rpc.invoke('config.models.get', {})
  try {
    expect(await Promise.race([entered.promise, read.then(() => false)])).toBe(true)
    await expect(rpc.invoke('health.ping', {})).resolves.toMatchObject({ ok: true })
  } finally {
    release.resolve()
    await read
  }
  await expect(read).resolves.toMatchObject({ slots: { default: { model: 'pi:sample/default' } } })
})
