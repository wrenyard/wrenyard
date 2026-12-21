import type { RoutineSchedule } from '@wrenyard/protocol/routine'

export const MIN_INTERVAL_MINUTES = 1
export const MAX_INTERVAL_MINUTES = 10_080
export const scheduleKeys = ['intervalMinutes', 'window', 'days', 'at', 'cron'] as const
const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const minuteMs = 60_000

type ScheduleInput = Partial<Record<keyof RoutineSchedule, unknown>>

function minuteOfDay(time: unknown): number {
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error('Expected a local time in HH:MM format (00:00-23:59)')
  }
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3))
}

function checkedInterval(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_INTERVAL_MINUTES || value > MAX_INTERVAL_MINUTES) {
    throw new Error(`intervalMinutes must be an integer between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES}`)
  }
  return value
}

function timeWindow(value: unknown): [number, number] {
  if (typeof value !== 'string' || value.length !== 11 || value[5] !== '-') throw new Error('window must be HH:MM-HH:MM')
  const start = minuteOfDay(value.slice(0, 5))
  const end = minuteOfDay(value.slice(6))
  if (start >= end) throw new Error('window start must be earlier than its end')
  return [start, end]
}

function parseDays(value: unknown): string[] {
  let days = value
  if (typeof value === 'string') {
    days = value.split(',').flatMap(part => {
      const [first, last, extra] = part.trim().split('-')
      if (last === undefined) return [first]
      const start = weekdays.indexOf(first)
      const end = weekdays.indexOf(last)
      if (extra !== undefined || start < 0 || end < start) throw new Error(`Invalid weekday range ${part}`)
      return weekdays.slice(start, end + 1)
    })
  }
  if (!Array.isArray(days) || !days.length || days.some(day => !weekdays.includes(day))) {
    throw new Error('days must contain weekdays from mon to sun')
  }
  return weekdays.filter(day => days.includes(day))
}

/** Select only schedule fields and normalize file, RPC and tool input alike. */
export function parseSchedule(input: ScheduleInput, from = new Date()): RoutineSchedule {
  const { intervalMinutes, at, cron, window, days } = input
  if ([intervalMinutes, at, cron].filter(value => value !== undefined).length !== 1) {
    throw new Error('Specify exactly one of intervalMinutes, at or cron')
  }
  if (window !== undefined && intervalMinutes === undefined) throw new Error('window requires intervalMinutes')
  if (cron !== undefined) {
    if (days !== undefined) throw new Error('days cannot be used with cron')
    if (typeof cron !== 'string') throw new Error('cron must be a string')
    const schedule = { cron: cron.trim().replace(/\s+/g, ' ') }
    nextRunAfter(schedule, from)
    return schedule
  }
  const schedule: RoutineSchedule = {}
  if (at !== undefined) {
    const times = Array.isArray(at) ? at : [at]
    if (!times.length || times.length > 24) throw new Error('at must contain 1 to 24 times')
    times.forEach(minuteOfDay)
    schedule.at = [...new Set(times)].sort()
  } else {
    schedule.intervalMinutes = checkedInterval(intervalMinutes)
    if (window !== undefined) {
      timeWindow(window)
      schedule.window = window as string
    }
  }
  if (days !== undefined) schedule.days = parseDays(days)
  return schedule
}

/** A new primary field replaces the whole schedule. Otherwise keep omitted modifiers. */
export function updatedSchedule(current: RoutineSchedule, patch: ScheduleInput): RoutineSchedule {
  const replace = patch.intervalMinutes !== undefined || patch.at !== undefined || patch.cron !== undefined
  const input = replace ? { ...patch } : { ...current, ...patch }
  if (input.window === '') delete input.window
  if (input.days === '' || (Array.isArray(input.days) && !input.days.length)) delete input.days
  return parseSchedule(input)
}

