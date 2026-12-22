import { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { crc32, inflateSync } from 'node:zlib'
import { execBatchFile, spawnBatch } from '@wrenyard/execution'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { captureAcceptance, renderTerminalPng, verifyAcceptanceArtifact, verifyEvidenceSourcePath } from '../lib/core/router/acceptance.mts'
import { registerCoreHandlers } from '../lib/server/handlers/core.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string
let evidenceDir: string
let rpc: RpcRouter
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof fs>()
  return { ...actual, open: vi.fn(actual.open) }
})
vi.mock('@wrenyard/execution', async importOriginal => {
  const actual = await importOriginal<typeof import('@wrenyard/execution')>()
  return { ...actual, execBatchFile: vi.fn(actual.execBatchFile), spawnBatch: vi.fn(actual.spawnBatch) }
})

const { open } = await vi.importActual<typeof fs>('node:fs/promises')
const image = await fs.readFile(new URL('../../../docs/images/agents.png', import.meta.url))

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'acceptance-evidence-')))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  evidenceDir = join(root, 'evidence', 'APP-1', '12345678', 'current')
  await fs.mkdir(evidenceDir, { recursive: true })
  rpc = new RpcRouter()
  registerCoreHandlers(rpc, { startedAt: Date.now(), workspaceRoot: root })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  await fs.rm(root, { recursive: true, force: true })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function pauseFileRead(path: string) {
  const entered = deferred<void>()
  const release = deferred<void>()
  let closed: Promise<void> | undefined
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await open(...args)
    if (args[0] === path) {
      const read = handle.read.bind(handle)
      const close = handle.close.bind(handle)
      let reads = 0
      vi.spyOn(handle, 'read').mockImplementation(async (...input) => {
        if (++reads === 2) {
          entered.resolve()
          await release.promise
        }
        return Reflect.apply(read, handle, input)
      })
      vi.spyOn(handle, 'close').mockImplementation(() => closed = close())
    }
    return handle
  })
  return { entered: entered.promise, resume: release.resolve, closed: () => closed }
}

function verifyCapture() {
  return captureAcceptance({ ticket: { key: 'APP-1', acceptance: null }, todoId: '12345678',
    worktree: root, attempt: 1, round: 0 })
}

// Evidence responsiveness spec: suspend a real file handle while the control RPC runs.
it.each(['unchanged', 'replaced', 'redirected'] as const)('keeps health requests responsive when the evidence file is %s during a read', async (scenario) => {
  const path = join(evidenceDir, 'preview.png')
  await fs.writeFile(path, image)
  const read = pauseFileRead(path)
  // Optional derivative tools may be absent. The original media is still collected.
  vi.mocked(execBatchFile).mockRejectedValue(Object.assign(new Error('Tool unavailable'), { code: 'ENOENT' }))
  let finished = false
  const pending = verifyCapture().finally(() => { finished = true })
  try {
    await Promise.race([read.entered, pending.then(() => { throw new Error('Capture finished before the second read') })])
    expect(await rpc.invoke('health.ping', {})).toMatchObject({ ok: true })
    expect(finished).toBe(false)
    if (scenario !== 'unchanged') {
      await fs.rename(path, join(root, 'original.png'))
      if (scenario === 'replaced') await fs.writeFile(path, image)
      else await fs.symlink(join(root, 'original.png'), path)
    }
  } finally { read.resume() }
  const result = await pending
  if (scenario === 'unchanged') {
    expect(result).toEqual([{ kind: 'screenshot', bytes: image.length, sha256: createHash('sha256').update(image).digest('hex'),
      width: image.readUInt32BE(16), height: image.readUInt32BE(20), uri: 'state://evidence/APP-1/12345678/attempt-1-round-0/preview.png' }])
  } else {
    expect(result).toEqual({ code: 'acceptance_failed', detail: 'Evidence changed during verification.' })
  }
  expect(read.closed()).toBeInstanceOf(Promise)
  await read.closed()
})

it('rejects incorrect magic bytes and out-of-directory paths', async () => {
  const invalid = join(evidenceDir, 'invalid.png')
  await fs.writeFile(invalid, Buffer.alloc(image.length, 0x41))
  const close = vi.fn()
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await open(...args)
    const release = handle.close.bind(handle)
    vi.spyOn(handle, 'close').mockImplementation(async () => { await release(); close() })
    return handle
  })
  await expect(verifyAcceptanceArtifact(invalid, evidenceDir)).rejects.toMatchObject({ code: 'invalid_acceptance_evidence', message: 'Unrecognized acceptance media format.' })
  expect(close).toHaveBeenCalledOnce()
  const external = join(root, 'external.png')
  const link = join(evidenceDir, 'link.png')
  await fs.writeFile(external, image)
  await fs.symlink(external, link)
  await expect(verifyAcceptanceArtifact(link, evidenceDir)).rejects.toMatchObject({ code: 'invalid_acceptance_evidence', message: 'Evidence must be inside the ticket evidence directory.' })
  expect(fs.open).toHaveBeenCalledOnce()
})

