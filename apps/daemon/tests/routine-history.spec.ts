import type { RoutineHistoryResult, RoutineRecord, RoutineRunRecord } from '@wrenyard/protocol/routine'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { AgentExecutor, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { createBotDirectory } from '../lib/daemon/services/bot-agents/config.mts'
import { createBotAgentKernel, type BotAgentKernel } from '../lib/daemon/services/bot-agents/kernel.mts'
import {
  INTERRUPTED_RUN_ERROR,
  MAX_ROUTINE_HISTORY,
  readRoutineHistory,
  removeRoutineHistory,
  routineHistoryFilePath,
  sanitizeRoutineDiagnostic,
  sortRoutineHistoryDesc,
  writeRoutineHistory,
} from '../lib/daemon/services/bot-agents/routine-history.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { createScheduler, type RoutineWakeMeta, type Scheduler } from '../lib/daemon/services/scheduler.mts'
import { registerAgentHandlers } from '../lib/server/handlers/agent.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { registerRoutineHandlers } from '../lib/server/handlers/routine.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

const ipc = { transport: 'ipc' }
const botId = 'helper'
const local = (day: number, hour: number, minute = 0, second = 0) => new Date(2026, 0, day, hour, minute, second)
const wsHash = (workspaceRoot: string) => createHash('sha256').update(workspaceRoot, 'utf8').digest('hex')

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('L1: routine-history storage and sanitization', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'routine-history-l1-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('rejects non-8-hex routine ids for Windows/NTFS path safety', async () => {
    const invalidIds = ['../escape', 'CON', 'ABCDEF12', '0123456', '012345678', '0123/567', '0123:567', '0123456g']
    for (const badId of invalidIds) {
      expect(() => routineHistoryFilePath(root, badId)).toThrow(/8 lowercase hex/)
      await expect(readRoutineHistory(root, badId)).rejects.toThrow(/8 lowercase hex/)
      await expect(writeRoutineHistory(root, badId, [])).rejects.toThrow(/8 lowercase hex/)
      await expect(removeRoutineHistory(root, badId)).rejects.toThrow(/8 lowercase hex/)
    }
    expect(routineHistoryFilePath(root, 'a1b2c3d4')).toBe(join(root, 'a1b2c3d4.jsonl'))
  })

  it('keeps at most 100 records in a JSONL ring buffer and ignores malformed lines', async () => {
    const id = '0123abcd'
    const baseMs = Date.parse('2026-01-05T10:00:00.000Z')
    const runs: RoutineRunRecord[] = Array.from({ length: 120 }, (_, index) => ({
      runId: `run-${index}`,
      routineId: id,
      botId,
      trigger: 'schedule',
      status: 'succeeded',
      startedAt: new Date(baseMs + index * 1000).toISOString(),
      finishedAt: new Date(baseMs + index * 1000 + 250).toISOString(),
      durationMs: 250,
      summary: `ok-${index}`,
    }))
    await writeRoutineHistory(root, id, runs)
    const filePath = routineHistoryFilePath(root, id)
    const rawLines = (await readFile(filePath, 'utf-8')).trim().split('\n')
    expect(rawLines).toHaveLength(MAX_ROUTINE_HISTORY)

    // Append a corrupt line and a record belonging to another routineId.
    await writeFile(
      filePath,
      `${rawLines.join('\n')}\n{not-json\n${JSON.stringify({ ...runs[0], routineId: 'ffffffff' })}\n`,
      'utf-8',
    )
    const loaded = await readRoutineHistory(root, id)
    expect(loaded).toHaveLength(MAX_ROUTINE_HISTORY)
    expect(loaded[0]!.runId).toBe('run-20')
    expect(loaded.at(-1)!.runId).toBe('run-119')

    const sorted = sortRoutineHistoryDesc(loaded, 5)
    expect(sorted.map(r => r.runId)).toEqual(['run-119', 'run-118', 'run-117', 'run-116', 'run-115'])

    await removeRoutineHistory(root, id)
    await expect(access(filePath)).rejects.toThrow()
    // Removing an already missing file is a no-op.
    await expect(removeRoutineHistory(root, id)).resolves.toBeUndefined()
  })

  it('redacts sensitive credentials and local/home paths before collapsing whitespace and truncating', () => {
    const home = homedir()
    const quotedPath = join(root, 'secret-project', 'My Docs', 'config.json')
    const homeFile = join(home, '.wrenyard', 'private.key')
    const tildePath = ['~', '.ssh', 'id_rsa'].join('/')
    const winPath = ['C:', 'ProgramData', 'wrenyard', 'secret.txt'].join('\\')
    const fileUri = pathToFileURL(join(root, 'nested', 'token.json')).href
    const fakeApiKey = ['sk', 'live', 'secret1234567890'].join('-')
    const raw = [
      `ENOENT: no such file or directory, open '${quotedPath}'`,
      `Home path: ${homeFile} and ${tildePath}`,
      `Windows path: ${winPath} and ${fileUri}`,
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0In0.sig12345',
      `api_key=${fakeApiKey} endpoint https://api.example.com/v1/health (3/5)`,
    ].join('\n')
    const sanitized = sanitizeRoutineDiagnostic(raw, 400)
    expect(sanitized).toContain('[REDACTED]')
    expect(sanitized).toContain('[path]')
    expect(sanitized).toContain('https://api.example.com/v1/health')
    expect(sanitized).toContain('(3/5)')
    expect(sanitized).not.toContain('eyJhbGci')
    expect(sanitized).not.toContain(fakeApiKey)
    expect(sanitized).not.toContain(root)
    expect(sanitized).not.toContain('secret-project')
    expect(sanitized).not.toContain(home)
    expect(sanitized).not.toContain('.ssh/id_rsa')
    expect(sanitized).not.toContain('ProgramData')
    expect(sanitized).not.toContain('token.json')
    expect(sanitized).not.toContain('\n')
  })

  it('redacts local paths immediately following Chinese diagnostic text without spaces while preserving URLs and slash words', () => {
    const home = homedir()
    const tempBase = basename(root)
    const cjkDigits = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'] as const
    const cjkTag = Array.from(tempBase.slice(-4), ch => cjkDigits[ch.charCodeAt(0) % cjkDigits.length]).join('')
    const localFile = join(root, 'cn-secret-dir', 'config.json')
    const spacedFile = join(root, 'cn-secret-dir', 'My Docs', 'report.json')
    const homeFile = join(home, '.wrenyard', 'cn-auth.json')
    const tempCjkPath = join(root, '私有目录', '机密配置')
    const nonAsciiRootNested = ['', '中文目录', tempBase, 'secret.json'].join('/')
    const nonAsciiRootNonAsciiExt = ['', '数据', `配置-${tempBase}.json`].join('/')
    const nonAsciiTrailingDir = ['', '中文目录', '子目录', ''].join('/')
    const pureCjkTwoSeg = ['', '私有目录', `子目录${cjkTag}`].join('/')
    const pureCjkThreeSeg = ['', '私有目录', `子目录${cjkTag}`, '机密配置'].join('/')
    const pureCjkSingleSeg = ['', `机密配置${cjkTag}`].join('/')
    const singleSegFile = ['', `${tempBase}.log`].join('/')
    const singleSegDir = ['', tempBase].join('/')
    const singleSegNonAsciiExt = ['', '配置文件.json'].join('/')
    const singleSegDotfile = ['', '.env'].join('/')
    const tildePath = ['~', '.ssh', 'id_ed25519'].join('/')
    const winPath = ['C:', 'ProgramData', 'wrenyard', 'cn-config.txt'].join('\\')
    const uncPath = ['\\\\fileserver', 'private-share', 'audit.log'].join('\\')
    const fileUri = pathToFileURL(join(root, 'cn-uri-dir', 'state.json')).href

    expect(sanitizeRoutineDiagnostic(`读取失败：${localFile}`, 400)).toBe('读取失败：[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败:${localFile}`, 400)).toBe('读取失败:[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${localFile}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${tempCjkPath}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`打开文件${homeFile}`, 400)).toBe('打开文件[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${nonAsciiRootNested}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${nonAsciiRootNonAsciiExt}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${nonAsciiTrailingDir}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${pureCjkTwoSeg}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`打开文件${pureCjkThreeSeg}`, 400)).toBe('打开文件[path]')
    expect(sanitizeRoutineDiagnostic(`访问${pureCjkTwoSeg}（权限不足）`, 400)).toBe('访问[path]（权限不足）')
    expect(sanitizeRoutineDiagnostic(`读取失败${pureCjkSingleSeg}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`扫描${pureCjkSingleSeg}`, 400)).toBe('扫描[path]')
    expect(sanitizeRoutineDiagnostic(`同步${pureCjkSingleSeg}（权限不足）`, 400)).toBe('同步[path]（权限不足）')
    expect(sanitizeRoutineDiagnostic(`检查完成${pureCjkSingleSeg}`, 400)).toBe('检查完成[path]')
    expect(sanitizeRoutineDiagnostic(`发现异常${pureCjkSingleSeg}`, 400)).toBe('发现异常[path]')
    expect(sanitizeRoutineDiagnostic(`清理${['', '目录'].join('/')}`, 400)).toBe('清理[path]')
    expect(sanitizeRoutineDiagnostic(`校验失败${['', '文件'].join('/')}`, 400)).toBe('校验失败[path]')
    expect(sanitizeRoutineDiagnostic(`同步失败${['', '失败'].join('/')}`, 400)).toBe('同步失败[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${singleSegFile}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${singleSegDir}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${singleSegNonAsciiExt}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${singleSegDotfile}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${nonAsciiRootNested}（权限不足）`, 400)).toBe('读取失败[path]（权限不足）')
    expect(sanitizeRoutineDiagnostic(`读取失败“${spacedFile}”`, 400)).toBe('读取失败“[path]”')
    expect(sanitizeRoutineDiagnostic(`读取失败「${spacedFile}」`, 400)).toBe('读取失败「[path]」')
    expect(sanitizeRoutineDiagnostic(`读取失败：${localFile}（权限不足）`, 400)).toBe('读取失败：[path]（权限不足）')
    expect(sanitizeRoutineDiagnostic(`读取失败${winPath}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`访问${uncPath}`, 400)).toBe('访问[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${fileUri}`, 400)).toBe('读取失败[path]')
    expect(sanitizeRoutineDiagnostic(`读取失败${tildePath}`, 400)).toBe('读取失败[path]')

    const combined = sanitizeRoutineDiagnostic(
      `读取失败：${localFile}，读取失败${pureCjkThreeSeg}，扫描${pureCjkSingleSeg}，读取失败${nonAsciiRootNested}，打开文件${homeFile}，访问https://api.example.com/v1/health（重试），文档https://example.com/公开文档/详情，状态：成功/失败。启用/禁用/暂停，操作：增/删/改/查，周期：年/月/日，目录/文件，比例 (3/5)`,
      500,
    )
    expect(combined).toBe(
      '读取失败：[path]，读取失败[path]，扫描[path]，读取失败[path]，打开文件[path]，访问https://api.example.com/v1/health（重试），文档https://example.com/公开文档/详情，状态：成功/失败。启用/禁用/暂停，操作：增/删/改/查，周期：年/月/日，目录/文件，比例 (3/5)',
    )
    expect(combined).not.toContain(root)
    expect(combined).not.toContain(home)
    expect(combined).not.toContain(tempBase)
    expect(combined).not.toContain(cjkTag)
    expect(combined).not.toContain('私有目录')
    expect(combined).not.toContain('机密配置')
    expect(combined).not.toContain('中文目录')
    expect(combined).not.toContain('cn-secret-dir')
    expect(combined).not.toContain('cn-auth.json')
  })
})

