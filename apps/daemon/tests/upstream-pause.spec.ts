import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runUpstreamPause, savedUpstreamPause, upstreamPause } from '../lib/daemon/execution/upstream-pause.mts'

// Source: upstream quota pause and auto-resume spec.
describe('Pi terminal diagnostics', () => {
  beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) }) })
  afterEach(() => { vi.useRealTimers() })

  it.each(['429', 'HTTP 429', 'rate_limit_error', 'quota exhausted', 'insufficient_quota', 'You have hit your usage limit'])('pauses for %s without disclosing the provider message', error => {
    const pause = upstreamPause(`${error} token=private`)
    expect(pause).toMatchObject({ reason: 'upstream_paused', pause_kind: 'upstream_quota' })
    expect(JSON.stringify(pause)).not.toContain('private')
  })
  it.each(['502 Bad Gateway', 'upstream 503', 'HTTP 529', 'overloaded_error', 'read ECONNRESET', 'stream interrupted', 'upstream connection reset'])('pauses when the API reports %s', error => {
    expect(upstreamPause(error)?.pause_kind).toBe('upstream_unavailable')
  })
  it.each(['AssertionError: expected 429 to equal 503', 'TypeError: x is undefined', 'test failed', 'pi exited with code 1', undefined])('keeps %s on the normal failure path', error => {
    expect(upstreamPause(error)).toBeUndefined()
  })
  it.each([{ cancelled: true }, { timed_out: true }])('preserves an explicit stop with %o', stop => {
    expect(savedUpstreamPause({ ...stop, error: 'HTTP 429' })).toBeUndefined()
  })
  it.each(['{"statusCode":503}', '{"status_code":429}', '{"code":503}', '"error":{"status_code":429}'])('reads the structured status code of %s', diagnostic => {
    expect(upstreamPause(`provider rejected the request ${diagnostic}`)).toMatchObject({ pause_detail: expect.stringMatching(/^HTTP (429|503)$/),
      pause_kind: diagnostic.includes('429') ? 'upstream_quota' : 'upstream_unavailable' })
  })
  it('reads a reset that comes as a delay or a point in time', () => {
    const reset = (hint: string) => Date.parse(upstreamPause(`HTTP 429 ${hint}`)!.resume_after) - Date.now()
    expect(reset('resets_in: 90')).toBe(90_000)
    expect(reset('{"resets_in":1767225720}')).toBe(120_000)
    expect(reset('{"resets_in":1767225720000}')).toBe(120_000)
    expect(reset('resets in 2 minutes')).toBe(120_000)
  })
  it('takes the first hint that names a moment, so an empty one hides none', () => {
    const delay = (text: string) => Date.parse(upstreamPause(`HTTP 429 ${text}`)!.resume_after) - Date.now()
    expect(delay('{"resets_at":null} Retry-After: 300')).toBe(300_000)
    expect(delay('{"retryAfter":"unknown"} retry-after:120')).toBe(120_000)
    expect(delay('Retry-After: 0 resets_at: 2026-01-01T00:02:00Z')).toBe(120_000)
  })
  it('honors server delays and reset dates ahead of bounded backoff', () => {
    const delay = (hint: string, count = 0) => Date.parse(upstreamPause(`HTTP 429\n${hint}`, count)!.resume_after) - Date.now()
    expect(delay('Retry-After: 3600')).toBe(3_600_000)
    expect(delay('Retry-After: Thu, 01 Jan 2026 00:01:13 GMT')).toBe(73_000)
    expect(delay('resets_at: 2026-01-01T00:07:00Z')).toBe(420_000)
    expect([0, 1, 2, 3, 4, 20].map(n => delay('Retry-After: unknown', n))).toEqual([60000, 120000, 300000, 600000, 900000, 900000])
  })
  it('reads the pause of an ended run, never when it was cancelled or timed out', () => {
    const run = { exitCode: 1, error: 'HTTP 503 overloaded', cancelled: false, timedOut: false }
    expect(runUpstreamPause(run, 2)).toMatchObject({ reason: 'upstream_paused', pause_kind: 'upstream_unavailable', count: 3 })
    expect(runUpstreamPause({ ...run, cancelled: true })).toBeUndefined()
    expect(runUpstreamPause({ ...run, timedOut: true })).toBeUndefined()
    expect(runUpstreamPause({ ...run, error: 'SyntaxError: unexpected token' })).toBeUndefined()
  })
})
