import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ancestorPids,
  cleanupWorktreeProcesses,
  isSafeWorktreePath,
  matchesWorktree,
  parseWindowsProcesses,
  type WorktreeProcess,
} from '../lib/core/resources/worktree-processes.mts'

describe('worktree process cleanup', () => {
  it('matches the exact worktree path and nested paths without matching a sibling', () => {
    expect(matchesWorktree({ pid: 10, cwd: '/trees/job-1' }, '/trees/job-1')).toBe(true)
    expect(matchesWorktree({ pid: 11, cwd: '/trees/job-1/output' }, '/trees/job-1')).toBe(true)
    expect(matchesWorktree({ pid: 111, cwd: '/trees/job-10' }, '/trees/job-1')).toBe(false)
    expect(matchesWorktree({ pid: 12, command: 'godot --path /trees/job-1 --windowed' }, '/trees/job-1')).toBe(true)
    expect(matchesWorktree({ pid: 13, command: 'godot --path /trees/job-10 --windowed' }, '/trees/job-1')).toBe(false)
    expect(matchesWorktree({ pid: 14, cwd: '/workspace/other', command: 'tail -f /trees/job-1/log' }, '/trees/job-1')).toBe(false)
  })

  it('sends SIGTERM and escalates only when a matched process stays alive', async () => {
    const processes: readonly WorktreeProcess[] = [
      { pid: 101, cwd: '/trees/job-1' },
      { pid: 102, cwd: '/trees/job-10' },
      { pid: 103, command: 'engine --project /trees/job-1' },
    ]
    const signals: [number, string][] = []
    const alive = new Map([[101, true], [103, true]])
    let clock = 0
    const log = vi.fn()
    const metrics = await cleanupWorktreeProcesses('/trees/job-1', {
      list: async () => processes,
      signal: (pid, signal) => {
        signals.push([pid, signal])
        if (signal === 'SIGTERM' && pid === 101) alive.set(pid, false)
        if (signal === 'SIGKILL') alive.set(pid, false)
        return true
      },
      alive: pid => alive.get(pid) === true,
      wait: async ms => { clock += ms },
      now: () => clock,
      log,
    })

    expect(signals).toEqual([[101, 'SIGTERM'], [103, 'SIGTERM'], [103, 'SIGKILL']])
    expect(metrics).toMatchObject({ scanned: 3, matched: 2, termSent: 2, killSent: 1, exited: 2, failures: 0 })
    expect(log).toHaveBeenCalledWith('info', 'worktree process cleanup', metrics)
  })

  it('excludes the daemon and every known ancestor PID', () => {
    const processes: WorktreeProcess[] = [
      { pid: 500, ppid: 400 }, { pid: 400, ppid: 300 }, { pid: 300, ppid: 1 }, { pid: 600, ppid: 1 },
    ]
    expect(ancestorPids(processes, 500)).toEqual(new Set([500, 400, 300, 1]))
  })

  it('matches both a symlink alias and its canonical worktree path', () => {
    const root = mkdtempSync(join(tmpdir(), 'worktree-processes-'))
    try {
      const target = join(root, 'tree')
      const alias = join(root, 'alias')
      mkdirSync(target)
      symlinkSync(target, alias)
      const canonical = realpathSync(target)
      expect(matchesWorktree({ pid: 101, cwd: canonical }, [alias, canonical])).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('skips empty and root paths without scanning or signalling', async () => {
    const list = vi.fn(async () => [{ pid: 101, cwd: '/trees/job-1' }])
    expect(isSafeWorktreePath('')).toBe(false)
    expect(isSafeWorktreePath('/')).toBe(false)
    expect(isSafeWorktreePath('/tmp')).toBe(false)
    expect(isSafeWorktreePath(tmpdir())).toBe(false)
    await expect(cleanupWorktreeProcesses('', { list })).resolves.toMatchObject({ scanned: 0, matched: 0 })
    await expect(cleanupWorktreeProcesses('/', { list })).resolves.toMatchObject({ scanned: 0, matched: 0 })
    expect(list).not.toHaveBeenCalled()
  })

  it('parses empty Windows process output as an empty list', () => {
    expect(parseWindowsProcesses('   \n')).toEqual([])
    expect(parseWindowsProcesses(JSON.stringify({ ProcessId: 12, ParentProcessId: 4, CommandLine: 'engine.exe' }))).toEqual([
      { pid: 12, ppid: 4, command: 'engine.exe' },
    ])
  })
})
