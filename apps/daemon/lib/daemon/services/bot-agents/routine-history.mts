import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { RoutineRunRecord, RoutineRunStatus, RoutineRunTrigger } from '../../../protocol/methods/routine.mts'
import { redactDiagnosticText, redactString } from '../../execution/index.mts'
import { ROUTINE_ID_PATTERN } from './routine-files.mts'

/** Maximum number of run records retained per routine in its JSONL ring buffer. */
export const MAX_ROUTINE_HISTORY = 100

/** Error recorded when a lingering `running` record is converged on daemon restart. */
export const INTERRUPTED_RUN_ERROR = '守护进程重启中断'

const VALID_STATUSES = new Set<RoutineRunStatus>(['running', 'succeeded', 'failed', 'skipped'])
const VALID_TRIGGERS = new Set<RoutineRunTrigger>(['schedule', 'manual'])
const HISTORY_FILE_PATTERN = /^([0-9a-f]{8})\.jsonl$/
const PATH_PLACEHOLDER = '[path]'
const HOME_SENTINEL = '/__wrenyard_home__'
const CJK_STOP_CHARS = String.raw`，。；、：！？（）【】《》“”‘’「」『』`
const UNQUOTED_PATH_CHAR = String.raw`(?:\\ |[^\s"'\x60<>()[\]{}|${CJK_STOP_CHARS}])`
const NON_POSIX_PATH_START = String.raw`(?:file:(?:\/\/|(?=[/\\]))|[a-z]:[/\\]|\\\\(?=[^\\\s])|~(?:[a-z0-9._-]+)?(?=[/\\]))`
const PATH_START = String.raw`(?:${NON_POSIX_PATH_START}|\/+(?=[^/\s]))`
const ASCII_LEFT_BOUNDARY = String.raw`(?<![A-Za-z0-9_./\\-])`
const UNICODE_LEFT_BOUNDARY = String.raw`(?<![\p{ID_Continue}./\\-])`
const PATH_REFERENCES = [
  // Preserve non-file URLs (e.g. https://example.com/api/v1), even directly after CJK text.
  String.raw`${ASCII_LEFT_BOUNDARY}((?!file:)[a-z][\w+.-]*://[^\s"'\x60<>()[\]${CJK_STOP_CHARS}]+)`,
  // ASCII-quoted local paths (may contain spaces).
  String.raw`${ASCII_LEFT_BOUNDARY}(["'\x60])(${PATH_START}[^"'\x60<>\r\n]+)\2`,
  // CJK-quoted local paths (may contain spaces).
  String.raw`“(${PATH_START}[^”\r\n]+)”`,
  String.raw`「(${PATH_START}[^」\r\n]+)」`,
  // Angle-bracketed local paths.
  String.raw`${ASCII_LEFT_BOUNDARY}<(${PATH_START}[^<>\r\n]+)>`,
  // Unquoted unambiguous local paths (file://, C:\, \\server\share, ~/...), including directly after CJK text.
  String.raw`${ASCII_LEFT_BOUNDARY}(${NON_POSIX_PATH_START}${UNQUOTED_PATH_CHAR}*)`,
  // Unquoted POSIX absolute paths after whitespace or punctuation (including CJK punctuation like ：).
  String.raw`${UNICODE_LEFT_BOUNDARY}(\/+(?=[^/\s])${UNQUOTED_PATH_CHAR}+)`,
  // Unquoted POSIX absolute paths directly after CJK/non-ASCII text (e.g. 读取失败/tmp/secret.txt
  // or 读取失败/数据/config.json); filtered in JS so Chinese slash word groups like 成功/失败 stay intact.
  String.raw`${ASCII_LEFT_BOUNDARY}(\/+(?=[^/\s])${UNQUOTED_PATH_CHAR}+)`,
]
const LOCAL_PATH_PATTERN = new RegExp(`(?:${PATH_REFERENCES.join('|')})`, 'giu')

