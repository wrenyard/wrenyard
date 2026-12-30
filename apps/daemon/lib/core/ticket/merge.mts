import { KEY_PATTERN } from './persistence.mts'

type JsonObject = Record<string, unknown>
type Side = 'ours' | 'theirs'

const BOARD_METADATA_PATH = 'tickets/_board.json'
const TICKETS_PREFIX = 'tickets/'
const JSON_SUFFIX = '.json'

export type TicketJsonMergeResult =
  | { ok: true; content: string }
  | { ok: false; reason: string }

export function isBoardMetadataPath(path: string): boolean {
  return path === BOARD_METADATA_PATH
}

export function isTicketJsonPath(path: string): boolean {
  if (!path.startsWith(TICKETS_PREFIX) || !path.endsWith(JSON_SUFFIX)) return false
  const stem = path.slice(TICKETS_PREFIX.length, -JSON_SUFFIX.length)
  return !stem.includes('/') && KEY_PATTERN.test(stem)
}

export function isAutoMergeableTicketPath(path: string): boolean {
  return isBoardMetadataPath(path) || isTicketJsonPath(path)
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a).filter(key => a[key] !== undefined)
    const bKeys = Object.keys(b).filter(key => b[key] !== undefined)
    if (aKeys.length !== bKeys.length) return false
    for (const key of aKeys) {
      if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false
    }
    return true
  }
  return false
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (isPlainObject(value)) {
    const out: JsonObject = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalValue(value[key])
    }
    return out
  }
  return value
}

function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonicalValue(value))
}

function compareNatural(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }) || a.localeCompare(b)
}

function compareTimestamps(a: unknown, b: unknown): number {
  const aStr = typeof a === 'string' ? a : ''
  const bStr = typeof b === 'string' ? b : ''
  const aMs = aStr ? Date.parse(aStr) : Number.NaN
  const bMs = bStr ? Date.parse(bStr) : Number.NaN
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) return aMs - bMs
  if (aStr !== bStr) return aStr.localeCompare(bStr)
  return 0
}

function pickNewerSide(oursTs: unknown, theirsTs: unknown, fallback: Side = 'ours'): Side {
  const cmp = compareTimestamps(theirsTs, oursTs)
  if (cmp > 0) return 'theirs'
  if (cmp < 0) return 'ours'
  return fallback
}

function maxTimestamp(a: unknown, b: unknown, fallback: Side): unknown {
  if (typeof a !== 'string') return typeof b === 'string' ? b : fallback === 'theirs' ? b : a
  if (typeof b !== 'string') return a
  return compareTimestamps(b, a) > 0 ? b : a
}

function minTimestamp(a: unknown, b: unknown, fallback: Side): unknown {
  if (typeof a !== 'string') return typeof b === 'string' ? b : fallback === 'theirs' ? b : a
  if (typeof b !== 'string') return a
  return compareTimestamps(b, a) < 0 ? b : a
}

function mergeValue(hasBase: boolean, base: unknown, ours: unknown, theirs: unknown, preferred: Side): unknown {
  if (deepEqual(ours, theirs)) return structuredClone(ours)
  if (hasBase) {
    if (deepEqual(ours, base)) return structuredClone(theirs)
    if (deepEqual(theirs, base)) return structuredClone(ours)
  } else {
    if (ours === undefined) return structuredClone(theirs)
    if (theirs === undefined) return structuredClone(ours)
  }
  return structuredClone(preferred === 'theirs' ? theirs : ours)
}

function orderedKeys(...objects: (JsonObject | undefined)[]): string[] {
  const keys: string[] = []
  const seen = new Set<string>()
  for (const obj of objects) {
    if (!obj) continue
    for (const key of Object.keys(obj)) {
      if (!seen.has(key)) {
        seen.add(key)
        keys.push(key)
      }
    }
  }
  return keys
}

type FieldMerger = (hasBase: boolean, base: unknown, ours: unknown, theirs: unknown, preferred: Side) => unknown