it('normalizes evidence sources and rejects paths outside the allowed roots', async () => {
  const worktree = join(root, 'worktree')
  const temporary = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'acceptance-global-tmp-')))
  await fs.mkdir(worktree)
  onTestFinished(() => fs.rm(temporary, { recursive: true, force: true }))
  const worktreeSource = join(worktree, 'agents.png')
  await fs.writeFile(worktreeSource, image)
  const roots = [worktree, evidenceDir]
  expect(await verifyEvidenceSourcePath(worktreeSource, roots)).toBe(await fs.realpath(worktreeSource))

  const temporarySource = join(temporary, 'temporary.png')
  await fs.writeFile(temporarySource, image)
  await expect(verifyEvidenceSourcePath(temporarySource, roots)).rejects.toMatchObject({
    code: 'invalid_acceptance_evidence', message: '证据源文件必须位于 Worker 工作树或单据 evidence 目录内。',
  })

  const outsideRoot = join(root, 'outside')
  await fs.mkdir(outsideRoot)
  onTestFinished(() => fs.rm(outsideRoot, { recursive: true, force: true }))
  const outsideSource = join(outsideRoot, 'outside.png')
  await fs.writeFile(outsideSource, image)
  await expect(verifyEvidenceSourcePath(outsideSource, roots)).rejects.toMatchObject({
    code: 'invalid_acceptance_evidence', message: '证据源文件必须位于 Worker 工作树或单据 evidence 目录内。',
  })
  const escape = join(root, 'escape.png')
  await fs.symlink(outsideSource, escape)
  await expect(verifyEvidenceSourcePath(escape, roots)).rejects.toMatchObject({
    code: 'invalid_acceptance_evidence', message: '证据源文件必须位于 Worker 工作树或单据 evidence 目录内。',
  })
})

it('serves a health request while the native renderer waits, then encodes a valid ASCII fallback on failure', async () => {
  const platform = process.platform
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  onTestFinished(() => { Object.defineProperty(process, 'platform', { value: platform }) })
  const input = deferred<string>()
  const fail = deferred<void>()
  const spawn = vi.mocked(spawnBatch).mockImplementation(() => {
    const child = new ChildProcess()
    const stdin = new PassThrough()
    child.stdin = stdin
    child.stdout = new PassThrough()
    let data = ''
    stdin.setEncoding('utf8').on('data', text => { data += text })
    stdin.once('end', () => input.resolve(data))
    void fail.promise.then(() => { child.emit('close', 1, null) })
    return child
  })
  let finished = false
  const pending = renderTerminalPng(['检查']).finally(() => { finished = true })
  try {
    const data = await Promise.race([input.promise, pending.then(() => { throw new Error('Native renderer was not invoked') })])
    expect(JSON.parse(data)).toEqual({ rows: ['检查'], scale: 2, margin: 16, width: 1312 })
    expect(spawn).toHaveBeenCalledWith('/usr/bin/osascript', expect.arrayContaining(['JavaScript']),
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'ignore'] }), 'evidence')
    expect(await rpc.invoke('health.ping', {})).toMatchObject({ ok: true })
    expect(finished).toBe(false)
  } finally { fail.resolve() }
  const png = await pending
  expect(png).toEqual(await renderTerminalPng(['??']))
  expect(png.subarray(0, 8)).toEqual(image.subarray(0, 8))
  const length = png.readUInt32BE(33)
  expect(png.toString('ascii', 37, 41)).toBe('IDAT')
  expect(png.readUInt32BE(41 + length)).toBe(crc32(png.subarray(37, 41 + length)))
  const pixels = inflateSync(png.subarray(41, 41 + length))
  expect(pixels).toHaveLength((1312 + 1) * 360)
  expect(pixels.includes(232)).toBe(true)
})

it('falls back to a decodable ASCII PNG when the native renderer emits error without close', async () => {
  const platform = process.platform
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  onTestFinished(() => { Object.defineProperty(process, 'platform', { value: platform }) })
  vi.mocked(spawnBatch).mockImplementation(() => {
    const child = new ChildProcess()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    queueMicrotask(() => { child.emit('error', Object.assign(new Error('spawn osascript ENOENT'), { code: 'ENOENT' })) })
    return child
  })
  const png = await renderTerminalPng(['检查'])
  expect(png).toEqual(await renderTerminalPng(['??']))
  expect(png.subarray(0, 8)).toEqual(image.subarray(0, 8))
  const length = png.readUInt32BE(33)
  expect(png.toString('ascii', 37, 41)).toBe('IDAT')
  expect(png.readUInt32BE(41 + length)).toBe(crc32(png.subarray(37, 41 + length)))
  const pixels = inflateSync(png.subarray(41, 41 + length))
  expect(pixels).toHaveLength((1312 + 1) * 360)
  expect(pixels.includes(232)).toBe(true)
})