describe('L1: scheduler run history, redaction, busy skip coalescing, restart recovery and RPC', () => {
  let root: string
  let workspaceRoot: string
  let stateRoot: string
  let statePath: string
  let historyDir: string
  let scheduler: Scheduler
  let rpc: RpcRouter
  let isBusy: boolean
  const wake = vi.fn<(routine: RoutineRecord, meta: RoutineWakeMeta) => void | Promise<void>>()

  function makeScheduler() {
    return createScheduler({
      statePath,
      workspaceRoot,
      wake,
      busy: () => isBusy,
    })
  }

  beforeEach(async () => {
    vi.useFakeTimers({ now: local(5, 10, 0) })
    root = await mkdtemp(join(tmpdir(), 'routine-history-sched-'))
    workspaceRoot = join(root, 'workspace')
    stateRoot = join(root, 'state')
    statePath = join(stateRoot, 'routines.json')
    historyDir = join(stateRoot, 'routines-history', wsHash(workspaceRoot))
    await mkdir(workspaceRoot, { recursive: true })
    isBusy = false
    wake.mockReset()
    scheduler = makeScheduler()
    rpc = new RpcRouter()
    registerRoutineHandlers(rpc, { scheduler })
  })

  afterEach(async () => {
    scheduler.stop()
    await scheduler.flush()
    await rm(root, { recursive: true, force: true })
  })

  it('persists running state on enqueue without incrementing runCount, and settles on completeRun', async () => {
    await scheduler.prepare()
    const created = scheduler.create({ botId, prompt: 'Check health', intervalMinutes: 10 })
    vi.setSystemTime(local(5, 10, 10))
    await scheduler.start()
    await scheduler.flush()

    expect(wake).toHaveBeenCalledTimes(1)
    const [wokenRoutine, meta] = wake.mock.calls[0]!
    expect(wokenRoutine.id).toBe(created.id)
    expect(meta.trigger).toBe('schedule')
    expect(meta.runId).toBeTruthy()

    // Enqueue alone must NOT increment runCount or set lastRunAt.
    const beforeSettle = scheduler.list().routines[0]!
    expect(beforeSettle.runCount).toBe(0)
    expect(beforeSettle.lastRunAt).toBeUndefined()

    const runningHistory = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(runningHistory.runs).toHaveLength(1)
    expect(runningHistory.runs[0]).toMatchObject({
      runId: meta.runId,
      routineId: created.id,
      botId,
      trigger: 'schedule',
      status: 'running',
      startedAt: local(5, 10, 10).toISOString(),
    })

    // History file is stored under <stateRoot>/routines-history/<wsHash>/<routineId>.jsonl (outside workspace).
    const historyFile = join(historyDir, `${created.id}.jsonl`)
    const persistedRaw = await readFile(historyFile, 'utf-8')
    expect(JSON.parse(persistedRaw.trim())).toMatchObject({ runId: meta.runId, status: 'running' })

    // Now settle as succeeded after 2.5 seconds.
    vi.setSystemTime(local(5, 10, 10, 2))
    scheduler.completeRun(created.id, meta.runId, {
      status: 'succeeded',
      summary: '巡检完成，无异常（NO_REPLY）',
    })
    // Duplicate completion is idempotent and does not double-increment runCount.
    scheduler.completeRun(created.id, meta.runId, {
      status: 'succeeded',
      summary: 'duplicate',
    })
    await scheduler.flush()

    const afterSettle = scheduler.list().routines[0]!
    expect(afterSettle.runCount).toBe(1)
    expect(afterSettle.lastRunAt).toBe(local(5, 10, 10, 2).toISOString())
    expect(afterSettle.lastError).toBeUndefined()

    const settledHistory = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(settledHistory.runs).toHaveLength(1)
    expect(settledHistory.runs[0]).toMatchObject({
      runId: meta.runId,
      status: 'succeeded',
      durationMs: 2000,
      finishedAt: local(5, 10, 10, 2).toISOString(),
      summary: '巡检完成，无异常（NO_REPLY）',
    })
  })

  it('persists the running record to disk BEFORE invoking wake', async () => {
    await scheduler.prepare()
    const created = scheduler.create({ botId, prompt: 'Persist first', intervalMinutes: 10 })
    const historyFile = join(historyDir, `${created.id}.jsonl`)

    let observedRecords: RoutineRunRecord[] = []
    wake.mockImplementationOnce(async (_routine, meta) => {
      // Read the JSONL file directly during wake() without calling scheduler.flush().
      const raw = await readFile(historyFile, 'utf-8')
      observedRecords = raw.trim().split('\n').map(line => JSON.parse(line) as RoutineRunRecord)
      expect(observedRecords).toContainEqual(expect.objectContaining({
        runId: meta.runId,
        routineId: created.id,
        status: 'running',
        trigger: 'schedule',
      }))
    })

    vi.setSystemTime(local(5, 10, 10))
    await scheduler.start()

    expect(wake).toHaveBeenCalledTimes(1)
    expect(observedRecords).toHaveLength(1)
    expect(observedRecords[0]!.status).toBe('running')
  })

  it('does not wake the bot and converges to failed with redacted error when history persistence fails', async () => {
    // Point historyDir to a regular file so mkdir/write fails with a filesystem error containing local paths.
    const blockedHistoryPath = join(root, 'blocked-history-file')
    await writeFile(blockedHistoryPath, 'not-a-directory', 'utf-8')

    const failingScheduler = createScheduler({
      statePath: join(root, 'failing-routines.json'),
      historyDir: blockedHistoryPath,
      workspaceRoot,
      wake,
      busy: () => isBusy,
    })
    const failingRpc = new RpcRouter()
    registerRoutineHandlers(failingRpc, { scheduler: failingScheduler })
    try {
      await failingScheduler.prepare()
      const created = failingScheduler.create({ botId, prompt: 'Cannot persist', intervalMinutes: 10 })
      vi.setSystemTime(local(5, 10, 10))
      await failingScheduler.start()

      // Bot must NOT be woken when persisting the running record failed.
      expect(wake).not.toHaveBeenCalled()

      const routine = failingScheduler.list().routines[0]!
      expect(routine.runCount).toBe(0)
      expect(routine.lastRunAt).toBeUndefined()
      expect(routine.lastError).toBeTruthy()
      expect(routine.lastError).not.toContain(root)
      expect(routine.lastError).not.toContain('blocked-history-file')

      const { runs } = await failingRpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({
        status: 'failed',
        trigger: 'schedule',
        error: routine.lastError,
      })
      expect(runs[0]!.finishedAt).toBeDefined()
      expect(runs[0]!.error).not.toContain(root)
      expect(runs[0]!.error).not.toContain('blocked-history-file')
    } finally {
      failingScheduler.stop()
      await failingScheduler.flush().catch(() => {})
    }
  })

  it('converges enqueue exceptions to failed with redacted credentials and local paths', async () => {
    await scheduler.prepare()
    const created = scheduler.create({ botId, prompt: 'Check API', intervalMinutes: 5 })
    const secretFile = join(workspaceRoot, 'secret-workspace', 'creds.json')
    wake.mockRejectedValueOnce(new Error(
      `ENOENT: no such file or directory, open '${secretFile}' `
      + 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.body.sig token=ghp_1234567890abcdefghij123456',
    ))

    vi.setSystemTime(local(5, 10, 5))
    await scheduler.start()
    await scheduler.flush()

    const routine = scheduler.list().routines[0]!
    expect(routine.runCount).toBe(0)
    expect(routine.lastRunAt).toBeUndefined()
    expect(routine.lastError).toContain('[REDACTED]')
    expect(routine.lastError).toContain('[path]')
    expect(routine.lastError).not.toContain('eyJhbGci')
    expect(routine.lastError).not.toContain('ghp_1234567890')
    expect(routine.lastError).not.toContain(workspaceRoot)
    expect(routine.lastError).not.toContain('secret-workspace')
    expect(routine.lastError).not.toContain('creds.json')

    const { runs } = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      status: 'failed',
      trigger: 'schedule',
      error: routine.lastError,
      durationMs: 0,
    })
    expect(runs[0]!.finishedAt).toBeDefined()
  })

  it('distinguishes manual trigger from scheduled trigger via routine.run', async () => {
    await scheduler.prepare()
    const created = scheduler.create({ botId, prompt: 'Manual check', intervalMinutes: 60 })
    await rpc.invoke('routine.run', { id: created.id }, ipc)
    await vi.advanceTimersByTimeAsync(0)
    await scheduler.flush()

    expect(wake).toHaveBeenCalledTimes(1)
    expect(wake.mock.calls[0]![1].trigger).toBe('manual')
    const { runs } = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ trigger: 'manual', status: 'running' })
  })

  it('records busy skips and coalesces adjacent skipped records without flooding', async () => {
    await scheduler.prepare()
    const created = scheduler.create({ botId, prompt: 'Frequent check', intervalMinutes: 1 })
    isBusy = true

    vi.setSystemTime(local(5, 10, 1, 0))
    await scheduler.start()
    vi.setSystemTime(local(5, 10, 1, 5))
    await vi.advanceTimersByTimeAsync(5_000)
    vi.setSystemTime(local(5, 10, 1, 10))
    await vi.advanceTimersByTimeAsync(5_000)
    await scheduler.flush()

    expect(wake).not.toHaveBeenCalled()
    let history = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(history.runs).toHaveLength(1)
    expect(history.runs[0]).toMatchObject({
      status: 'skipped',
      trigger: 'schedule',
      skippedCount: 3,
      startedAt: local(5, 10, 1, 0).toISOString(),
      finishedAt: local(5, 10, 1, 15).toISOString(),
    })

    // Free up busy gate so a real run fires, then become busy again for a non-adjacent skip.
    isBusy = false
    await vi.advanceTimersByTimeAsync(5_000)
    await scheduler.flush()
    expect(wake).toHaveBeenCalledTimes(1)
    const [, firstMeta] = wake.mock.calls[0]!
    scheduler.completeRun(created.id, firstMeta.runId, { status: 'succeeded', summary: 'ok' })

    isBusy = true
    await vi.advanceTimersByTimeAsync(60_000)
    await scheduler.flush()

    history = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(history.runs).toHaveLength(3)
    expect(history.runs.map(r => r.status)).toEqual(['skipped', 'succeeded', 'skipped'])
    expect(history.runs[0]!.skippedCount).toBeGreaterThanOrEqual(1)
    expect(history.runs[2]!.skippedCount).toBe(3)
  })

  it('converges residual running records to failed on daemon restart prepareStore', async () => {
    await scheduler.prepare()
    const created = scheduler.create({ botId, prompt: 'Long check', intervalMinutes: 30 })
    vi.setSystemTime(local(5, 10, 30, 0))
    await scheduler.start()
    await scheduler.flush()
    expect(scheduler.history(created.id).runs[0]!.status).toBe('running')

    // Simulate daemon crash/stop before completeRun arrives.
    scheduler.stop()
    await scheduler.flush()

    // Restart with a new scheduler instance 45 seconds later.
    vi.setSystemTime(local(5, 10, 30, 45))
    scheduler = makeScheduler()
    rpc = new RpcRouter()
    registerRoutineHandlers(rpc, { scheduler })
    await scheduler.prepare()
    await scheduler.flush()

    const { runs } = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      status: 'failed',
      error: INTERRUPTED_RUN_ERROR,
      durationMs: 45_000,
      finishedAt: local(5, 10, 30, 45).toISOString(),
    })
    expect(scheduler.list().routines[0]!.lastError).toBe(INTERRUPTED_RUN_ERROR)
    expect(scheduler.list().routines[0]!.runCount).toBe(0)

    // A late succeeded settlement after restart interruption MUST NOT overwrite the failed record.
    scheduler.completeRun(created.id, runs[0]!.runId, {
      status: 'succeeded',
      summary: 'late success after restart',
    })
    await scheduler.flush()
    const afterLate = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(afterLate.runs).toHaveLength(1)
    expect(afterLate.runs[0]).toMatchObject({
      runId: runs[0]!.runId,
      status: 'failed',
      error: INTERRUPTED_RUN_ERROR,
    })
    expect(afterLate.runs[0]!.summary).toBeUndefined()
    expect(scheduler.list().routines[0]!.runCount).toBe(0)
    expect(scheduler.list().routines[0]!.lastRunAt).toBeUndefined()
    expect(scheduler.list().routines[0]!.lastError).toBe(INTERRUPTED_RUN_ERROR)
  })

  it('never overwrites a failed run with succeeded on subsequent completeRun calls', async () => {
    await scheduler.prepare()
    const created = scheduler.create({ botId, prompt: 'Immutable failure', intervalMinutes: 10 })

    // 1. Run settled as failed via completeRun cannot later flip to succeeded.
    vi.setSystemTime(local(5, 10, 10, 0))
    await scheduler.start()
    await scheduler.flush()
    const [, firstMeta] = wake.mock.calls[0]!

    vi.setSystemTime(local(5, 10, 10, 3))
    scheduler.completeRun(created.id, firstMeta.runId, { status: 'failed', error: '执行超时' })
    scheduler.completeRun(created.id, firstMeta.runId, { status: 'succeeded', summary: '误报成功' })
    await scheduler.flush()

    const firstRoutine = scheduler.list().routines[0]!
    expect(firstRoutine.runCount).toBe(0)
    expect(firstRoutine.lastRunAt).toBeUndefined()
    expect(firstRoutine.lastError).toBe('执行超时')

    const firstHistory = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(firstHistory.runs[0]).toMatchObject({
      runId: firstMeta.runId,
      status: 'failed',
      error: '执行超时',
    })
    expect(firstHistory.runs[0]!.summary).toBeUndefined()

    // 2. Run failed immediately at enqueue time (wake rejection) cannot later flip to succeeded.
    wake.mockRejectedValueOnce(new Error('bot unavailable'))
    vi.setSystemTime(local(5, 10, 20, 0))
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await scheduler.flush()

    const afterEnqueueFail = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(afterEnqueueFail.runs).toHaveLength(2)
    const enqueueFailedRun = afterEnqueueFail.runs[0]!
    expect(enqueueFailedRun.status).toBe('failed')

    scheduler.completeRun(created.id, enqueueFailedRun.runId, { status: 'succeeded', summary: '晚到成功' })
    await scheduler.flush()

    const finalHistory = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(finalHistory.runs[0]).toMatchObject({
      runId: enqueueFailedRun.runId,
      status: 'failed',
      error: 'bot unavailable',
    })
    expect(finalHistory.runs[0]!.summary).toBeUndefined()
    expect(scheduler.list().routines[0]!.runCount).toBe(0)
    expect(scheduler.list().routines[0]!.lastRunAt).toBeUndefined()
    expect(scheduler.list().routines[0]!.lastError).toBe('bot unavailable')
  })

  it('enforces routine.history sorting, limit cap (100), schema validation, and cleanup on delete', async () => {
    await scheduler.prepare()
    const created = scheduler.create({ botId, prompt: 'Bulk runs', intervalMinutes: 1 })
    const baseMs = Date.parse('2026-01-05T08:00:00.000Z')
    // Write 115 unsorted entries directly to disk, then reload via prepareStore.
    const rawRuns: RoutineRunRecord[] = Array.from({ length: 115 }, (_, index) => ({
      runId: `run-${index}`,
      routineId: created.id,
      botId,
      trigger: index % 2 === 0 ? 'schedule' : 'manual',
      status: 'succeeded',
      startedAt: new Date(baseMs + index * 60_000).toISOString(),
      finishedAt: new Date(baseMs + index * 60_000 + 500).toISOString(),
      durationMs: 500,
      summary: `run-${index}`,
    }))
    await writeRoutineHistory(historyDir, created.id, rawRuns)
    await scheduler.flush()
    scheduler.stop()

    scheduler = makeScheduler()
    rpc = new RpcRouter()
    registerRoutineHandlers(rpc, { scheduler })
    await scheduler.prepare()

    // Default returns at most 100 entries, newest startedAt first.
    const all = await rpc.invoke('routine.history', { id: created.id }, ipc) as RoutineHistoryResult
    expect(all.runs).toHaveLength(100)
    expect(all.runs[0]!.runId).toBe('run-114')
    expect(all.runs.at(-1)!.runId).toBe('run-15')

    // Respects limit parameter.
    const limited = await rpc.invoke('routine.history', { id: created.id, limit: 3 }, ipc) as RoutineHistoryResult
    expect(limited.runs.map(r => r.runId)).toEqual(['run-114', 'run-113', 'run-112'])

    // Rejects non-IPC transport, out-of-range limit, invalid id, and unknown id.
    await expect(rpc.invoke('routine.history', { id: created.id }, { transport: 'http' })).rejects.toThrow(/IPC/)
    await expect(rpc.invoke('routine.history', { id: created.id, limit: 101 }, ipc)).rejects.toThrow()
    await expect(rpc.invoke('routine.history', { id: created.id, limit: 0 }, ipc)).rejects.toThrow()
    await expect(rpc.invoke('routine.history', { id: '../bad01' }, ipc)).rejects.toThrow()
    await expect(rpc.invoke('routine.history', { id: 'ffffffff' }, ipc)).rejects.toThrow(/unknown routine/)

    // Deleting the routine removes its history JSONL file from disk.
    const historyFile = join(historyDir, `${created.id}.jsonl`)
    await expect(access(historyFile)).resolves.toBeUndefined()
    await rpc.invoke('routine.delete', { id: created.id }, ipc)
    await scheduler.flush()
    await expect(access(historyFile)).rejects.toThrow()
  })
})