function mergePlainObject(
  hasBase: boolean,
  base: unknown,
  ours: unknown,
  theirs: unknown,
  preferred: Side,
  specialFields: Record<string, FieldMerger> = {},
): unknown {
  if (deepEqual(ours, theirs)) return structuredClone(ours)
  if (!isPlainObject(ours) || !isPlainObject(theirs)) {
    return mergeValue(hasBase, base, ours, theirs, preferred)
  }
  const baseObj = isPlainObject(base) ? base : undefined
  const hasBaseObj = hasBase && baseObj !== undefined
  const out: JsonObject = {}
  for (const key of orderedKeys(ours, theirs, baseObj)) {
    const merger = specialFields[key]
    const value = merger
      ? merger(hasBaseObj, baseObj?.[key], ours[key], theirs[key], preferred)
      : mergeValue(hasBaseObj, baseObj?.[key], ours[key], theirs[key], preferred)
    if (value !== undefined) out[key] = value
  }
  return out
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function mergeStringSet(
  hasBase: boolean,
  base: unknown,
  ours: unknown,
  theirs: unknown,
  preferred: Side,
  compare: (a: string, b: string) => number = compareNatural,
): unknown {
  if (deepEqual(ours, theirs)) return structuredClone(ours)
  if (ours === undefined && theirs === undefined) return undefined
  if ((ours !== undefined && !isStringArray(ours)) || (theirs !== undefined && !isStringArray(theirs))) {
    return mergeValue(hasBase, base, ours, theirs, preferred)
  }
  const baseList = isStringArray(base) ? base : []
  const oursList = ours ?? []
  const theirsList = theirs ?? []
  const baseSet = new Set(baseList)
  const oursSet = new Set(oursList)
  const theirsSet = new Set(theirsList)
  const merged = new Set<string>()
  if (hasBase && (base === undefined || isStringArray(base))) {
    for (const item of baseSet) {
      if (oursSet.has(item) && theirsSet.has(item)) merged.add(item)
    }
    for (const item of oursList) {
      if (!baseSet.has(item)) merged.add(item)
    }
    for (const item of theirsList) {
      if (!baseSet.has(item)) merged.add(item)
    }
  } else {
    for (const item of oursList) merged.add(item)
    for (const item of theirsList) merged.add(item)
  }
  return [...merged].sort(compare)
}

function mergeKeyedObjectArray(
  hasBase: boolean,
  base: unknown,
  ours: unknown,
  theirs: unknown,
  preferred: Side,
  options: {
    keyOf: (item: JsonObject) => string | undefined
    allowDelete: boolean
    compare: (a: JsonObject, b: JsonObject) => number
    mergeItem?: (hasBaseItem: boolean, baseItem: JsonObject | undefined, oursItem: JsonObject, theirsItem: JsonObject, preferred: Side) => JsonObject
  },
): unknown {
  if (deepEqual(ours, theirs)) return structuredClone(ours)
  if (ours === undefined && theirs === undefined) return undefined
  if ((ours !== undefined && !Array.isArray(ours)) || (theirs !== undefined && !Array.isArray(theirs))) {
    return mergeValue(hasBase, base, ours, theirs, preferred)
  }
  const baseArr = Array.isArray(base) ? base : []
  const oursArr = ours ?? []
  const theirsArr = theirs ?? []
  if (![...baseArr, ...oursArr, ...theirsArr].every(item => isPlainObject(item) && typeof options.keyOf(item) === 'string')) {
    return mergeValue(hasBase, base, ours, theirs, preferred)
  }

  const index = (items: unknown[]) => {
    const map = new Map<string, JsonObject>()
    for (const item of items as JsonObject[]) {
      map.set(options.keyOf(item)!, item)
    }
    return map
  }
  const baseMap = index(baseArr)
  const oursMap = index(oursArr)
  const theirsMap = index(theirsArr)
  const allKeys = new Set<string>([...oursMap.keys(), ...theirsMap.keys()])
  const merged: JsonObject[] = []
  const useBase = hasBase && (base === undefined || Array.isArray(base))

  for (const key of allKeys) {
    const b = useBase ? baseMap.get(key) : undefined
    const o = oursMap.get(key)
    const t = theirsMap.get(key)
    if (o && t) {
      if (deepEqual(o, t)) {
        merged.push(structuredClone(o))
      } else if (b !== undefined && deepEqual(o, b)) {
        merged.push(structuredClone(t))
      } else if (b !== undefined && deepEqual(t, b)) {
        merged.push(structuredClone(o))
      } else {
        const mergedItem = options.mergeItem
          ? options.mergeItem(b !== undefined, b, o, t, preferred)
          : (mergePlainObject(b !== undefined, b, o, t, preferred) as JsonObject)
        merged.push(mergedItem)
      }
    } else if (o) {
      if (options.allowDelete && useBase && b !== undefined && deepEqual(o, b)) continue
      merged.push(structuredClone(o))
    } else if (t) {
      if (options.allowDelete && useBase && b !== undefined && deepEqual(t, b)) continue
      merged.push(structuredClone(t))
    }
  }

  merged.sort(options.compare)
  return merged
}

function contentWithoutId(entry: JsonObject): string {
  const copy: JsonObject = {}
  for (const key of Object.keys(entry)) {
    if (key !== 'id' && entry[key] !== undefined) copy[key] = entry[key]
  }
  return canonicalStringify(copy)
}

function extractSequentialNumber(id: unknown, prefix: string): number | undefined {
  if (typeof id !== 'string' || !id.startsWith(prefix)) return undefined
  const rest = id.slice(prefix.length)
  if (!/^[1-9]\d*$/.test(rest)) return undefined
  return Number(rest)
}

interface AppendLogMergeResult {
  items: JsonObject[]
  theirsIdMap: Map<string, string>
}

/**
 * Merges append-only ticket logs (`comments`, `history`) where two devices may
 * independently generate colliding sequential IDs (`c2`/`h3`) for distinct entries.
 */
function mergeAppendLog(
  hasBase: boolean,
  base: unknown,
  ours: unknown,
  theirs: unknown,
  preferred: Side,
  options: { prefix: 'c' | 'h'; timestampField: 'created_at' | 'timestamp' },
): AppendLogMergeResult | undefined {
  if (ours !== undefined && !Array.isArray(ours)) return undefined
  if (theirs !== undefined && !Array.isArray(theirs)) return undefined
  const baseArr = Array.isArray(base) ? base : []
  const oursArr = ours ?? []
  const theirsArr = theirs ?? []
  if (![...baseArr, ...oursArr, ...theirsArr].every(isPlainObject)) return undefined
  if (deepEqual(oursArr, theirsArr)) {
    return { items: structuredClone(oursArr), theirsIdMap: new Map() }
  }

  const result: { entry: JsonObject; source: Side; order: number }[] = oursArr.map((entry, index) => ({
    entry: structuredClone(entry),
    source: 'ours',
    order: index,
  }))
  const matchedOurs = new Set<number>()
  const usedIds = new Set<string>()
  let maxSeq = 0
  for (const { entry } of result) {
    if (typeof entry.id === 'string') {
      usedIds.add(entry.id)
      const seq = extractSequentialNumber(entry.id, options.prefix)
      if (seq !== undefined && seq > maxSeq) maxSeq = seq
    }
  }
  const nextId = () => {
    do { maxSeq++ } while (usedIds.has(`${options.prefix}${maxSeq}`))
    const id = `${options.prefix}${maxSeq}`
    usedIds.add(id)
    return id
  }

  const useBase = hasBase && (base === undefined || Array.isArray(base))
  const baseById = new Map<string, JsonObject>()
  if (useBase) {
    for (const entry of baseArr) {
      if (typeof entry.id === 'string') baseById.set(entry.id, entry)
    }
  }

  const theirsIdMap = new Map<string, string>()

  for (let tIndex = 0; tIndex < theirsArr.length; tIndex++) {
    const t = theirsArr[tIndex]
    const tId = typeof t.id === 'string' ? t.id : undefined
    const tContent = contentWithoutId(t)

    // 1. Exact id + content match in ours.
    const exactMatch = result.findIndex((item, idx) =>
      !matchedOurs.has(idx) && item.entry.id === tId && contentWithoutId(item.entry) === tContent,
    )
    if (exactMatch >= 0) {
      matchedOurs.add(exactMatch)
      continue
    }

    // 2. Unmodified base entry: ours may have edited or removed it.
    const baseEntry = tId !== undefined ? baseById.get(tId) : undefined
    if (baseEntry && contentWithoutId(baseEntry) === tContent) {
      const oursSameId = result.findIndex((item, idx) => !matchedOurs.has(idx) && item.entry.id === tId)
      if (oursSameId >= 0) matchedOurs.add(oursSameId)
      continue
    }

    // 3. Theirs edited a base entry that ours left untouched.
    if (baseEntry && tId !== undefined) {
      const oursUnmodified = result.findIndex((item, idx) =>
        !matchedOurs.has(idx) && item.entry.id === tId && contentWithoutId(item.entry) === contentWithoutId(baseEntry),
      )
      if (oursUnmodified >= 0) {
        result[oursUnmodified].entry = structuredClone(t)
        matchedOurs.add(oursUnmodified)
        continue
      }
    }

    // 4. Same semantic content under a different sequential id.
    const contentMatch = result.findIndex((item, idx) =>
      !matchedOurs.has(idx) && contentWithoutId(item.entry) === tContent,
    )
    if (contentMatch >= 0) {
      matchedOurs.add(contentMatch)
      const matchedId = result[contentMatch].entry.id
      if (tId !== undefined && typeof matchedId === 'string' && tId !== matchedId) {
        theirsIdMap.set(tId, matchedId)
      }
      continue
    }

    // 5. Genuinely distinct entry from theirs.
    const copy = structuredClone(t)
    if (tId !== undefined && usedIds.has(tId)) {
      const sequential = extractSequentialNumber(tId, options.prefix) !== undefined
      const existingIdx = result.findIndex((item, idx) => !matchedOurs.has(idx) && item.entry.id === tId)
      if (!sequential && baseEntry && existingIdx >= 0) {
        result[existingIdx].entry = mergePlainObject(true, baseEntry, result[existingIdx].entry, t, preferred) as JsonObject
        matchedOurs.add(existingIdx)
        continue
      }
      const remapped = nextId()
      copy.id = remapped
      theirsIdMap.set(tId, remapped)
    } else if (tId !== undefined) {
      usedIds.add(tId)
      const seq = extractSequentialNumber(tId, options.prefix)
      if (seq !== undefined && seq > maxSeq) maxSeq = seq
    }
    result.push({ entry: copy, source: 'theirs', order: tIndex })
  }

  result.sort((a, b) => {
    const tsCmp = compareTimestamps(a.entry[options.timestampField], b.entry[options.timestampField])
    if (tsCmp !== 0) return tsCmp
    if (a.source !== b.source) return a.source === 'ours' ? -1 : 1
    if (a.order !== b.order) return a.order - b.order
    return compareNatural(String(a.entry.id ?? ''), String(b.entry.id ?? ''))
  })

  return { items: result.map(item => item.entry), theirsIdMap }
}

function remapHistoryCommentRefs(entries: unknown, commentIdMap: ReadonlyMap<string, string>): unknown {
  if (!Array.isArray(entries) || commentIdMap.size === 0) return entries
  return entries.map(entry => {
    if (!isPlainObject(entry)) return entry
    let changed = false
    const copy = { ...entry }
    if (typeof copy.comment_id === 'string' && commentIdMap.has(copy.comment_id)) {
      copy.comment_id = commentIdMap.get(copy.comment_id)
      changed = true
    }
    if (copy.action === 'commented' && typeof copy.summary === 'string') {
      const prefix = 'Added comment '
      if (copy.summary.startsWith(prefix)) {
        const oldId = copy.summary.slice(prefix.length)
        const nextId = commentIdMap.get(oldId)
        if (nextId !== undefined) {
          copy.summary = `${prefix}${nextId}`
          changed = true
        }
      }
    }
    return changed ? copy : entry
  })
}

function mergeSessionOrigin(hasBase: boolean, base: unknown, ours: unknown, theirs: unknown, preferred: Side): unknown {
  if (deepEqual(ours, theirs)) return structuredClone(ours)
  if (
    isPlainObject(ours) && isPlainObject(theirs) &&
    ours.by === 'ticket-bot' && theirs.by === 'ticket-bot' &&
    isStringArray(ours.turns) && isStringArray(theirs.turns)
  ) {
    const turns = [...ours.turns]
    for (const turn of theirs.turns) {
      if (!turns.includes(turn)) turns.push(turn)
    }
    return { by: 'ticket-bot', turns }
  }
  return mergeValue(hasBase, base, ours, theirs, preferred)
}

function mergeSessionItem(
  hasBase: boolean,
  base: JsonObject | undefined,
  ours: JsonObject,
  theirs: JsonObject,
  ticketPreferred: Side,
): JsonObject {
  const preferred = pickNewerSide(ours.updatedAt, theirs.updatedAt, ticketPreferred)
  const merged = mergePlainObject(hasBase, base, ours, theirs, preferred, {
    createdAt: (_hasBase, _b, o, t, pref) => minTimestamp(o, t, pref),
    updatedAt: (_hasBase, _b, o, t, pref) => maxTimestamp(o, t, pref),
    origin: mergeSessionOrigin,
    continuations: (hasB, b, o, t, pref) => mergeKeyedObjectArray(hasB, b, o, t, pref, {
      keyOf: item => typeof item.runId === 'string' ? item.runId : undefined,
      allowDelete: false,
      compare: (a, bItem) => compareTimestamps(a.createdAt, bItem.createdAt) || compareNatural(String(a.runId), String(bItem.runId)),
    }),
  }) as JsonObject
  if (merged.status !== 'interrupted') delete merged.interrupt_reason
  return merged
}

function mergeCiRuns(hasBase: boolean, base: unknown, ours: unknown, theirs: unknown, preferred: Side): unknown {
  if (deepEqual(ours, theirs)) return structuredClone(ours)
  if (ours === undefined && theirs === undefined) return undefined
  if ((ours !== undefined && !Array.isArray(ours)) || (theirs !== undefined && !Array.isArray(theirs))) {
    return mergeValue(hasBase, base, ours, theirs, preferred)
  }
  const oursArr = ours ?? []
  const theirsArr = theirs ?? []
  if (![...oursArr, ...theirsArr].every(isPlainObject)) return mergeValue(hasBase, base, ours, theirs, preferred)

  const runKey = (run: JsonObject) =>
    `${String(run.phase ?? '')}\0${String(run.commit ?? '')}\0${String(run.started_at ?? '')}\0${String(run.target ?? '')}`

  const byKey = new Map<string, JsonObject>()
  for (const run of oursArr) byKey.set(runKey(run), structuredClone(run))
  for (const run of theirsArr) {
    const key = runKey(run)
    if (!byKey.has(key)) byKey.set(key, structuredClone(run))
  }
  const merged = [...byKey.values()].sort((a, b) =>
    compareTimestamps(a.started_at, b.started_at) || (Number(a.seq ?? 0) - Number(b.seq ?? 0)),
  )
  // Ensure seq numbers stay unique and monotonic if two devices ran with colliding seqs.
  const seenSeq = new Set<number>()
  let maxSeq = 0
  for (const run of merged) {
    const seq = typeof run.seq === 'number' && Number.isSafeInteger(run.seq) ? run.seq : undefined
    if (seq === undefined || seenSeq.has(seq)) {
      maxSeq++
      run.seq = maxSeq
      seenSeq.add(maxSeq)
    } else {
      seenSeq.add(seq)
      if (seq > maxSeq) maxSeq = seq
    }
  }
  return merged
}

function mergeMeta(hasBase: boolean, base: unknown, ours: unknown, theirs: unknown, preferred: Side): unknown {
  return mergePlainObject(hasBase, base, ours, theirs, preferred, {
    ci_runs: mergeCiRuns,
    acceptance_evidence: (hasB, b, o, t, pref) => mergeKeyedObjectArray(hasB, b, o, t, pref, {
      keyOf: item => typeof item.uri === 'string' ? item.uri : undefined,
      allowDelete: true,
      compare: (a, bItem) => compareNatural(String(a.uri), String(bItem.uri)),
    }),
    enrichment: (hasB, b, o, t, pref) => {
      if (!isPlainObject(o) || !isPlainObject(t)) return mergeValue(hasB, b, o, t, pref)
      const enrichPref = pickNewerSide(o.updated_at ?? o.requested_at, t.updated_at ?? t.requested_at, pref)
      return mergePlainObject(hasB, b, o, t, enrichPref, {
        requested_at: (_hb, _bv, ov, tv, p) => minTimestamp(ov, tv, p),
        updated_at: (_hb, _bv, ov, tv, p) => maxTimestamp(ov, tv, p),
      })
    },
    pipeline_failure: (hasB, b, o, t, pref) => mergePlainObject(hasB, b, o, t, pref),
    attempts: (hasB, b, o, t, pref) => {
      if (typeof o === 'number' && typeof t === 'number') {
        if (hasB && o === b) return t
        if (hasB && t === b) return o
        if (typeof b === 'number' && o >= b && t >= b) return Math.max(o, t)
      }
      return mergeValue(hasB, b, o, t, pref)
    },
  })
}

function mergeStoryFields(hasBase: boolean, base: unknown, ours: unknown, theirs: unknown, preferred: Side): unknown {
  return mergePlainObject(hasBase, base, ours, theirs, preferred, {
    acceptance_criteria: (hasB, b, o, t, pref) => mergeKeyedObjectArray(hasB, b, o, t, pref, {
      keyOf: item => typeof item.id === 'string' ? item.id : undefined,
      allowDelete: true,
      compare: (a, bItem) => compareNatural(String(a.id), String(bItem.id)),
      mergeItem: (hasBI, baseItem, oursItem, theirsItem, p) => {
        const itemPref = pickNewerSide(oursItem.checked_at, theirsItem.checked_at, p)
        return mergePlainObject(hasBI, baseItem, oursItem, theirsItem, itemPref, {
          evidence: (hb, bv, ov, tv, ep) => mergeKeyedObjectArray(hb, bv, ov, tv, ep, {
            keyOf: item => typeof item.uri === 'string' ? `${String(item.ticket_key ?? '')}:${item.uri}` : undefined,
            allowDelete: true,
            compare: (a, bItem) => compareTimestamps(a.captured_at, bItem.captured_at) || compareNatural(String(a.uri), String(bItem.uri)),
          }),
        }) as JsonObject
      },
    }),
  })
}

function mergeSyncRound(hasBase: boolean, base: unknown, ours: unknown, theirs: unknown, preferred: Side): unknown {
  return mergePlainObject(hasBase, base, ours, theirs, preferred, {
    questions: (hasB, b, o, t, pref) => mergeStringSet(hasB, b, o, t, pref),
  })
}

export function mergeBoardMetadataJson(
  base: unknown,
  ours: unknown,
  theirs: unknown,
): { ok: true; data: JsonObject } | { ok: false; reason: string } {
  if (!isPlainObject(ours) || !isPlainObject(theirs)) {
    return { ok: false, reason: 'Board metadata must be a JSON object.' }
  }
  if (base !== undefined && !isPlainObject(base)) {
    return { ok: false, reason: 'Base board metadata must be a JSON object.' }
  }
  const hasBase = base !== undefined
  const baseObj = base

  const mergeSequences: FieldMerger = (hasB, b, o, t, pref) => {
    if (o === undefined && t === undefined) return undefined
    if ((o !== undefined && !isPlainObject(o)) || (t !== undefined && !isPlainObject(t))) {
      return mergeValue(hasB, b, o, t, pref)
    }
    const oursSeq = o ?? {}
    const theirsSeq = t ?? {}
    const baseSeq = isPlainObject(b) ? b : undefined
    const out: JsonObject = {}
    for (const key of orderedKeys(oursSeq, theirsSeq).sort(compareNatural)) {
      const ov = oursSeq[key]
      const tv = theirsSeq[key]
      if (typeof ov === 'number' && typeof tv === 'number') {
        out[key] = Math.max(ov, tv)
      } else if (typeof ov === 'number' && tv === undefined) {
        out[key] = ov
      } else if (typeof tv === 'number' && ov === undefined) {
        out[key] = tv
      } else {
        const merged = mergeValue(hasB && baseSeq !== undefined, baseSeq?.[key], ov, tv, pref)
        if (merged !== undefined) out[key] = merged
      }
    }
    return out
  }

  const mergeMaxNumber: FieldMerger = (hasB, b, o, t, pref) => {
    if (typeof o === 'number' && typeof t === 'number') return Math.max(o, t)
    return mergeValue(hasB, b, o, t, pref)
  }

  const data = mergePlainObject(hasBase, baseObj, ours, theirs, 'ours', {
    version: mergeMaxNumber,
    next_seq: mergeMaxNumber,
    sequences: mergeSequences,
    project_prefixes: (hasB, b, o, t, pref) => mergePlainObject(hasB, b, o, t, pref),
  }) as JsonObject

  return { ok: true, data }
}

const REQUIRED_TICKET_ARRAY_FIELDS = ['history', 'comments', 'blocks', 'blocked_by', 'labels', 'spec_paths', 'spec_tests'] as const
const OPTIONAL_TICKET_ARRAY_FIELDS = ['ac', 'e2e', 'sessions', 'attachments', 'proposals', 'story_ac_ids'] as const

function normalizeLegacyAcField(obj: JsonObject | undefined): JsonObject | undefined {
  if (!obj || obj.e2e === undefined) return obj
  const copy = { ...obj }
  if (copy.ac === undefined) copy.ac = copy.e2e
  delete copy.e2e
  return copy
}

export function mergeTicketJson(
  expectedKey: string,
  base: unknown,
  ours: unknown,
  theirs: unknown,
): { ok: true; data: JsonObject } | { ok: false; reason: string } {
  if (!isPlainObject(ours) || !isPlainObject(theirs)) {
    return { ok: false, reason: `Ticket ${expectedKey} must be a JSON object.` }
  }
  if (base !== undefined && !isPlainObject(base)) {
    return { ok: false, reason: `Base ticket ${expectedKey} must be a JSON object.` }
  }
  if (ours.key !== expectedKey || theirs.key !== expectedKey) {
    return { ok: false, reason: `Ticket key mismatch for ${expectedKey}.` }
  }
  if (base !== undefined && base.key !== undefined && base.key !== expectedKey) {
    return { ok: false, reason: `Base ticket key mismatch for ${expectedKey}.` }
  }
  // Refuse to merge two distinct tickets independently created with the same key.
  if (base === undefined && (typeof ours.created_at !== 'string' || ours.created_at !== theirs.created_at)) {
    return { ok: false, reason: `Ticket ${expectedKey} was independently created on both branches.` }
  }
  for (const field of REQUIRED_TICKET_ARRAY_FIELDS) {
    if (!Array.isArray(ours[field]) || !Array.isArray(theirs[field])) {
      return { ok: false, reason: `Ticket ${expectedKey} has non-array field '${field}'.` }
    }
  }
  for (const field of OPTIONAL_TICKET_ARRAY_FIELDS) {
    if ((ours[field] !== undefined && !Array.isArray(ours[field])) || (theirs[field] !== undefined && !Array.isArray(theirs[field]))) {
      return { ok: false, reason: `Ticket ${expectedKey} has invalid optional array field '${field}'.` }
    }
  }

  const hasBase = base !== undefined
  const baseObj = normalizeLegacyAcField(base)
  const oursObj = normalizeLegacyAcField(ours)!
  const theirsObj = normalizeLegacyAcField(theirs)!
  const preferred = pickNewerSide(oursObj.updated_at, theirsObj.updated_at, 'ours')

  // Merge comments first so any remapped sequential comment IDs propagate into theirs' history entries.
  const mergedComments = mergeAppendLog(hasBase, baseObj?.comments, ours.comments, theirs.comments, preferred, {
    prefix: 'c',
    timestampField: 'created_at',
  })
  if (!mergedComments) {
    return { ok: false, reason: `Ticket ${expectedKey} has malformed comments.` }
  }
  const remappedTheirsHistory = remapHistoryCommentRefs(theirs.history, mergedComments.theirsIdMap)
  const mergedHistory = mergeAppendLog(hasBase, baseObj?.history, ours.history, remappedTheirsHistory, preferred, {
    prefix: 'h',
    timestampField: 'timestamp',
  })
  if (!mergedHistory) {
    return { ok: false, reason: `Ticket ${expectedKey} has malformed history.` }
  }

  // Keep status-coupled fields (resolution, blocked_reason, cancelled_reason) consistent when status diverges.
  let statusWinner: Side | undefined
  if (ours.status !== theirs.status) {
    if (baseObj && ours.status === baseObj.status) statusWinner = 'theirs'
    else if (baseObj && theirs.status === baseObj.status) statusWinner = 'ours'
    else statusWinner = preferred
  }
  const statusCoupled = (key: string): FieldMerger => (hasB, b, o, t, pref) => {
    if (statusWinner) return structuredClone(statusWinner === 'theirs' ? theirs[key] : ours[key])
    return mergeValue(hasB, b, o, t, pref)
  }

  const data = mergePlainObject(hasBase, baseObj, oursObj, theirsObj, preferred, {
    created_at: (_hb, _b, o, t, pref) => minTimestamp(o, t, pref),
    updated_at: (_hb, _b, o, t, pref) => maxTimestamp(o, t, pref),
    status: statusCoupled('status'),
    resolution: statusCoupled('resolution'),
    blocked_reason: statusCoupled('blocked_reason'),
    blocked_kind: statusCoupled('blocked_kind'),
    blocked_severity: statusCoupled('blocked_severity'),
    auto_resume: statusCoupled('auto_resume'),
    cancelled_reason: statusCoupled('cancelled_reason'),
    comments: () => mergedComments.items,
    history: () => mergedHistory.items,
    blocks: (hasB, b, o, t, pref) => mergeStringSet(hasB, b, o, t, pref, compareNatural),
    blocked_by: (hasB, b, o, t, pref) => mergeStringSet(hasB, b, o, t, pref, compareNatural),
    labels: (hasB, b, o, t, pref) => mergeStringSet(hasB, b, o, t, pref, compareNatural),
    spec_paths: (hasB, b, o, t, pref) => mergeStringSet(hasB, b, o, t, pref, compareNatural),
    story_ac_ids: (hasB, b, o, t, pref) => mergeStringSet(hasB, b, o, t, pref, compareNatural),
    sessions: (hasB, b, o, t, pref) => mergeKeyedObjectArray(hasB, b, o, t, pref, {
      keyOf: item => typeof item.sessionId === 'string' ? item.sessionId : undefined,
      allowDelete: false,
      compare: (a, bItem) => compareTimestamps(a.createdAt, bItem.createdAt) || compareNatural(String(a.sessionId), String(bItem.sessionId)),
      mergeItem: mergeSessionItem,
    }),
    spec_tests: (hasB, b, o, t, pref) => mergeKeyedObjectArray(hasB, b, o, t, pref, {
      keyOf: item => typeof item.id === 'string' ? item.id : undefined,
      allowDelete: true,
      compare: (a, bItem) => compareNatural(String(a.id), String(bItem.id)),
      mergeItem: (hasBI, baseItem, oursItem, theirsItem, p) => {
        const itemPref = pickNewerSide(oursItem.updated_at, theirsItem.updated_at, p)
        return mergePlainObject(hasBI, baseItem, oursItem, theirsItem, itemPref, {
          updated_at: (_hb, _bv, ov, tv, ip) => maxTimestamp(ov, tv, ip),
        }) as JsonObject
      },
    }),
    ac: (hasB, b, o, t, pref) => mergeKeyedObjectArray(hasB, b, o, t, pref, {
      keyOf: item => typeof item.id === 'string' ? item.id : undefined,
      allowDelete: true,
      compare: (a, bItem) => compareNatural(String(a.id), String(bItem.id)),
      mergeItem: (hasBI, baseItem, oursItem, theirsItem, p) => {
        const itemPref = pickNewerSide(oursItem.updated_at, theirsItem.updated_at, p)
        return mergePlainObject(hasBI, baseItem, oursItem, theirsItem, itemPref, {
          updated_at: (_hb, _bv, ov, tv, ip) => maxTimestamp(ov, tv, ip),
          evidence: (hb, bv, ov, tv, ip) => mergeStringSet(hb, bv, ov, tv, ip, compareNatural),
        }) as JsonObject
      },
    }),
    attachments: (hasB, b, o, t, pref) => mergeKeyedObjectArray(hasB, b, o, t, pref, {
      keyOf: item => typeof item.id === 'string' ? item.id : undefined,
      allowDelete: true,
      compare: (a, bItem) => compareTimestamps(a.added_at, bItem.added_at) || compareNatural(String(a.id), String(bItem.id)),
    }),
    proposals: (hasB, b, o, t, pref) => mergeKeyedObjectArray(hasB, b, o, t, pref, {
      keyOf: item => typeof item.id === 'string' ? item.id : undefined,
      allowDelete: false,
      compare: (a, bItem) => compareTimestamps(a.created_at, bItem.created_at) || compareNatural(String(a.id), String(bItem.id)),
      mergeItem: (hasBI, baseItem, oursItem, theirsItem, p) => {
        const itemPref = pickNewerSide(oursItem.resolved_at ?? oursItem.created_at, theirsItem.resolved_at ?? theirsItem.created_at, p)
        return mergePlainObject(hasBI, baseItem, oursItem, theirsItem, itemPref) as JsonObject
      },
    }),
    meta: mergeMeta,
    epic_fields: (hasB, b, o, t, pref) => mergePlainObject(hasB, b, o, t, pref),
    story_fields: mergeStoryFields,
    sync_round: mergeSyncRound,
    sync_thread: (hasB, b, o, t, pref) => mergePlainObject(hasB, b, o, t, pref),
    acceptance: (hasB, b, o, t, pref) => mergePlainObject(hasB, b, o, t, pref),
    external_source: (hasB, b, o, t, pref) => mergePlainObject(hasB, b, o, t, pref),
  }) as JsonObject

  return { ok: true, data }
}

function parseJson(raw: string, label: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (error) {
    return { ok: false, reason: `Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export function mergeTicketJsonFile(
  path: string,
  inputs: { base?: string; ours: string; theirs: string },
): TicketJsonMergeResult {
  if (!isAutoMergeableTicketPath(path)) {
    return { ok: false, reason: `Path '${path}' is not an auto-mergeable ticket JSON file.` }
  }
  const oursParsed = parseJson(inputs.ours, `${path} (ours)`)
  if (!oursParsed.ok) return oursParsed
  const theirsParsed = parseJson(inputs.theirs, `${path} (theirs)`)
  if (!theirsParsed.ok) return theirsParsed
  let baseValue: unknown
  if (inputs.base !== undefined) {
    const baseParsed = parseJson(inputs.base, `${path} (base)`)
    if (!baseParsed.ok) return baseParsed
    baseValue = baseParsed.value
  }

  const merged = isBoardMetadataPath(path)
    ? mergeBoardMetadataJson(baseValue, oursParsed.value, theirsParsed.value)
    : mergeTicketJson(path.slice(TICKETS_PREFIX.length, -JSON_SUFFIX.length), baseValue, oursParsed.value, theirsParsed.value)

  if (!merged.ok) return merged
  return { ok: true, content: `${JSON.stringify(merged.data, null, 2)}\n` }
}
