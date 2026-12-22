import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { evidencePath } from '@wrenyard/paths/evidence'
import { expect, it, onTestFinished, vi } from 'vitest'
import { captureAcceptance } from '../lib/core/router/acceptance.mts'
import { clearWorkerMedia, workerContext, workerMediaDir } from '../lib/core/router/worker-context.mts'
import { writeWorkerEvidenceExtension } from '../lib/core/router/worker-evidence-extension.mts'
import { piArgs } from '../lib/daemon/execution/pi-runtime-service.mts'

// Fixed evidence inbox: the Worker keeps one path even as the archive advances.
it('isolates verified media and descriptions across rework, retries and same-round resumes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-rework-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const ticket = { key: 'APP-1', acceptance: null, project: null, labels: [], meta: null }
  const todoId = '12345678'
  const inbox = join(root, 'evidence', ticket.key, todoId, 'current')
  const image = new URL('../../../docs/images/agents.png', import.meta.url)
  const archives = []
  for (const [attempt, round] of [[1, 0], [1, 1], [2, 0]]) {
    await clearWorkerMedia(ticket.key, todoId)
    expect(readdirSync(inbox)).toEqual([])
    const item = join(inbox, 'e2e', 'e2')
    mkdirSync(item, { recursive: true })
    copyFileSync(image, join(item, 'preview.png'))
    const label = `attempt-${attempt}-round-${round}`
    writeFileSync(join(item, 'preview.md'), label)
    writeFileSync(join(item, 'unused.md'), 'Unrelated')
    const context = await workerContext(root, ticket, await workerMediaDir(ticket.key, todoId))
    expect(context.env.WRENYARD_EVIDENCE_DIR).toBe(inbox)
    expect(context.systemPrompt).not.toContain('parent directory')
    const input = { ticket, todoId, worktree: root, attempt, round }
    const artifacts = await captureAcceptance(input)
    expect(artifacts).toMatchObject([{ uri: `state://evidence/APP-1/12345678/${label}/e2e/e2/preview.png` }])
    expect(await captureAcceptance(input)).toEqual(artifacts)
    archives.push({ item: join(dirname(inbox), label, 'e2e', 'e2'), label })
  }
  copyFileSync(new URL('../../../docs/images/mobile/390x844-dark.png', import.meta.url), join(inbox, 'e2e', 'e2', 'preview.png'))
  expect(await captureAcceptance({ ticket, todoId, worktree: root, attempt: 2, round: 0 })).toMatchObject({ code: 'acceptance_failed' })
  symlinkSync(archives[0].item, join(inbox, 'link'), 'dir')
  await clearWorkerMedia(ticket.key, todoId)
  for (const { item, label } of archives) {
    expect(readdirSync(item).sort()).toEqual(['preview.md', 'preview.png'])
    expect(readFileSync(join(item, 'preview.md'), 'utf8')).toBe(label)
    expect(readFileSync(join(item, 'preview.png')).equals(readFileSync(image))).toBe(true)
  }
  rmSync(inbox, { recursive: true })
  symlinkSync(archives[0].item, inbox, 'dir')
  await expect(clearWorkerMedia(ticket.key, todoId)).rejects.toThrow(/symbolic links/)
  expect(readdirSync(archives[0].item)).toHaveLength(2)
})

it.each(['', 'attempt-2/', 'attempt-2-round-1/'])('reads historical %s evidence only on explicit fallback', async prefix => {
  const root = mkdtempSync(join(tmpdir(), 'worker-history-'))
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  const ticket = { key: 'APP-1', acceptance: null }
  const todoId = '12345678'
  const evidenceRoot = dirname(await workerMediaDir(ticket.key, todoId))
  const previous = join(evidenceRoot, prefix)
  mkdirSync(previous, { recursive: true })
  const preview = join(previous, 'preview.png')
  copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), preview)
  const other = join(evidenceRoot, 'attempt-3')
  mkdirSync(other)
  copyFileSync(preview, join(other, 'other.png'))
  const input = { ticket, todoId, worktree: root, attempt: 2, round: 2 }
  expect(await captureAcceptance(input)).toEqual([])
  expect(await captureAcceptance({ ...input, visualFallback: [] })).toEqual({
    code: 'acceptance_failed', detail: '截图缺失。请为当前候选保存产品截图或演示视频。',
  })
  const uri = `state://evidence/APP-1/12345678/${prefix}preview.png`
  expect(await captureAcceptance({ ...input, visualFallback: [previous] })).toMatchObject([{ uri }])
  const file = await evidencePath(root, ticket.key, uri)
  expect(readFileSync(file!).equals(readFileSync(preview))).toBe(true)
})

