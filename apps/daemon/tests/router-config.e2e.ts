// L3 half of router-config.spec.ts: these tests start real child processes (node). The in-process cases stay in
// router-config.spec.ts. docs/development.md describes the test tiers.
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

// Dynamic compute resource control spec, DRC_3f.
describe('router configuration and public admission status', () => {

  it('rejects the removed CLI flag and omits it from router help', () => {
    const cwd = new URL('../../../', import.meta.url)
    const cli = (...args: string[]) => spawnSync(process.execPath, ['bin/wrenyard.mjs', 'router', ...args], { cwd, encoding: 'utf8', timeout: 15_000 })
    const rejected = cli('tick', '--concurrency', '2')
    expect(rejected.status, rejected.stderr).toBe(1)
    expect(rejected.stderr).toMatch(/unknown option '--concurrency'/i)
    const help = cli('tick', '--help')
    expect(help.status, help.stderr).toBe(0)
    expect(help.stdout).not.toContain('--concurrency')
  })
})