function cronField(field: string, min: number, max: number, names: string[] = []): Set<number> {
  const values = new Set<number>()
  function number(token: string): number {
    const value = /^\d+$/.test(token) ? Number(token) : names.indexOf(token) + min
    if (value < min || value > max) throw new Error(`Invalid cron field "${field}" (expected ${min}-${max})`)
    return value
  }
  for (const part of field.split(',')) {
    const match = /^(\*|[a-z]+|\d+)(?:-([a-z]+|\d+))?(?:\/(\d+))?$/.exec(part)
    if (!match || (match[1] === '*' && match[2]) || (match[1] !== '*' && !match[2] && match[3])) {
      throw new Error(`Invalid cron field "${field}"`)
    }
    const start = match[1] === '*' ? min : number(match[1])
    const end = match[1] === '*' ? max : match[2] ? number(match[2]) : start
    const step = Number(match[3] ?? 1)
    if (start > end || !Number.isSafeInteger(step) || step < 1) throw new Error(`Invalid cron range or step "${part}"`)
    for (let value = start; value <= end; value += step) values.add(value)
  }
  return values
}

function cronCalendar(cron: string) {
  const fields = cron.toLowerCase().trim().split(/\s+/)
  if (fields[0].startsWith('@')) throw new Error('Cron macros are not supported')
  if (fields.length !== 5) throw new Error('Cron requires 5 fields (minute hour day month weekday), without seconds')
  const minutes = cronField(fields[0], 0, 59)
  const hours = cronField(fields[1], 0, 23)
  const dates = cronField(fields[2], 1, 31)
  const allowedMonths = cronField(fields[3], 1, 12, months)
  const days = cronField(fields[4], 0, 7, ['sun', ...weekdays.slice(0, 6)])
  if (days.has(7)) days.add(0)
  const either = fields[2] !== '*' && fields[4] !== '*'
  return {
    matches(day: Date) {
      if (!allowedMonths.has(day.getMonth() + 1)) return false
      const date = dates.has(day.getDate())
      const weekday = days.has(day.getDay())
      return either ? date || weekday : date && weekday
    },
    times: [...hours].flatMap(hour => [...minutes].map(minute => hour * 60 + minute)).sort((a, b) => a - b),
  }
}

function calendar(schedule: RoutineSchedule) {
  if (schedule.cron !== undefined) return cronCalendar(schedule.cron)
  const times: number[] = []
  if (schedule.at !== undefined) {
    for (const time of [schedule.at].flat()) times.push(minuteOfDay(time))
    times.sort((a, b) => a - b)
  } else {
    const [start, end] = schedule.window === undefined ? [0, 1440] : timeWindow(schedule.window)
    const interval = checkedInterval(schedule.intervalMinutes)
    for (let time = start; time < end; time += interval) times.push(time)
  }
  const days = schedule.days === undefined ? weekdays : parseDays(schedule.days)
  return { times, matches: (day: Date) => days.includes(weekdays[(day.getDay() + 6) % 7]) }
}

function localMinute(day: Date, minute: number): Date {
  // The local constructor picks the first occurrence in a fold. In a gap it
  // shifts by the gap's length, so walk back to the first existing minute.
  const time = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minute)
  while (time.getHours() * 60 + time.getMinutes() > minute) {
    const previous = new Date(time.getTime() - minuteMs)
    if (previous.getDate() !== day.getDate() || previous.getHours() * 60 + previous.getMinutes() < minute) break
    time.setTime(previous.getTime())
  }
  return time
}

/** First run strictly after from. Only an unrestricted interval uses elapsed time. */
export function nextRunAfter(schedule: RoutineSchedule, from: Date): Date {
  if (schedule.intervalMinutes !== undefined && schedule.window === undefined && schedule.days === undefined) {
    return new Date(from.getTime() + checkedInterval(schedule.intervalMinutes) * minuteMs)
  }
  const { matches, times } = calendar(schedule)
  const limit = new Date(from)
  limit.setDate(limit.getDate() + 366)
  const firstMinute = from.getHours() * 60 + from.getMinutes()
  for (let offset = 0; offset <= 366; offset++) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset)
    if (!matches(day)) continue
    for (const minute of times) {
      if (offset === 0 && minute <= firstMinute) continue
      const candidate = localMinute(day, minute)
      if (candidate > from && candidate <= limit) return candidate
    }
  }
  throw new Error('Cron has no run within 366 days')
}

export function scheduleSummary(schedule: RoutineSchedule): string {
  if (schedule.cron !== undefined) return `cron ${schedule.cron}`
  const base = schedule.at === undefined ? `every ${schedule.intervalMinutes} min` : `at ${[schedule.at].flat().join(', ')}`
  const days = schedule.days?.join(',')
  return [base, schedule.window, days === 'mon,tue,wed,thu,fri' ? 'mon-fri' : days].filter(Boolean).join(' ')
}