const CJK_SLASH_WORD_GROUPS: readonly ReadonlySet<string>[] = [
  // Status / lifecycle enumerations (e.g. 启用/禁用/暂停, 成功/失败/跳过, 待办/进行中/已完成).
  new Set([
    '启用', '禁用', '暂停', '恢复', '开启', '关闭', '启动', '停止', '开始', '结束', '运行', '运行中', '执行中', '进行中',
    '等待', '等待中', '待办', '待处理', '排队中', '未开始', '完成', '已完成', '未完成', '成功', '已成功',
    '失败', '已失败', '跳过', '已跳过', '取消', '已取消', '超时', '中断', '正常', '异常', '未知', '有效',
    '无效', '在线', '离线', '空闲', '忙碌', '阻塞', '通过', '未通过', '挂起', '允许', '拒绝', '禁止',
    '询问', '同意', '驳回',
  ]),
  // Boolean / toggle enumerations (e.g. 是/否/未知, 开/关).
  new Set(['是', '否', '未知']),
  new Set(['开', '关']),
  // CRUD / permission / transfer enumerations (e.g. 增/删/改/查, 读/写/执行, 创建/更新/删除).
  new Set([
    '增', '删', '改', '查', '读', '写', '读取', '写入', '执行', '新增', '新建', '创建', '添加', '修改', '更新', '编辑',
    '删除', '移除', '查询', '导入', '导出', '上传', '下载', '输入', '输出', '发送', '接收', '请求', '响应',
  ]),
  // Level / severity / directional enumerations (e.g. 高/中/低, 信息/警告/错误).
  new Set(['高', '中', '低']),
  new Set(['大', '中', '小']),
  new Set(['紧急', '重要', '普通', '一般', '严重', '致命', '信息', '警告', '错误', '调试']),
  new Set(['红', '黄', '绿']),
  new Set(['上', '下', '左', '右', '前', '后']),
  // Calendar / time / compass / gender enumerations (e.g. 年/月/日, 时/分/秒, 东/南/西/北).
  new Set(['年', '月', '日', '时', '分', '秒']),
  new Set(['东', '南', '西', '北']),
  new Set(['春', '夏', '秋', '冬']),
  new Set(['男', '女']),
  new Set(['周一', '周二', '周三', '周四', '周五', '周六', '周日']),
  // Filesystem entity pairs (e.g. 目录/文件, 文件/目录).
  new Set(['目录', '文件']),
]
const CJK_PATH_INTRO_SUFFIX = /(?:读取失败|写入失败|打开失败|访问失败|加载失败|删除失败|创建失败|保存失败|解析失败|检查失败|执行失败|无法读取|无法打开|无法写入|无法访问|无法加载|无法删除|找不到|未找到|不存在|无权访问|权限不足|打开文件|读取文件|写入文件|删除文件|加载文件|访问文件|打开目录|读取目录|访问目录|保存至|保存到|写入至|写入到|输出至|输出到|读取自|加载自|位于|路径为|路径是|文件为|目录为)$/u

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function matchSlashGroupHead(preceding: string, segments: readonly string[], group: ReadonlySet<string>): string | undefined {
  if (group.has(preceding)) return preceding
  let matched: string | undefined
  for (const word of group) {
    if (word.length >= 2 && preceding.endsWith(word) && (!matched || word.length > matched.length)) {
      matched = word
    }
  }
  if (matched) return matched
  if (segments.every(segment => segment.length === 1)) {
    const lastChar = preceding.slice(-1)
    if (group.has(lastChar)) return lastChar
  }
  return undefined
}

function isCjkSlashWordGroup(preceding: string, segments: readonly string[]): boolean {
  if (!preceding || CJK_PATH_INTRO_SUFFIX.test(preceding)) return false
  if (new Set(segments).size !== segments.length) return false
  for (const group of CJK_SLASH_WORD_GROUPS) {
    if (!segments.every(segment => group.has(segment))) continue
    const head = matchSlashGroupHead(preceding, segments, group)
    if (head && !segments.includes(head)) return true
  }
  return false
}

function isCjkAdjacentLocalPath(pathText: string, preceding: string): boolean {
  if (pathText.length <= 1) return false
  if (pathText.startsWith('//') || pathText.endsWith('/') || pathText.includes('\\ ')) return true
  const segments = pathText.replace(/^\/+/u, '').split('/')
  if (segments.some(segment => segment.length === 0)) return true
  if (/[A-Za-z0-9._-]/u.test(pathText)) return true
  // Pure non-ASCII/CJK POSIX paths (both single-segment and multi-segment, e.g.
  // `扫描/机密配置` or `访问/中文目录/子目录`) are redacted unless they form a
  // recognized Chinese slash word group such as `成功/失败` or `启用/禁用/暂停`.
  return !isCjkSlashWordGroup(preceding, segments)
}