describe('L2: scheduler and bot kernel end-to-end routine history writeback', () => {
  let root: string
  let stateRoot: string
  let rpc: RpcRouter
  let channels: ChannelStore
  let kernel: BotAgentKernel
  let scheduler: Scheduler
  let runtime: AgentExecutor
  let runHandler: (spec: AgentRunSpec) => Promise<{
    finalText?: string
    exitCode?: number
    timedOut?: boolean
    cancelled?: boolean
    error?: string
  }>

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'routine-history-l2-'))
    stateRoot = join(root, 'state')
    const workspaceBotsDir = join(root, 'bots')
    vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
    await mkdir(workspaceBotsDir, { recursive: true })
    await createBotDirectory(join(workspaceBotsDir, 'helper'), {
      name: 'Helper',
      body: '',
    }, true, { message: true })
    await createBotDirectory(join(workspaceBotsDir, 'paused-bot'), {
      name: 'Paused Bot',
      body: '',
    }, false)
    await writeFile(
      join(workspaceBotsDir, 'paused-bot', 'bot.json'),
      `${JSON.stringify({ enabled: false, primary: false, tools: {} }, null, 2)}\n`,
      'utf-8',
    )

    const readConfig = () => normalizeWrenyardServiceConfig(
      { workspace: { root }, models: { default: { model: 'fixture/bot' } } },
      { configDir: root },
    )
    runtime = new AgentExecutor({ readConfig })
    runHandler = async () => ({ finalText: 'NO_REPLY' })
    vi.spyOn(runtime, 'run').mockImplementation(async (spec, options) => {
      const outcome = await runHandler(spec)
      const finalText = outcome.finalText ?? ''
      const exitCode = outcome.exitCode ?? (outcome.error || outcome.timedOut ? 1 : 0)
      if (!outcome.error && !outcome.timedOut && exitCode === 0) {
        options?.onEvent?.({ type: 'turn.finished', runId: spec.meta.runId, attempt: 0, ts: Date.now(), finalText })
      }
      const model = 'fixture/bot'
      return {
        runId: spec.meta.runId,
        pid: 0,
        model,
        subscribe: () => () => {},
        cancel: async () => {},
        result: Promise.resolve({
          status: outcome.error || outcome.timedOut || exitCode !== 0 ? 'failed' as const : 'completed' as const,
          finalText,
          exitCode,
          model,
          reasoningEffort: 'default',
          outputStarted: true,
          timedOut: outcome.timedOut ?? false,
          cancelled: outcome.cancelled ?? false,
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        }),
      }
    })

    channels = new ChannelStore({ workspaceRoot: root, stateRoot })
    rpc = new RpcRouter()
    scheduler = createScheduler({
      statePath: join(stateRoot, 'routines.json'),
      historyDir: join(stateRoot, 'routines-history', wsHash(root)),
      workspaceRoot: root,
      wake: (routine, meta) => kernel.wakeRoutine(routine, meta),
      busy: routine => kernel.routineBusy(routine),
    })
    kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir,
      deviceBotsDir: join(root, 'device'),
      stateDir: join(stateRoot, 'bot-agents', wsHash(root)),
      routines: scheduler,
      piRuntime: runtime,
      rpc,
      channels,
      log: () => {},
    })
    registerProjectHandlers(rpc, { workspaceRoot: root })
    registerChannelHandlers(rpc, channels)
    registerAgentHandlers(rpc, { kernel })
    registerRoutineHandlers(rpc, { scheduler })
    await scheduler.prepare()
    await kernel.start()
  })

  afterEach(async () => {
    scheduler.stop()
    await scheduler.flush()
    await kernel.stop()
    await rm(root, { recursive: true, force: true })
  })

  async function waitIdle() {
    await expect.poll(() => scheduler.ticking || kernel.busy || kernel.list().some(bot => bot.queued > 0)).toBe(false)
    await scheduler.flush()
  }

  it('writes NO_REPLY summary, runCount and lastRunAt after a silent routine turn succeeds', async () => {
    runHandler = async () => ({ finalText: 'NO_REPLY' })
    const { routine } = await rpc.invoke('routine.create', { botId: 'helper', prompt: 'Inspect logs', intervalMinutes: 60 }, ipc) as { routine: RoutineRecord }
    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await waitIdle()

    const { routines } = await rpc.invoke('routine.list', { botId: 'helper' }, ipc) as { routines: RoutineRecord[] }
    expect(routines[0]!.runCount).toBe(1)
    expect(routines[0]!.lastRunAt).toBeDefined()
    expect(routines[0]!.lastError).toBeUndefined()

    const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      routineId: routine.id,
      botId: 'helper',
      trigger: 'manual',
      status: 'succeeded',
      summary: '巡检完成，无异常（NO_REPLY）',
    })
    expect(runs[0]!.finishedAt).toBeDefined()
    expect(runs[0]!.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('records alert title summary when the routine sends a notify_user reminder', async () => {
    runHandler = async (spec) => {
      const url = spec.env?.WRENYARD_BOT_TOOL_URL
      const token = spec.env?.WRENYARD_BOT_TOOL_TOKEN
      expect(url).toBeTruthy()
      const response = await fetch(url!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: token!,
        },
        body: JSON.stringify({
          id: 'call-notify-1',
          name: 'notify_user',
          arguments: JSON.stringify({
            title: '构建队列积压',
            text: '当前有 3 个任务等待超过 30 分钟，请查看。',
            severity: 'warning',
          }),
        }),
      })
      expect(response.ok).toBe(true)
      return { finalText: 'Alert queued.' }
    }

    const { routine } = await rpc.invoke('routine.create', { botId: 'helper', prompt: 'Check queue', intervalMinutes: 60 }, ipc) as { routine: RoutineRecord }
    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await waitIdle()

    const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      status: 'succeeded',
      summary: '已发送提醒：构建队列积压',
    })
  })

  it('uses redacted first line of plain text reply without leaking secrets or local paths', async () => {
    const repoConfig = join(root, 'private-repo', 'config.json')
    const homeAuth = join(homedir(), '.wrenyard', 'auth.json')
    const fakeApiKey = ['sk', 'live', 'secret9876543210'].join('-')
    runHandler = async () => ({
      finalText: `Checked ${repoConfig} and ${homeAuth} with api_key=${fakeApiKey}\nSecond line details`,
    })
    const { routine } = await rpc.invoke('routine.create', { botId: 'helper', prompt: 'Check endpoint', intervalMinutes: 60 }, ipc) as { routine: RoutineRecord }
    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await waitIdle()

    const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(runs).toHaveLength(1)
    expect(runs[0]!.status).toBe('succeeded')
    expect(runs[0]!.summary).toContain('Checked [path] and [path]')
    expect(runs[0]!.summary).toContain('[REDACTED]')
    expect(runs[0]!.summary).not.toContain(fakeApiKey)
    expect(runs[0]!.summary).not.toContain(root)
    expect(runs[0]!.summary).not.toContain(homedir())
    expect(runs[0]!.summary).not.toContain('private-repo')
    expect(runs[0]!.summary).not.toContain('.wrenyard/auth.json')
    expect(runs[0]!.summary).not.toContain('Second line')
  })

  it('records failed status and redacted error (credentials and local paths) on Pi failure and timeout without incrementing runCount', async () => {
    const { routine } = await rpc.invoke('routine.create', { botId: 'helper', prompt: 'Inspect', intervalMinutes: 60 }, ipc) as { routine: RoutineRecord }
    const secretKeyPath = join(root, 'secret-dir', 'key.pem')

    // First run fails with both a local path and a credential in the error message.
    runHandler = async () => ({
      error: `ENOENT: open '${secretKeyPath}' Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.aaaa.bbbb`,
      exitCode: 1,
    })
    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await waitIdle()

    let list = await rpc.invoke('routine.list', { botId: 'helper' }, ipc) as { routines: RoutineRecord[] }
    expect(list.routines[0]!.runCount).toBe(0)
    expect(list.routines[0]!.lastRunAt).toBeUndefined()
    expect(list.routines[0]!.lastError).toContain('[REDACTED]')
    expect(list.routines[0]!.lastError).toContain('[path]')
    expect(list.routines[0]!.lastError).not.toContain('eyJhbGci')
    expect(list.routines[0]!.lastError).not.toContain(root)
    expect(list.routines[0]!.lastError).not.toContain('secret-dir')
    expect(list.routines[0]!.lastError).not.toContain('key.pem')

    // Second run times out.
    runHandler = async () => ({ timedOut: true, exitCode: 1 })
    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await waitIdle()

    list = await rpc.invoke('routine.list', { botId: 'helper' }, ipc) as { routines: RoutineRecord[] }
    expect(list.routines[0]!.runCount).toBe(0)
    expect(list.routines[0]!.lastError).toMatch(/timed out/i)

    const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(runs).toHaveLength(2)
    expect(runs[0]).toMatchObject({ status: 'failed' })
    expect(runs[0]!.error).toMatch(/timed out/i)
    expect(runs[1]).toMatchObject({ status: 'failed' })
    expect(runs[1]!.error).toContain('[REDACTED]')
    expect(runs[1]!.error).toContain('[path]')
    expect(runs[1]!.error).not.toContain('eyJhbGci')
    expect(runs[1]!.error).not.toContain(root)
    expect(runs[1]!.error).not.toContain('secret-dir')
    expect(runs[1]!.error).not.toContain('key.pem')
  })

  it('persists routineRunId on kernel wake state and fails fast for disabled bots', async () => {
    // 1. Disabled bot fails immediately at enqueue time.
    const { routine: disabledRoutine } = await rpc.invoke(
      'routine.create',
      { botId: 'paused-bot', prompt: 'Should fail', intervalMinutes: 60 },
      ipc,
    ) as { routine: RoutineRecord }
    await rpc.invoke('routine.run', { id: disabledRoutine.id }, ipc)
    await expect.poll(async () => {
      const { runs } = await rpc.invoke('routine.history', { id: disabledRoutine.id }, ipc) as RoutineHistoryResult
      return runs[0]?.status
    }).toBe('failed')
    await scheduler.flush()
    const disabledList = await rpc.invoke('routine.list', { botId: 'paused-bot' }, ipc) as { routines: RoutineRecord[] }
    expect(disabledList.routines[0]!.runCount).toBe(0)
    expect(disabledList.routines[0]!.lastError).toMatch(/disabled/)

    // 2. Active bot persists routineRunId on the queued wake in state.json while turn is running.
    let releaseTurn!: () => void
    let startedTurn!: () => void
    const turnStarted = new Promise<void>(resolve => { startedTurn = resolve })
    const turnHeld = new Promise<void>(resolve => { releaseTurn = resolve })
    runHandler = async () => {
      startedTurn()
      await turnHeld
      return { finalText: 'NO_REPLY' }
    }

    const { routine } = await rpc.invoke('routine.create', { botId: 'helper', prompt: 'Hold turn', intervalMinutes: 60 }, ipc) as { routine: RoutineRecord }
    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    let expectedRunId = ''
    try {
      await turnStarted

      const { runs: inflightRuns } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
      expect(inflightRuns).toHaveLength(1)
      expect(inflightRuns[0]!.status).toBe('running')
      expectedRunId = inflightRuns[0]!.runId

      const kernelStatePath = join(stateRoot, 'bot-agents', wsHash(root), 'kernel.json')
      const rawState = JSON.parse(await readFile(kernelStatePath, 'utf-8')) as {
        bots: Record<string, { queue: Array<{ routineId?: string; routineRunId?: string }> }>
      }
      expect(rawState.bots.helper?.queue[0]).toMatchObject({
        routineId: routine.id,
        routineRunId: expectedRunId,
      })
    } finally {
      releaseTurn()
    }
    await waitIdle()

    const { runs: finishedRuns } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(finishedRuns).toHaveLength(1)
    expect(finishedRuns[0]).toMatchObject({
      runId: expectedRunId,
      status: 'succeeded',
      summary: '巡检完成，无异常（NO_REPLY）',
    })
  })

  it('settles queued routine wakes as failed and clears routineBusy when bot becomes unavailable before turn starts', async () => {
    let releaseBlockingTurn!: () => void
    let blockingTurnStarted!: () => void
    const blockingStarted = new Promise<void>(resolve => { blockingTurnStarted = resolve })
    const blockingHeld = new Promise<void>(resolve => { releaseBlockingTurn = resolve })

    let callIndex = 0
    runHandler = async () => {
      callIndex += 1
      if (callIndex === 1) {
        blockingTurnStarted()
        await blockingHeld
        return { finalText: 'Blocking turn done' }
      }
      return { finalText: 'NO_REPLY' }
    }

    const { routine } = await rpc.invoke(
      'routine.create',
      { botId: 'helper', prompt: 'Queued routine check', intervalMinutes: 60 },
      ipc,
    ) as { routine: RoutineRecord }

    // Start a blocking DM turn so the subsequent routine wake sits queued before its turn starts.
    kernel.wake('helper', 'Hold the queue')
    const helperConfigPath = join(root, 'bots', 'helper', 'bot.json')
    try {
      await blockingStarted

      // Enqueue the routine wake while helper is still enabled; wait until persisted AND queued in kernel.
      await rpc.invoke('routine.run', { id: routine.id }, ipc)
      await expect.poll(() => kernel.routineBusy(routine)).toBe(true)
      const { runs: queuedRuns } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
      expect(queuedRuns[0]?.status).toBe('running')

      // Disable helper on disk and force config reload BEFORE the routine turn starts.
      await writeFile(
        helperConfigPath,
        `${JSON.stringify({ enabled: false, primary: true, tools: { message: true } }, null, 2)}\n`,
        'utf-8',
      )
      await kernel.reconcileProjectBots(new Set(), new Set())
      expect(kernel.runnable('helper')).toBe(false)
    } finally {
      // Release the blocking DM turn so drain advances to the queued routine wake.
      releaseBlockingTurn()
    }

    await expect.poll(async () => {
      const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
      return runs[0]?.status
    }).toBe('failed')
    await scheduler.flush()

    // Routine must settle to failed and MUST NOT stay permanently busy.
    expect(kernel.routineBusy(routine)).toBe(false)
    const afterDisable = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(afterDisable.runs).toHaveLength(1)
    expect(afterDisable.runs[0]).toMatchObject({ status: 'failed' })
    expect(afterDisable.runs[0]!.error).toMatch(/disabled/)

    // Re-enable helper and trigger again: must execute and succeed instead of getting stuck in `skipped`.
    await writeFile(
      helperConfigPath,
      `${JSON.stringify({ enabled: true, primary: true, tools: { message: true } }, null, 2)}\n`,
      'utf-8',
    )
    await kernel.reconcileProjectBots(new Set(), new Set())
    expect(kernel.runnable('helper')).toBe(true)

    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await waitIdle()

    const afterRecovery = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(afterRecovery.runs).toHaveLength(2)
    expect(afterRecovery.runs[0]).toMatchObject({
      status: 'succeeded',
      summary: '巡检完成，无异常（NO_REPLY）',
    })
    expect(afterRecovery.runs[1]).toMatchObject({ status: 'failed' })
    expect(afterRecovery.runs.some(run => run.status === 'skipped')).toBe(false)
  })

  it('settles project bot routine wake as failed and clears routineBusy when project channel is unavailable', async () => {
    // Provision a project bot for `alpha` without creating its project channel in ChannelStore.
    await kernel.reconcileProjectBots(new Set(['alpha']), new Set())
    expect(kernel.runnable('alpha-bot')).toBe(true)

    const { routine } = await rpc.invoke(
      'routine.create',
      { botId: 'alpha-bot', prompt: 'Project health check', intervalMinutes: 60 },
      ipc,
    ) as { routine: RoutineRecord }

    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await expect.poll(async () => {
      const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
      return runs[0]?.status
    }).toBe('failed')
    await scheduler.flush()

    expect(kernel.routineBusy(routine)).toBe(false)
    const { runs: failedRuns } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(failedRuns).toHaveLength(1)
    expect(failedRuns[0]!.status).toBe('failed')
    expect(failedRuns[0]!.error).toMatch(/#alpha/)

    // Triggering again fails cleanly (not stuck in `skipped` due to stale routineBusy).
    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await expect.poll(async () => {
      const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
      return runs.length === 2 && runs[0]!.status === 'failed'
    }).toBe(true)
    await scheduler.flush()

    const { runs: secondRuns } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(secondRuns.map(run => run.status)).toEqual(['failed', 'failed'])
    expect(kernel.routineBusy(routine)).toBe(false)
  })

  it('keeps a failed routine run failed even when post-turn acknowledge throws and drain retries with inflight.finished', async () => {
    const { routine } = await rpc.invoke(
      'routine.create',
      { botId: 'helper', prompt: 'Fail then ack retry', intervalMinutes: 60 },
      ipc,
    ) as { routine: RoutineRecord }

    runHandler = async () => ({ error: 'upstream 503 unavailable', exitCode: 1 })
    const ackSpy = vi.spyOn(runtime, 'acknowledge').mockRejectedValueOnce(new Error('transient ack io error'))

    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await expect.poll(() => ackSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    await expect.poll(async () => {
      const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
      return runs[0]?.status
    }).toBe('failed')

    // Trigger another wake so drain retries the still-queued routine wake (which now has inflight.finished === true).
    runHandler = async () => ({ finalText: 'follow-up ok' })
    kernel.wake('helper', 'follow-up')
    await waitIdle()

    const { routines } = await rpc.invoke('routine.list', { botId: 'helper' }, ipc) as { routines: RoutineRecord[] }
    expect(routines[0]!.runCount).toBe(0)
    expect(routines[0]!.lastRunAt).toBeUndefined()
    expect(routines[0]!.lastError).toContain('upstream 503 unavailable')

    const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      status: 'failed',
    })
    expect(runs[0]!.error).toContain('upstream 503 unavailable')
    expect(runs[0]!.summary).toBeUndefined()
    expect(kernel.routineBusy(routine)).toBe(false)
  })

  it('never defaults a resumed inflight.finished routine wake without persisted outcome to succeeded', async () => {
    let releaseTurn!: () => void
    let startedTurn!: () => void
    const turnStarted = new Promise<void>(resolve => { startedTurn = resolve })
    const turnHeld = new Promise<void>(resolve => { releaseTurn = resolve })
    runHandler = async () => {
      startedTurn()
      await turnHeld
      return { finalText: 'NO_REPLY' }
    }

    const { routine } = await rpc.invoke(
      'routine.create',
      { botId: 'helper', prompt: 'Crash after finished flag', intervalMinutes: 60 },
      ipc,
    ) as { routine: RoutineRecord }
    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await turnStarted

    // Stop kernel while scheduler keeps the run in `running`, then simulate a wake persisted
    // with `inflight.finished = true` and no `routineOutcome`.
    const stopPromise = kernel.stop()
    releaseTurn()
    await stopPromise

    const kernelStatePath = join(stateRoot, 'bot-agents', wsHash(root), 'kernel.json')
    const rawState = JSON.parse(await readFile(kernelStatePath, 'utf-8')) as {
      bots: Record<string, { queue: Array<{ inflight?: { finished?: boolean }; routineOutcome?: unknown }> }>
    }
    const queuedWake = rawState.bots.helper?.queue[0]
    expect(queuedWake?.inflight).toBeDefined()
    queuedWake!.inflight!.finished = true
    delete queuedWake!.routineOutcome
    await writeFile(kernelStatePath, `${JSON.stringify(rawState, null, 2)}\n`, 'utf-8')

    // Start a fresh kernel attached to the same scheduler so drain processes the finished wake with running === false.
    kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir: join(root, 'bots'),
      deviceBotsDir: join(root, 'device'),
      stateDir: join(stateRoot, 'bot-agents', wsHash(root)),
      routines: scheduler,
      piRuntime: runtime,
      rpc,
      channels,
      log: () => {},
    })
    await kernel.start()
    await waitIdle()

    const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(runs).toHaveLength(1)
    expect(runs[0]!.status).toBe('failed')
    expect(runs[0]!.error).toBeTruthy()
    expect(runs[0]!.summary).toBeUndefined()

    const { routines } = await rpc.invoke('routine.list', { botId: 'helper' }, ipc) as { routines: RoutineRecord[] }
    expect(routines[0]!.runCount).toBe(0)
    expect(routines[0]!.lastRunAt).toBeUndefined()
  })

  it('settles as failed when the DM ledger already recorded turn.finished with status failed', async () => {
    // Establish helper's DM session first so bot.sessionId exists on disk.
    runHandler = async () => ({ finalText: 'hello' })
    kernel.wake('helper', 'init session')
    await waitIdle()

    let releaseTurn!: () => void
    let startedTurn!: () => void
    const turnStarted = new Promise<void>(resolve => { startedTurn = resolve })
    const turnHeld = new Promise<void>(resolve => { releaseTurn = resolve })
    runHandler = async () => {
      startedTurn()
      await turnHeld
      return { finalText: 'NO_REPLY' }
    }

    const { routine } = await rpc.invoke(
      'routine.create',
      { botId: 'helper', prompt: 'Ledger already failed', intervalMinutes: 60 },
      ipc,
    ) as { routine: RoutineRecord }
    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await turnStarted

    const stopPromise = kernel.stop()
    releaseTurn()
    await stopPromise

    const kernelDir = join(stateRoot, 'bot-agents', wsHash(root))
    const kernelStatePath = join(kernelDir, 'kernel.json')
    const rawState = JSON.parse(await readFile(kernelStatePath, 'utf-8')) as {
      bots: Record<string, { sessionId?: string; queue: Array<{ id: string; inflight?: unknown; routineOutcome?: unknown }> }>
    }
    const helperState = rawState.bots.helper!
    const sessionId = helperState.sessionId!
    expect(sessionId).toBeTruthy()
    const queuedWake = helperState.queue[0]!
    delete queuedWake.inflight
    delete queuedWake.routineOutcome
    await writeFile(kernelStatePath, `${JSON.stringify(rawState, null, 2)}\n`, 'utf-8')

    // Append a failed turn.finished entry for this wake id into helper's DM ledger.
    const ledger = createJsonlPersistence({ stateRoot: kernelDir, workspaceRoot: root })
    const writer = await ledger.open(sessionId, 'write')
    try {
      const existingEvents = writer.read()
      const nextTurn = (existingEvents.findLast(event => event.type === 'turn.started')?.turn ?? 0) + 1
      await writer.append({
        type: 'turn.started',
        turn: nextTurn,
        id: queuedWake.id,
        text: '',
        model: { provider: 'fixture', model: 'bot' },
      })
      await writer.append({
        type: 'turn.finished',
        turn: nextTurn,
        id: queuedWake.id,
        status: 'failed',
        error: 'prior turn crashed',
      })
    } finally {
      await writer.close()
    }

    kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir: join(root, 'bots'),
      deviceBotsDir: join(root, 'device'),
      stateDir: kernelDir,
      routines: scheduler,
      piRuntime: runtime,
      rpc,
      channels,
      log: () => {},
    })
    await kernel.start()
    await waitIdle()

    const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      status: 'failed',
      error: 'prior turn crashed',
    })
    expect(runs[0]!.summary).toBeUndefined()

    const { routines } = await rpc.invoke('routine.list', { botId: 'helper' }, ipc) as { routines: RoutineRecord[] }
    expect(routines[0]!.runCount).toBe(0)
    expect(routines[0]!.lastRunAt).toBeUndefined()
  })

  it('sanitizes failed routineOutcome before persisting to kernel.json when post-turn acknowledge fails or restarts', async () => {
    const { routine } = await rpc.invoke(
      'routine.create',
      { botId: 'helper', prompt: 'Redact before kernel persist', intervalMinutes: 60 },
      ipc,
    ) as { routine: RoutineRecord }

    const secretPath = join(root, 'kernel-secret-dir', 'credentials.pem')
    const fakeApiKey = ['sk', 'live', 'kernelpersist987654321'].join('-')
    const fakeJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTYifQ', 'sig99999'].join('.')
    runHandler = async () => ({
      error: `读取失败${secretPath} Authorization: Bearer ${fakeJwt} api_key=${fakeApiKey}`,
      exitCode: 1,
    })

    const ackSpy = vi.spyOn(runtime, 'acknowledge').mockRejectedValueOnce(new Error('ack cleanup io failure'))

    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await expect.poll(() => ackSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    await expect.poll(async () => {
      const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
      return runs[0]?.status
    }).toBe('failed')
    await scheduler.flush()

    // Inspect persisted kernel.json while the failed wake is still queued after acknowledge failure.
    const kernelDir = join(stateRoot, 'bot-agents', wsHash(root))
    const kernelStatePath = join(kernelDir, 'kernel.json')
    const rawKernelJson = await readFile(kernelStatePath, 'utf-8')
    const parsedKernel = JSON.parse(rawKernelJson) as {
      bots: Record<string, { queue: Array<{ inflight?: { finished?: boolean }; routineOutcome?: { status?: string; error?: string } }> }>
    }
    const persistedWake = parsedKernel.bots.helper?.queue[0]
    expect(persistedWake?.inflight?.finished).toBe(true)
    expect(persistedWake?.routineOutcome?.status).toBe('failed')
    expect(persistedWake?.routineOutcome?.error).toContain('[path]')
    expect(persistedWake?.routineOutcome?.error).toContain('[REDACTED]')

    // Persisted kernel.json MUST NOT contain raw secret tokens or raw local paths.
    expect(rawKernelJson).not.toContain(fakeApiKey)
    expect(rawKernelJson).not.toContain('eyJhbGci')
    expect(rawKernelJson).not.toContain(fakeJwt)
    expect(rawKernelJson).not.toContain(secretPath)
    expect(rawKernelJson).not.toContain('kernel-secret-dir')
    expect(rawKernelJson).not.toContain('credentials.pem')

    // History and routine.lastError must likewise remain sanitized.
    const { runs: beforeRestartRuns } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(beforeRestartRuns).toHaveLength(1)
    expect(beforeRestartRuns[0]!.status).toBe('failed')
    expect(beforeRestartRuns[0]!.error).toContain('[path]')
    expect(beforeRestartRuns[0]!.error).toContain('[REDACTED]')
    expect(beforeRestartRuns[0]!.error).not.toContain(fakeApiKey)
    expect(beforeRestartRuns[0]!.error).not.toContain('eyJhbGci')
    expect(beforeRestartRuns[0]!.error).not.toContain('kernel-secret-dir')

    const { routines: beforeRestartList } = await rpc.invoke('routine.list', { botId: 'helper' }, ipc) as { routines: RoutineRecord[] }
    expect(beforeRestartList[0]!.runCount).toBe(0)
    expect(beforeRestartList[0]!.lastError).toBe(beforeRestartRuns[0]!.error)

    // Simulate process interruption and restart: fresh kernel resumes the queued wake and drains cleanly.
    await kernel.stop()
    kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir: join(root, 'bots'),
      deviceBotsDir: join(root, 'device'),
      stateDir: kernelDir,
      routines: scheduler,
      piRuntime: runtime,
      rpc,
      channels,
      log: () => {},
    })
    await kernel.start()
    await waitIdle()

    const { runs: afterRestartRuns } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(afterRestartRuns).toHaveLength(1)
    expect(afterRestartRuns[0]!.status).toBe('failed')
    expect(afterRestartRuns[0]!.error).toBe(beforeRestartRuns[0]!.error)
    expect(afterRestartRuns[0]!.summary).toBeUndefined()
    expect(kernel.routineBusy(routine)).toBe(false)
  })

  it('redacts pure-Chinese POSIX paths without spaces across kernel.json, history, lastError, and summary', async () => {
    const { routine } = await rpc.invoke(
      'routine.create',
      { botId: 'helper', prompt: 'Redact pure CJK paths', intervalMinutes: 60 },
      ipc,
    ) as { routine: RoutineRecord }

    const tempBase = basename(root)
    const cjkDigits = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'] as const
    const cjkTag = Array.from(tempBase.slice(-4), ch => cjkDigits[ch.charCodeAt(0) % cjkDigits.length]).join('')
    const pureCjkPath = ['', '私有目录', `子目录${cjkTag}`, '机密配置'].join('/')
    const pureCjkSinglePath = ['', `单段密库${cjkTag}`].join('/')
    const tempCjkPath = join(root, '私有目录', '机密配置')

    // 1. Failure path (including non-whitelist prefix + single-segment pure-CJK path)
    // persisted into kernel.json, routine.history, and routine.lastError.
    runHandler = async () => ({
      error: `读取失败${pureCjkPath}，扫描${pureCjkSinglePath}，访问${tempCjkPath}（状态：成功/失败）`,
      exitCode: 1,
    })
    const ackSpy = vi.spyOn(runtime, 'acknowledge').mockRejectedValueOnce(new Error('ack io error'))

    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await expect.poll(() => ackSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    await expect.poll(async () => {
      const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
      return runs[0]?.status
    }).toBe('failed')
    await scheduler.flush()

    const kernelDir = join(stateRoot, 'bot-agents', wsHash(root))
    const kernelStatePath = join(kernelDir, 'kernel.json')
    const rawKernelJson = await readFile(kernelStatePath, 'utf-8')
    const historyFile = join(stateRoot, 'routines-history', wsHash(root), `${routine.id}.jsonl`)
    const rawHistoryBefore = await readFile(historyFile, 'utf-8')
    for (const rawDisk of [rawKernelJson, rawHistoryBefore]) {
      expect(rawDisk).not.toContain(pureCjkPath)
      expect(rawDisk).not.toContain(pureCjkSinglePath)
      expect(rawDisk).not.toContain(tempCjkPath)
      expect(rawDisk).not.toContain('私有目录')
      expect(rawDisk).not.toContain('单段密库')
      expect(rawDisk).not.toContain(cjkTag)
      expect(rawDisk).toContain('[path]')
    }

    const { runs: failedRuns } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(failedRuns[0]!.error).toBe('读取失败[path]，扫描[path]，访问[path]（状态：成功/失败）')
    const { routines: failedList } = await rpc.invoke('routine.list', { botId: 'helper' }, ipc) as { routines: RoutineRecord[] }
    expect(failedList[0]!.lastError).toBe('读取失败[path]，扫描[path]，访问[path]（状态：成功/失败）')

    // Drain the queued failed wake on restart, then verify summary redaction as well.
    await kernel.stop()
    kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir: join(root, 'bots'),
      deviceBotsDir: join(root, 'device'),
      stateDir: kernelDir,
      routines: scheduler,
      piRuntime: runtime,
      rpc,
      channels,
      log: () => {},
    })
    await kernel.start()
    await waitIdle()

    // 2. Success summary also redacts single-segment and multi-segment pure-Chinese paths
    // after non-whitelist prefixes while preserving slash words and URLs.
    runHandler = async () => ({
      finalText: `检查完成${pureCjkPath}，备份${pureCjkSinglePath}，模式：启用/禁用/暂停，详情https://api.example.com/v1/health`,
    })
    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await waitIdle()

    const { runs: allRuns } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(allRuns[0]!.status).toBe('succeeded')
    expect(allRuns[0]!.summary).toBe('检查完成[path]，备份[path]，模式：启用/禁用/暂停，详情https://api.example.com/v1/health')
    expect(allRuns[0]!.summary).not.toContain('私有目录')
    expect(allRuns[0]!.summary).not.toContain('单段密库')
    expect(allRuns[0]!.summary).not.toContain(cjkTag)
    const rawHistoryAfter = await readFile(historyFile, 'utf-8')
    expect(rawHistoryAfter).not.toContain(pureCjkSinglePath)
    expect(rawHistoryAfter).not.toContain('单段密库')
    expect(rawHistoryAfter).not.toContain(cjkTag)
  })

  it('sanitizes routine notify_user alert title and text before persisting to kernel.json, history, and summary', async () => {
    const { routine } = await rpc.invoke(
      'routine.create',
      { botId: 'helper', prompt: 'Notify with secrets and paths', intervalMinutes: 60 },
      ipc,
    ) as { routine: RoutineRecord }

    const tempBase = basename(root)
    const cjkDigits = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'] as const
    const cjkTag = Array.from(tempBase.slice(-4), ch => cjkDigits[ch.charCodeAt(0) % cjkDigits.length]).join('')
    const pureCjkAlertPath = ['', '私有目录', `密钥${cjkTag}`].join('/')
    const pureCjkSingleAlertPath = ['', `凭据库${cjkTag}`].join('/')
    const tempAlertPath = join(root, 'alert-secret-dir', 'creds.pem')
    const homeAlertPath = join(homedir(), '.wrenyard', 'alert-auth.json')
    const shortSecret = ['alertsec', '987654321'].join('')
    const fakeApiKey = ['sk', 'live', 'alertsecret123456789'].join('-')
    const fakeJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiJhbGVydCJ9', 'sigalert123'].join('.')
    const alertTitle = `巡检${pureCjkSingleAlertPath} token=${shortSecret}`
    const alertBody = `检查${tempAlertPath}与${homeAlertPath}及${pureCjkAlertPath}、同步${pureCjkSingleAlertPath}，api_key=${fakeApiKey} Bearer ${fakeJwt}，状态：成功/失败，参考https://api.example.com/v1/health`

    const kernelDir = join(stateRoot, 'bot-agents', wsHash(root))
    const kernelStatePath = join(kernelDir, 'kernel.json')
    let midTurnKernelJson = ''

    runHandler = async (spec) => {
      const url = spec.env?.WRENYARD_BOT_TOOL_URL
      const token = spec.env?.WRENYARD_BOT_TOOL_TOKEN
      expect(url).toBeTruthy()
      const response = await fetch(url!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: token!,
        },
        body: JSON.stringify({
          id: 'call-notify-secret',
          name: 'notify_user',
          arguments: JSON.stringify({
            title: alertTitle,
            text: alertBody,
            severity: 'warning',
          }),
        }),
      })
      expect(response.ok).toBe(true)
      const toolResult = await response.json() as { queued?: boolean }
      expect(toolResult).toEqual({ queued: true })

      // Inspect kernel.json immediately after notify_user persists wake.alert (before turn finishes).
      midTurnKernelJson = await readFile(kernelStatePath, 'utf-8')
      return { finalText: 'Alert queued.' }
    }

    const ackSpy = vi.spyOn(runtime, 'acknowledge').mockRejectedValueOnce(new Error('ack io error after alert'))

    await rpc.invoke('routine.run', { id: routine.id }, ipc)
    await expect.poll(() => ackSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
    await expect.poll(async () => {
      const { runs } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
      return runs[0]?.status
    }).toBe('succeeded')
    await scheduler.flush()

    const forbiddenFragments = [
      shortSecret,
      fakeApiKey,
      fakeJwt,
      'eyJhbGci',
      tempAlertPath,
      'alert-secret-dir',
      'creds.pem',
      homeAlertPath,
      'alert-auth.json',
      pureCjkAlertPath,
      pureCjkSingleAlertPath,
      '私有目录',
      '凭据库',
      cjkTag,
    ]

    // 1. Mid-turn persisted kernel.json (right after notify_user) must already be sanitized.
    expect(midTurnKernelJson).toBeTruthy()
    const midTurnParsed = JSON.parse(midTurnKernelJson) as {
      bots: Record<string, { queue: Array<{ alert?: { title: string; text: string } }> }>
    }
    expect(midTurnParsed.bots.helper?.queue[0]?.alert).toMatchObject({
      title: '巡检[path] token=[REDACTED]',
    })
    expect(midTurnParsed.bots.helper?.queue[0]?.alert?.text).toContain('[path]')
    expect(midTurnParsed.bots.helper?.queue[0]?.alert?.text).toContain('[REDACTED]')
    expect(midTurnParsed.bots.helper?.queue[0]?.alert?.text).toContain('成功/失败')
    expect(midTurnParsed.bots.helper?.queue[0]?.alert?.text).toContain('https://api.example.com/v1/health')
    for (const secret of forbiddenFragments) {
      expect(midTurnKernelJson).not.toContain(secret)
    }

    // 2. Post-ack-failure persisted kernel.json (containing wake.alert, state.alerts, routineOutcome) must also be sanitized.
    const postAckKernelJson = await readFile(kernelStatePath, 'utf-8')
    for (const secret of forbiddenFragments) {
      expect(postAckKernelJson).not.toContain(secret)
    }
    expect(postAckKernelJson).toContain('[path]')
    expect(postAckKernelJson).toContain('[REDACTED]')

    // 3. Routine history and summary must be sanitized.
    const { runs: beforeRestartRuns } = await rpc.invoke('routine.history', { id: routine.id }, ipc) as RoutineHistoryResult
    expect(beforeRestartRuns).toHaveLength(1)
    expect(beforeRestartRuns[0]).toMatchObject({
      status: 'succeeded',
      summary: '已发送提醒：巡检[path] token=[REDACTED]',
    })
    const historyFile = join(stateRoot, 'routines-history', wsHash(root), `${routine.id}.jsonl`)
    const rawHistoryJsonl = await readFile(historyFile, 'utf-8')
    for (const secret of forbiddenFragments) {
      expect(rawHistoryJsonl).not.toContain(secret)
      expect(beforeRestartRuns[0]!.summary).not.toContain(secret)
    }

    // 4. Restarting kernel after acknowledge failure preserves clean alerts, history, and summary.
    await kernel.stop()
    kernel = createBotAgentKernel({
      workspaceRoot: root,
      workspaceBotsDir: join(root, 'bots'),
      deviceBotsDir: join(root, 'device'),
      stateDir: kernelDir,
      routines: scheduler,
      piRuntime: runtime,
      rpc,
      channels,
      log: () => {},
    })
    await kernel.start()
    await waitIdle()

    const persistedAlert = kernel.alerts()[0]
    expect(persistedAlert).toBeDefined()
    expect(persistedAlert!.title).toBe('巡检[path] token=[REDACTED]')
    expect(persistedAlert!.detail).toContain('[path]')
    expect(persistedAlert!.detail).toContain('[REDACTED]')
    expect(persistedAlert!.detail).toContain('https://api.example.com/v1/health')
    for (const secret of forbiddenFragments) {
      expect(persistedAlert!.title).not.toContain(secret)
      expect(persistedAlert!.detail).not.toContain(secret)
    }

    const finalKernelJson = await readFile(kernelStatePath, 'utf-8')
    for (const secret of forbiddenFragments) {
      expect(finalKernelJson).not.toContain(secret)
    }
    expect(kernel.routineBusy(routine)).toBe(false)
  })
})
