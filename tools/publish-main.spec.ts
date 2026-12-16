import { describe, expect, it, vi } from 'vitest'
import { devDependencies } from '../package.json'
import { auditInput, auditRelease, inspectDiff, testRelease } from './publish-main.mjs'

const approved = '{"verdict":"approve","summary":"safe","findings":[]}'

describe('nightly test runtime', () => {
  it('rebuilds only Node offline, verifies the pinned version, then runs the spec and the e2e tests', () => {
    const run = vi.fn()
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 0, stdout: `v${devDependencies.node}\n` })
      .mockReturnValue({ status: 0 })
    const options = { cwd: process.cwd(), stdio: 'inherit' }
    const stages: string[] = []
    testRelease(run, options, (stage: string) => stages.push(stage))
    expect(run).toHaveBeenNthCalledWith(1, 'pnpm', ['rebuild', 'node'], {
      ...options, env: expect.objectContaining({ npm_config_offline: 'true' }),
    })
    expect(run).toHaveBeenNthCalledWith(2, 'pnpm', ['exec', 'node', '--version'], expect.objectContaining({ cwd: options.cwd }))
    expect(run).toHaveBeenNthCalledWith(3, 'pnpm', ['test'], options)
    expect(run).toHaveBeenNthCalledWith(4, 'pnpm', ['test:e2e'], options)
    expect(run).toHaveBeenCalledTimes(4)
    expect(stages).toEqual(['pnpm test', 'pnpm test:e2e'])
  })

  it('skips the e2e tests when the spec tests fail', () => {
    const run = vi.fn()
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 0, stdout: `v${devDependencies.node}\n` })
      .mockReturnValueOnce({ status: 1 })
    expect(() => testRelease(run, { cwd: process.cwd() })).toThrow(/exit 1/)
    expect(run).toHaveBeenCalledTimes(3)
    expect(run).not.toHaveBeenCalledWith('pnpm', ['test:e2e'], expect.anything())
  })

  it('stops before testing on a different system Node', () => {
    const run = vi.fn(() => ({ status: 0, stdout: 'v26.13.0\n' }))
    expect(() => testRelease(run, { cwd: process.cwd() })).toThrow(/Unexpected Node version/)
    expect(run).toHaveBeenCalledTimes(2)
  })
})

describe('nightly security gates', () => {
  it.each([
    'not JSON',
    '```json\n' + approved,
    '```js\n' + approved + '\n```',
    '```json\n' + approved + '\n```\nextra',
    '```\n' + approved + '\n```\n```\n' + approved + '\n```',
    '```json\n{"verdict":"approve","summary":"ok","findings":[],"extra":true}\n```',
    '```\n{"verdict":"approve","summary":"ok","findings":["issue"]}\n```',
    '```json\n{"verdict":"reject","summary":"unsafe","findings":[]}\n```',
    'null',
    '{"verdict":"approve","findings":[]}',
    '{"verdict":"approve","summary":"ok","findings":null}',
    '{"verdict":"approve","summary":"ok","findings":[],"extra":true}',
    '{"verdict":"approve","summary":"ok","findings":["secret"]}',
    '{"verdict":"reject","summary":"unsafe","findings":[]}',
  ])('blocks an invalid or negative decision %s', output => {
    expect(() => auditRelease(() => ({ status: 0, stdout: output }), '.', 'patch')).toThrow()
  })

  it.each([
    { status: 1 },
    { status: null, signal: 'SIGKILL', error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) },
  ])('ignores approval output when Pi fails with $status', failure => {
    expect(() => auditRelease(() => ({ ...failure, stdout: approved }), '.', 'patch')).toThrow()
  })

  it.each([
    approved,
    '```json\n' + approved + '\n```\n',
    '```\r\n' + approved + '\r\n```',
  ])('accepts a plain or singly fenced approval %s', output => {
    expect(() => auditRelease(() => ({ status: 0, stdout: output }), '.', 'patch')).not.toThrow()
  })

  it.each(['.env', 'config/.env.local', 'tls/client.PEM', 'id.key'])('blocks sensitive path %s', file => {
    expect(() => inspectDiff([file], '')).toThrow(/Sensitive file/)
  })

  it.each([
    ['email = reviewer@example.org', /email/],
    [['', 'home', 'fixture', 'config'].join('/'), /path/],
    [['-----BEGIN', 'PRIVATE KEY-----'].join(' '), /Secret/],
  ] as const)('checks only new lines for %s', (line, reason) => {
    expect(() => inspectDiff([], `-${line}`)).not.toThrow()
    expect(() => inspectDiff([], `+${line}`)).toThrow(reason)
  })

  it('retains the file list and relevant additions when the diff exceeds the budget', () => {
    const stats = '1\t0\tlarge\n1\t0\tsmall'
    const input = auditInput(stats, `diff --git a/large b/large\n+${'x'.repeat(300_000)}\n+token\ndiff --git a/small b/small\n+change`)
    expect(input).toContain(stats)
    expect(input).toContain('+token')
    expect(input).toContain('+change')
    expect(input.length).toBeLessThanOrEqual(200_000)
  })
})