it('submits evidence through the Worker tool with automatic E2E binding and archive naming', async () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-evidence-tool-'))
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })
  const worktree = join(root, 'worktree')
  const globalTmpRoot = mkdtempSync(join(tmpdir(), 'worker-evidence-global-tmp-'))
  const outsideRoot = join(root, 'outside')
  mkdirSync(worktree)
  mkdirSync(outsideRoot)
  onTestFinished(() => rmSync(globalTmpRoot, { recursive: true, force: true }))
  const inbox = join(root, 'evidence', 'APP-1', '12345678', 'current')
  mkdirSync(inbox, { recursive: true })
  const source = join(inbox, 'preview.png')
  copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), source)
  const extension = join(root, 'evidence.mjs')
  writeWorkerEvidenceExtension(extension, inbox, ['e1'], worktree)
  const registered: { execute: (id: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: { text: string }[] }> }[] = []
  const module = await import(pathToFileURL(extension).href + `?${Date.now()}`)
  module.default({ registerTool: (tool: typeof registered[number] & { name: string }) => registered.push(tool) })
  const args = piArgs({ prompt: 'Submit evidence', model: 'fixture/worker', reasoningEffort: 'default', workerEvidence: { extension } })
  expect(args[args.indexOf('--tools') + 1]).toContain('evidence')
  const tool = registered[0]!
  const result = JSON.parse((await tool.execute('call-1', { file: source, description: 'The preview shows the submitted screen.' })).content[0]!.text)
  expect(result).toMatchObject({ ok: true, e2e: 'e1', name: 'preview.png', bytes: readFileSync(source).length })
  expect(readdirSync(join(inbox, 'e2e', 'e1')).sort()).toEqual(['preview.md', 'preview.png'])
  expect(readFileSync(join(inbox, 'e2e', 'e1', 'preview.md'), 'utf8')).toBe('The preview shows the submitted screen.\n')
  const worktreeSource = join(worktree, 'agents.png')
  copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), worktreeSource)
  const worktreeResult = JSON.parse((await tool.execute('call-worktree', { file: worktreeSource, description: 'The worktree preview is accepted.', name: 'worktree.png' })).content[0]!.text)
  expect(worktreeResult).toMatchObject({ ok: true, name: 'worktree.png' })

  const globalTmpSource = join(globalTmpRoot, 'global-tmp.png')
  copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), globalTmpSource)
  await expect(tool.execute('call-global-tmp', { file: globalTmpSource, description: 'Global temporary source.' })).rejects.toThrow('Evidence 文件必须位于 Worker 工作树或单据 evidence 目录内。')

  const outsideSource = join(outsideRoot, 'outside.png')
  copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), outsideSource)
  await expect(tool.execute('call-outside', { file: outsideSource, description: 'Outside source.' })).rejects.toThrow('Evidence 文件必须位于 Worker 工作树或单据 evidence 目录内。')
  const escape = join(root, 'escape.png')
  symlinkSync(outsideSource, escape)
  await expect(tool.execute('call-symlink', { file: escape, description: 'Symlink escape.' })).rejects.toThrow('Evidence 文件必须位于 Worker 工作树或单据 evidence 目录内。')

  await expect(tool.execute('call-2', { file: source, description: 'Invalid item.', e2e: 'e2' })).rejects.toThrow('Available E2E ids: e1')

  const multiple = join(root, 'multiple.mjs')
  writeWorkerEvidenceExtension(multiple, inbox, ['e1', 'e2'], worktree)
  const second: typeof registered = []
  const secondModule = await import(pathToFileURL(multiple).href + `?${Date.now()}-multiple`)
  secondModule.default({ registerTool: (tool: typeof registered[number] & { name: string }) => second.push(tool) })
  await expect(second[0]!.execute('call-3', { file: source, description: 'Missing item.' })).rejects.toThrow('Available E2E ids: e1, e2')
})

it('normalizes a legacy direct E2E directory during acceptance capture', async () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-evidence-legacy-'))
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  const ticket = { key: 'APP-1', acceptance: null, e2e: [{ id: 'e1', title: 'Preview', status: 'pending' as const, evidence: [], updated_at: '2026-12-22T00:00:00.000Z' }] }
  const todoId = '12345678'
  const inbox = await workerMediaDir(ticket.key, todoId)
  const legacy = join(inbox, 'e1')
  mkdirSync(legacy, { recursive: true })
  copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), join(legacy, 'preview.png'))
  writeFileSync(join(legacy, 'preview.md'), 'Legacy preview')
  const captured = await captureAcceptance({ ticket, todoId, worktree: root, attempt: 1, round: 0 })
  expect(captured).toMatchObject([{ uri: 'state://evidence/APP-1/12345678/attempt-1-round-0/e2e/e1/preview.png' }])
  expect(readdirSync(join(dirname(inbox), 'attempt-1-round-0', 'e2e', 'e1')).sort()).toEqual(['preview.md', 'preview.png'])
})
