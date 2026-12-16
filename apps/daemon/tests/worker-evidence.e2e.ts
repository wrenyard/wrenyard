// L3 half of worker-evidence.spec.ts: these tests start real child processes (sh). The in-process cases stay in
// worker-evidence.spec.ts. docs/development.md describes the test tiers.
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { captureAcceptance } from '../lib/core/router/acceptance.mts'
import { describeEvidence } from '../lib/core/router/evidence-derivatives.mts'
import type { TicketAcceptanceSpec } from '../lib/core/ticket/types.mts'

it('collects only this attempt’s verified media and keeps mechanical checks independent of capture', async () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-media-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  vi.stubEnv('WRENYARD_STATE_HOME', root)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const worktree = join(root, 'checkout')
  const evidenceRoot = join(root, 'evidence', 'APP-1', '12345678')
  const evidenceDir = join(evidenceRoot, 'current')
  const previous = join(evidenceRoot, 'attempt-1')
  for (const dir of [worktree, previous, evidenceDir]) mkdirSync(dir, { recursive: true })
  const old = join(previous, 'preview.png')
  copyFileSync(new URL('../../../docs/images/agents.png', import.meta.url), old)
  const run = (acceptance: TicketAcceptanceSpec | null) => captureAcceptance({ ticket: { key: 'APP-1', acceptance },
    todoId: '12345678', worktree, attempt: 2, round: 0 })
  expect(await run(null)).toEqual([])
  expect(await run({ mode: 'cli-render', command: 'printf checked', expect_output: ['missing'] })).toMatchObject({ code: 'acceptance_failed' })
  expect(readdirSync(evidenceDir)).toEqual([])
  copyFileSync(old, join(evidenceDir, 'git-log.png'))
  expect(await run(null)).toEqual([])
  expect(await run({ mode: 'cli-render', command: 'printf "commit abcdef0123456789\\n"', expect_output: [] })).toEqual([])
  writeFileSync(join(evidenceDir, 'metrics.json'), '{"frames":4}')
  const preview = join(evidenceDir, 'preview.png')
  symlinkSync(old, preview)
  expect(await run(null)).toMatchObject({ code: 'acceptance_failed' })
  rmSync(preview)
  writeFileSync(preview, 'incomplete image')
  expect(await run(null)).toMatchObject({ code: 'acceptance_failed' })
  copyFileSync(old, preview)
  const archive = join(evidenceRoot, 'attempt-2-round-0')
  symlinkSync(worktree, archive, 'dir')
  expect(await run(null)).toMatchObject({ code: 'acceptance_failed' })
  expect(readdirSync(worktree)).toEqual([])
  rmSync(archive)
  symlinkSync(old, join(evidenceDir, 'preview.md'))
  expect(await run(null)).toMatchObject({ code: 'acceptance_failed' })
  rmSync(join(evidenceDir, 'preview.md'))
  // Unified Bot / Worker architecture, section 5: each Worker description follows its evidence basename.
  writeFileSync(join(evidenceDir, 'preview.md'), 'The preview shows the new controls.')
  const captured = await run(null)
  expect(captured).toMatchObject([{ kind: 'screenshot', sha256: createHash('sha256').update(readFileSync(old)).digest('hex'), uri: 'state://evidence/APP-1/12345678/attempt-2-round-0/preview.png' }])
  if (!Array.isArray(captured)) throw new Error(captured.detail)
  expect(await describeEvidence('APP-1', captured[0])).toMatchObject({ description: 'The preview shows the new controls.', derivativeStatus: 'available' })
  expect(await run({ mode: 'custom', command: 'ls', expect_output: [] })).toMatchObject({ code: 'acceptance_failed' })
  // ISO BMFF file-type and media-data boxes, with a payload above the minimum size.
  const video = Buffer.concat([Buffer.from('000000186674797069736f6d0000020069736f6d6d703431000004086d646174', 'hex'), Buffer.alloc(1024)])
  writeFileSync(join(evidenceDir, 'demo.mp4'), video)
  expect(await run(null)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'video',
    uri: 'state://evidence/APP-1/12345678/attempt-2-round-0/demo.mp4', sha256: createHash('sha256').update(video).digest('hex') })]))
  expect(readdirSync(worktree)).toEqual([])
  rmSync(evidenceRoot, { recursive: true })
  symlinkSync(worktree, evidenceRoot, 'dir')
  expect(await run(null)).toMatchObject({ code: 'acceptance_failed' })
  expect(readdirSync(worktree)).toEqual([])
})
