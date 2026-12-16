import type { UpstreamPause } from '@wrenyard/protocol/workspace'

const delays = [60, 120, 300, 600, 900]

const HINT = String.raw`retry[-_ ]?after|resets?[-_ ]?(?:at|in)|x-ratelimit-reset|try again in`
/** Every time hint of a terminal diagnostic, in order: a header, a field of the error object, or a sentence. A value ends
 *  where the next hint begins, so an empty one never swallows the hint after it. */
const HINTS = new RegExp(String.raw`\b(${HINT})["'\s:=]+((?:(?!\b(?:${HINT})\b["'\s:=]+)[^"'\n}])+)`, 'gi')

/** The moment one hint names: a delay from now, or a point in time. A hint that parses to nothing, or to the past, says nothing. */
function hintTime(name: string, value: string, now: number): number | undefined {
  const numeric = /^(\d+(?:\.\d+)?)\s*(ms|s(?:econds?)?|m(?:inutes?|ins?)?|h(?:ours?)?)?\b/i.exec(value)
  let time: number
  if (numeric && !/^\d{4}-/.test(value)) {
    const amount = Number(numeric[1])
    const unit = numeric[2]?.toLowerCase()
    // A bare number after a reset is a delay in seconds, or the reset itself as a Unix time in seconds or milliseconds.
    if (!unit && /reset/i.test(name) && amount >= 1e9) time = amount < 1e12 ? amount * 1000 : amount
    else time = now + amount * (unit === 'ms' ? 1 : unit?.startsWith('m') ? 60_000 : unit?.startsWith('h') ? 3_600_000 : 1000)
  } else time = Date.parse(value)
  return time > now && Number.isFinite(new Date(time).getTime()) ? time : undefined
}

function retryTime(text: string, now: number): number | undefined {
  // The first hint that names a moment wins; an earlier empty one, such as `resets_at: null`, hides none.
  for (const [, name, value] of text.matchAll(HINTS)) {
    const time = hintTime(name!, value!.trim(), now)
    if (time !== undefined) return time
  }
}

/** Only inspect terminal Pi diagnostics. Prompts, assistant text and tool output can discuss these errors too. */
export function upstreamPause(error: unknown, previous = 0, now = Date.now()): UpstreamPause | undefined {
  if (typeof error !== 'string') return
  const status = /(?:^\s*|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _]?code)?|code|upstream|api error|error|response)["'\s:=]+)(429|502|503|529)\b/im.exec(error)?.[1]
  const quota = status === '429' || /\b(?:rate[-_ ]?limit\w*|(?:insufficient_)?quota(?:_exceeded)?|usage[-_ ]limit|too many requests)\b/i.test(error)
  if (!quota && !status && !/\b(?:overloaded(?:_error)?|bad gateway|service unavailable|gateway timeout|econnreset|econnrefused|etimedout|eai_again|socket hang up|fetch failed|(?:upstream|stream|connection) (?:connection )?(?:error|interrupted|reset|closed|lost|terminated|unavailable|timed out))\b/i.test(error)) return
  const resume = retryTime(error, now) ?? now + delays[Math.min(previous, delays.length - 1)] * 1000
  return { reason: 'upstream_paused', pause_kind: quota ? 'upstream_quota' : 'upstream_unavailable',
    pause_detail: status ? `HTTP ${status}` : quota ? 'Quota or rate limit' : 'API unavailable',
    paused_at: new Date(now).toISOString(), resume_after: new Date(resume).toISOString(), count: previous + 1 }
}

/** The pause an ended run leaves for an upstream outage. A cancelled or timed out run never pauses. */
export function runUpstreamPause(run: { error?: unknown; cancelled?: boolean; timedOut?: boolean; upstreamPause?: UpstreamPause }, previous = 0) {
  if (run.cancelled || run.timedOut) return
  return run.upstreamPause ?? upstreamPause(run.error, previous)
}

/** Also accept result files written before Pi started recording the pause explicitly. */
export function savedUpstreamPause(result: { error?: unknown; cancelled?: unknown; timed_out?: unknown; upstream_paused?: unknown; finished_at?: unknown } | undefined, previous = 0) {
  if (!result || result.cancelled || result.timed_out) return
  const pause = result.upstream_paused as UpstreamPause | undefined
  if (pause?.reason === 'upstream_paused') return pause
  const finished = Date.parse(String(result.finished_at))
  return upstreamPause(result.error, previous, Number.isFinite(finished) ? finished : Date.now())
}
