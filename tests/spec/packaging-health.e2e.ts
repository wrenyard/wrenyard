import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, expect } from 'vitest'
import { daemonStatusProjection } from '../../apps/cli/src/commands/status.mts'
import { Sandbox } from './_sandbox.ts'
import { defineSpecSuite, example, feature, rule } from './_suite.ts'

// Source: Step 1 spec tests baseline, rules PKG_1 and PKG_2.
const SPEC = { name: 'packaging-health', features: [
  feature('Build And Bundle Scripts Clean Of Legacy Clients', [rule('PKG_1', 'Build scripts and Web App source have no retired client dependencies', [
    example('PKG_1a', 'CLI and daemon externals and Web App imports are clean'),
  ])]),
  feature('Packaged Smoke Contract', [rule('PKG_2', 'The CLI exposes verifiable version and daemon health', [
    example('PKG_2a', 'Only complete status payloads project lifecycle fields and the offline CLI reports stopped'),
  ])]),
] }
let box: Sandbox
beforeAll(async () => { box = new Sandbox(); await box.init() })
afterAll(() => box.dispose())
defineSpecSuite(SPEC, { verify_PKG_1a, verify_PKG_2a })

function verify_PKG_1a() {
  for (const app of ['cli', 'daemon']) expect(readFileSync(`apps/${app}/tools/build.mjs`, 'utf8')).not.toMatch(/@deepseek-ai\/|@wrenyard\/(?:legacy|client-(?:claude|codebuddy|codex|cursor|dsh|grok|kimi|opencode))/)
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'apps/web/src'], { encoding: 'utf8', env: box.env }).split('\0').filter(file => /\.[cm]?[jt]sx?$/.test(file))
  expect(files).toContain('apps/web/src/renderer/main.tsx')
  for (const file of files) expect(readFileSync(file, 'utf8'), file).not.toMatch(/['"`][^'"`\n]*builtin-catalog|['"`]@wrenyard\/legacy(?:\/|['"`])/)
}
async function verify_PKG_2a() {
  const valid = { ok: true, shutting_down: false, idle: false, activeExecutionCount: 3 }
  expect(daemonStatusProjection(valid)).toEqual({ shutting_down: false, idle: false, active_execution_count: 3 })
  for (const malformed of [null, [], {}, { ...valid, ok: false }, { ...valid, idle: undefined }, { ...valid, shutting_down: 'false' },
    { ...valid, activeExecutionCount: -1 }, { ...valid, activeExecutionCount: 1.5 }, { ...valid, activeExecutionCount: undefined }]) expect(daemonStatusProjection(malformed)).toEqual({})
  const version = await box.cli('--version')
  expect(version.code, version.stderr).toBe(0)
  expect(version.stdout.split('\n')[0].trim()).toBe(`wrenyard ${JSON.parse(readFileSync('package.json', 'utf8')).version}`)
  const stopped = await box.cli('daemon', 'status', '--json', '--config', box.config)
  expect(stopped.code).toBe(1)
  expect(JSON.parse(stopped.stdout)).toMatchObject({ ok: false, daemon: { status: 'stopped', running: false }, config: { path: box.config }, ipc: { ok: false, path: box.socket } })
}