/** Replace local filesystem paths and home directory paths with `[path]` without altering non-file URLs. */
export function redactLocalPaths(text: string): string {
  if (!text) return text
  let result = stripVTControlCharacters(text)
  const home = homedir().trim()
  const homeVariants: string[] = []
  if (home.length > 1) {
    const normalized = home.replaceAll('\\', '/')
    for (const variant of new Set([home, normalized, normalized.replaceAll('/', '\\')])) {
      if (variant.length > 1) homeVariants.push(variant)
    }
    // Normalize space-containing home directory prefixes first so both quoted
    // and unquoted paths rooted under homedir() collapse into a single [path].
    for (const variant of homeVariants) {
      if (/\s/u.test(variant)) {
        result = result.replace(new RegExp(escapeRegExp(variant), 'giu'), HOME_SENTINEL)
      }
    }
  }
  result = result.replace(
    LOCAL_PATH_PATTERN,
    (
      match,
      url?: string,
      quote?: string,
      quoted?: string,
      cjkDoubleQuoted?: string,
      cjkCornerQuoted?: string,
      angle?: string,
      nonPosixToken?: string,
      posixToken?: string,
      cjkAdjacentPosixToken?: string,
      offset?: number,
      fullText?: string,
    ) => {
      if (url) return match
      if (quote !== undefined && quoted !== undefined) return `${quote}${PATH_PLACEHOLDER}${quote}`
      if (cjkDoubleQuoted !== undefined) return `“${PATH_PLACEHOLDER}”`
      if (cjkCornerQuoted !== undefined) return `「${PATH_PLACEHOLDER}」`
      if (angle !== undefined) return `<${PATH_PLACEHOLDER}>`
      if (nonPosixToken !== undefined || posixToken !== undefined) {
        const token = (nonPosixToken ?? posixToken)!
        const pathText = token.replace(/[.,;:!?，。；、：！？]+$/u, '')
        return `${PATH_PLACEHOLDER}${token.slice(pathText.length)}`
      }
      if (cjkAdjacentPosixToken !== undefined) {
        const pathText = cjkAdjacentPosixToken.replace(/[.,;:!?，。；、：！？]+$/u, '')
        const preceding = typeof offset === 'number' && typeof fullText === 'string'
          ? (/[\p{L}\p{N}]+$/u.exec(fullText.slice(0, offset))?.[0] ?? '')
          : ''
        if (!isCjkAdjacentLocalPath(pathText, preceding)) return match
        return `${PATH_PLACEHOLDER}${cjkAdjacentPosixToken.slice(pathText.length)}`
      }
      return PATH_PLACEHOLDER
    },
  )
  result = result.replaceAll(HOME_SENTINEL, PATH_PLACEHOLDER)
  for (const variant of homeVariants) {
    result = result.replace(new RegExp(escapeRegExp(variant), 'giu'), PATH_PLACEHOLDER)
  }
  return result
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/** Validate a routine id before using it as a filename segment (Windows/NTFS safe). */
export function assertRoutineHistoryId(routineId: string): void {
  if (!ROUTINE_ID_PATTERN.test(routineId)) {
    throw new Error('routine id must be 8 lowercase hex characters')
  }
}

/** Resolve `<historyDir>/<routineId>.jsonl` after validating `routineId`. */
export function routineHistoryFilePath(historyDir: string, routineId: string): string {
  assertRoutineHistoryId(routineId)
  return join(historyDir, `${routineId}.jsonl`)
}

/** Parse one untrusted JSON record into a valid RoutineRunRecord, or undefined. */
export function parseRoutineRunRecord(value: unknown, expectedRoutineId?: string): RoutineRunRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (
    typeof record.runId !== 'string' || record.runId.length === 0
    || typeof record.routineId !== 'string' || !ROUTINE_ID_PATTERN.test(record.routineId)
    || (expectedRoutineId !== undefined && record.routineId !== expectedRoutineId)
    || typeof record.botId !== 'string' || record.botId.length === 0
    || typeof record.trigger !== 'string' || !VALID_TRIGGERS.has(record.trigger as RoutineRunTrigger)
    || typeof record.status !== 'string' || !VALID_STATUSES.has(record.status as RoutineRunStatus)
    || typeof record.startedAt !== 'string' || record.startedAt.length === 0
  ) {
    return undefined
  }

  const parsed: RoutineRunRecord = {
    runId: record.runId,
    routineId: record.routineId,
    botId: record.botId,
    trigger: record.trigger as RoutineRunTrigger,
    status: record.status as RoutineRunStatus,
    startedAt: record.startedAt,
  }
  if (typeof record.finishedAt === 'string' && record.finishedAt.length > 0) {
    parsed.finishedAt = record.finishedAt
  }
  if (typeof record.durationMs === 'number' && Number.isInteger(record.durationMs) && record.durationMs >= 0) {
    parsed.durationMs = record.durationMs
  }
  if (typeof record.summary === 'string' && record.summary.length > 0) {
    parsed.summary = record.summary
  }
  if (typeof record.error === 'string' && record.error.length > 0) {
    parsed.error = record.error
  }
  if (typeof record.skippedCount === 'number' && Number.isInteger(record.skippedCount) && record.skippedCount >= 1) {
    parsed.skippedCount = record.skippedCount
  }
  return parsed
}

