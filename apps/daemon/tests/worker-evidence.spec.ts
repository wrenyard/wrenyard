import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { evidencePath } from '@wrenyard/paths/evidence'
import { expect, it, onTestFinished, vi } from 'vitest'
import { captureAcceptance } from '../lib/core/router/acceptance.mts'
import { clearWorkerMedia, workerContext, workerMediaDir } from '../lib/core/router/worker-context.mts'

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
