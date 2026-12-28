import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { resolveWrenyardTodosDir } from '@wrenyard/paths'
import { evidencePath } from '@wrenyard/paths/evidence'
import { readImageHeader } from '@wrenyard/paths/image'
import { captureAcceptance } from '../lib/core/router/acceptance.mts'
import { describeEvidence } from '../lib/core/router/evidence-derivatives.mts'
import { evidencePrograms, type EvidencePrograms } from '../lib/core/router/evidence-programs.mts'
import { evidenceViewTool, viewEvidence } from '../lib/core/router/evidence-view.mts'
import { runManagedCleanup } from '../lib/core/storage/cleanup.mts'
import { closeDb, initDb } from '../lib/db/connection.mts'
import { pathToFileURL } from 'node:url'
import { openBotTools } from '../lib/daemon/services/bot-agents/tool-bridge.mts'
import { renderPiToolsExtension } from '../lib/daemon/execution/drivers/pi/tool-extensions.mts'
import { reviewClipPath } from './review-clip.ts'

const key = 'APP-1'
const todoId = '0123abcd'
const clip = reviewClipPath()

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-media-')))
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }) })
  const state = join(root, 'state')
  const worktree = join(root, 'checkout')
  const evidence = join(state, 'evidence', key, todoId, 'current')
  vi.stubEnv('WRENYARD_STATE_HOME', state)
  mkdirSync(worktree)
  mkdirSync(evidence, { recursive: true })
  async function collect(programs?: EvidencePrograms) {
    const result = await captureAcceptance({ ticket: { key, acceptance: null }, todoId, worktree, attempt: 1, round: 0, programs })
    expect(Array.isArray(result)).toBe(true)
    if (Array.isArray(result)) return result
    throw new Error(result.detail)
  }
  return { root, state, worktree, evidence, collect }
}

// Unified Bot / Worker architecture, section 5: normalized screenshot, bounded video sample and contact sheet.
it('normalizes a large screenshot and generates six uniform frames and a 3-by-3 video contact sheet', async () => {
  const { state, evidence, collect } = setup()
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=3200x1800', '-frames:v', '1', join(evidence, 'large.png')])
  copyFileSync(clip, join(evidence, 'demo.webm'))
  const artifacts = await collect()
  expect(artifacts).toHaveLength(2)
  expect(await collect()).toEqual(artifacts)
  const manifests = await Promise.all(artifacts.map(artifact => describeEvidence(key, artifact)))
  const image = manifests.find(entry => entry.kind === 'screenshot')!
  const video = manifests.find(entry => entry.kind === 'video')!
  expect(image).toMatchObject({ kind: 'screenshot', width: 3200, height: 1800, derivativeStatus: 'available', derivatives: [{ file: 'image.jpg', kind: 'image' }] })
  expect(video).toMatchObject({ kind: 'video', width: 160, height: 90, codec: 'vp9', durationMs: 667, derivativeStatus: 'available' })
  expect(video.derivatives.filter(entry => entry.kind === 'uniform')).toHaveLength(6)
  expect(video.derivatives.filter(entry => entry.kind === 'scene').length).toBeLessThanOrEqual(2)
  for (const manifest of [image, video]) {
    for (const derivative of manifest.derivatives) {
      const file = await evidencePath(state, key, `${manifest.derivativeDirectory}/${derivative.file}`)
      expect(file).toBeTruthy()
      const bytes = readFileSync(file!)
      expect(bytes.length).toBeLessThanOrEqual(1_500_000)
      const header = readImageHeader(bytes)!
      expect(header.format).toBe('jpeg')
      expect(Math.max(header.width, header.height)).toBeLessThanOrEqual(1568)
      if (derivative.kind === 'contact-sheet') expect(header).toMatchObject({ width: 1536, height: 864 })
    }
  }
  expect(video.derivatives).toContainEqual(expect.objectContaining({ file: 'contact-sheet.jpg', kind: 'contact-sheet' }))
})

// Unified Bot / Worker architecture, section 5: scene changes supplement the uniform sample.
it('adds up to two scene frames from a video with multiple hard cuts', async () => {
  const { evidence, collect } = setup()
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=240x160:r=12:d=1',
    '-f', 'lavfi', '-i', 'color=white:s=240x160:r=12:d=1', '-f', 'lavfi', '-i', 'color=black:s=240x160:r=12:d=1',
    '-f', 'lavfi', '-i', 'color=white:s=240x160:r=12:d=1', '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0',
    '-c:v', 'libvpx-vp9', join(evidence, 'cuts.webm')])
  const [artifact] = await collect()
  const manifest = await describeEvidence(key, artifact)
  expect(manifest.derivatives.filter(entry => entry.kind === 'scene').map(entry => entry.file)).toEqual(['frame-7.jpg', 'frame-8.jpg'])
})