/** Keep at most the most recent `max` records in chronological order. */
export function trimRoutineHistory(runs: readonly RoutineRunRecord[], max = MAX_ROUTINE_HISTORY): RoutineRunRecord[] {
  const cap = Math.max(1, Math.floor(max))
  return runs.length > cap ? runs.slice(-cap).map(run => ({ ...run })) : runs.map(run => ({ ...run }))
}

function compareStartedAtDesc(left: RoutineRunRecord, right: RoutineRunRecord): number {
  const leftMs = Date.parse(left.startedAt)
  const rightMs = Date.parse(right.startedAt)
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs !== rightMs) {
    return rightMs - leftMs
  }
  return right.startedAt.localeCompare(left.startedAt)
}

/**
 * Return up to `limit` (clamped to 1..100) records sorted by `startedAt`
 * descending. For equal timestamps, later-appended records come first.
 */
export function sortRoutineHistoryDesc(
  runs: readonly RoutineRunRecord[],
  limit = MAX_ROUTINE_HISTORY,
): RoutineRunRecord[] {
  const capped = Math.min(MAX_ROUTINE_HISTORY, Math.max(1, Math.floor(limit)))
  const reversed = [...runs].reverse()
  reversed.sort(compareStartedAtDesc)
  return reversed.slice(0, capped).map(run => ({ ...run }))
}

/** Redact sensitive credentials and local paths BEFORE collapsing whitespace and truncating. */
export function sanitizeRoutineDiagnostic(text: string, maxLen: number): string {
  const redacted = redactLocalPaths(redactDiagnosticText(text))
  const singleLine = redacted.replace(/\s+/gu, ' ').trim()
  return redactString(singleLine, maxLen)
}

/** Read one routine's JSONL history file; missing files return `[]` and malformed lines are skipped. */
export async function readRoutineHistory(historyDir: string, routineId: string): Promise<RoutineRunRecord[]> {
  const filePath = routineHistoryFilePath(historyDir, routineId)
  let raw: string
  try {
    raw = await readFile(filePath, 'utf-8')
  } catch (error) {
    if (isMissingFile(error)) return []
    throw error
  }
  const records: RoutineRunRecord[] = []
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = parseRoutineRunRecord(JSON.parse(trimmed), routineId)
      if (parsed) records.push(parsed)
    } catch {
      // Ignore corrupt or partially written JSONL lines.
    }
  }
  return trimRoutineHistory(records)
}

/** List all valid 8-hex routine ids that currently have history files on disk. */
export async function listRoutineHistoryIds(historyDir: string): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(historyDir)
  } catch (error) {
    if (isMissingFile(error)) return []
    throw error
  }
  const ids: string[] = []
  for (const name of names.sort()) {
    const match = HISTORY_FILE_PATTERN.exec(name)
    if (match) ids.push(match[1]!)
  }
  return ids
}

/** Atomically persist up to 100 run records to `<historyDir>/<routineId>.jsonl`. */
export async function writeRoutineHistory(
  historyDir: string,
  routineId: string,
  runs: readonly RoutineRunRecord[],
): Promise<void> {
  const filePath = routineHistoryFilePath(historyDir, routineId)
  const trimmed = trimRoutineHistory(runs)
  await mkdir(historyDir, { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const payload = trimmed.length === 0 ? '' : `${trimmed.map(record => JSON.stringify(record)).join('\n')}\n`
  try {
    await writeFile(tempPath, payload, 'utf-8')
    await rename(tempPath, filePath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

/** Remove one routine's history file; a missing file is not an error. */
export async function removeRoutineHistory(historyDir: string, routineId: string): Promise<void> {
  const filePath = routineHistoryFilePath(historyDir, routineId)
  await unlink(filePath).catch((error: unknown) => {
    if (!isMissingFile(error)) throw error
  })
}