// Unified Bot / Worker architecture, section 5: original media remains usable without either program.
it.each(['ffmpeg', 'ffprobe'] as const)('reports metadata when %s is missing', async missing => {
  const { root, evidence, collect } = setup()
  copyFileSync(clip, join(evidence, 'demo.webm'))
  writeFileSync(join(evidence, 'demo.md'), 'Watch the preview change.')
  const [artifact] = await collect({ ...evidencePrograms, [missing]: join(root, 'missing-executable') })
  const manifest = await describeEvidence(key, artifact)
  expect(manifest).toMatchObject({ kind: 'video', derivativeStatus: 'tools-unavailable', derivatives: [], unavailableTools: [missing],
    durationMs: missing === 'ffmpeg' ? 667 : null, sha256: artifact.sha256, description: 'Watch the preview change.' })
  expect(readdirSync(join(dirname(evidence), 'derived'))).toEqual([expect.stringMatching(/^[a-f0-9]{64}\.json$/)])
  await collect()
  expect(await describeEvidence(key, artifact)).toMatchObject({ derivativeStatus: 'available' })
})

// Unified Bot / Worker architecture, section 5: images through the same generated extension used by ticket Bots.
it('returns a real image via the Bot tool extension and falls back to text for unsupported, missing or replaced images', async () => {
  const { root, state, evidence, collect } = setup()
  copyFileSync(clip, join(evidence, 'demo.webm'))
  writeFileSync(join(evidence, 'demo.md'), 'Observe the controls.')
  const artifacts = await collect()
  const [artifact] = artifacts
  const manifest = await describeEvidence(key, artifact)
  const bridge = await openBotTools([evidenceViewTool], call =>
    viewEvidence(key, artifacts, JSON.parse(call.arguments), call.acceptsImages))
  onTestFinished(bridge.close)
  for (const [name, value] of Object.entries(bridge.env)) vi.stubEnv(name, value)
  const extensionPath = join(root, 'tools.mjs')
  writeFileSync(extensionPath, renderPiToolsExtension({ customTools: bridge.customTools }), { mode: 0o600 })
  const { default: register } = await import(pathToFileURL(extensionPath).href)
  let tool: { execute: (id: string, args: unknown, signal: undefined, update: undefined, ctx: unknown) =>
    Promise<{ content: { type: string; text?: string; data?: string; mimeType?: string }[] }> } | undefined
  register({ registerTool(definition: typeof tool) { tool = definition } })
  const view = (args: object, input = ['text', 'image'], api = 'openai-responses') =>
    tool!.execute('evidence-test', { id: artifact.uri, ...args }, undefined, undefined, { model: { api, input } })
  const sheet = (await view({})).content
  expect(sheet).toMatchObject([{ type: 'text' }, { type: 'image', mimeType: 'image/jpeg' }])
  expect(readImageHeader(Buffer.from(sheet[1].data!, 'base64'))).toMatchObject({ width: 1536, height: 864 })
  const frame = (await view({ frame: 2 })).content
  expect(readImageHeader(Buffer.from(frame[1].data!, 'base64'))).toMatchObject({ width: 160, height: 90 })
  for (const response of [await view({}, ['text']), await view({}, ['text', 'image'], 'unverified-api')]) {
    expect(response.content).toHaveLength(1)
    expect(JSON.parse(response.content[0].text!)).toMatchObject({ imageStatus: 'text-only', durationMs: 667, description: 'Observe the controls.' })
  }
  await expect(view({ id: 'state://evidence/APP-2/0123abcd/demo.webm' })).rejects.toThrow('verified for this ticket')
  await expect(view({ frame: 0 })).rejects.toThrow('frame number')
  const file = await evidencePath(state, key, `${manifest.derivativeDirectory}/frame-2.jpg`)
  writeFileSync(file!, 'replaced image')
  expect((await view({ frame: 2 })).content).toHaveLength(1)
  rmSync(file!)
  symlinkSync(clip, file!)
  expect(JSON.parse((await view({ frame: 2 })).content[0].text!)).toMatchObject({ imageStatus: 'unavailable' })
})

// Unified Bot / Worker architecture, section 5: the managed seven-day retention removes originals and their derived files together.
it('removes the video, its description and derived files in the same evidence cleanup', async () => {
  const { root, state, evidence, collect } = setup()
  copyFileSync(clip, join(evidence, 'demo.webm'))
  writeFileSync(join(evidence, 'demo.md'), 'Observe the controls.')
  await collect()
  const workspace = join(root, 'workspace')
  const ticket = join(workspace, 'tickets', `${key}.json`)
  const todo = join(resolveWrenyardTodosDir(workspace), `${todoId}.json`)
  for (const [path, contents] of [[ticket, { key, status: 'done' }], [todo, { id: todoId, ticket_key: key, status: 'done' }]] as const) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(contents))
  }
  const now = new Date()
  const old = new Date(now.getTime() - 8 * 86_400_000)
  const evidenceRoot = dirname(evidence)
  for (const path of readdirSync(evidenceRoot, { recursive: true, encoding: 'utf8' })) utimesSync(join(evidenceRoot, path), old, old)
  utimesSync(evidenceRoot, old, old)
  await initDb(join(state, 'wrenyard.db'))
  onTestFinished(closeDb)
  const result = await runManagedCleanup({ now, stateRoot: state, workspaceRoot: workspace, categories: ['evidence'] })
  expect(result.outcomes, JSON.stringify(result.outcomes)).toMatchObject([{ category: 'evidence', status: 'removed' }])
  expect(() => readdirSync(evidenceRoot)).toThrow(/ENOENT/)
})
