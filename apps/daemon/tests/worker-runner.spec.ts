import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const cleanupWorktreeProcesses = vi.hoisted(() => vi.fn())
vi.mock('../lib/core/resources/worktree-processes.mts', () => ({ cleanupWorktreeProcesses }))

import { workerFinished } from '../lib/core/router/worker-runner.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'worker-runner-'))
  cleanupWorktreeProcesses.mockReset()
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('workerFinished cleanup', () => {
  it('cleans a worktree before reporting a worker crash without a runtime', async () => {
    const resultFile = join(root, 'result.json')
    writeFileSync(resultFile, JSON.stringify({ run_id: 'run-1', model: 'fixture/model' }))
    const todo = {
      id: '00000001',
      attempt: 1,
      worktree_path: join(root, 'worktree'),
      worker: { run_id: 'run-1', result_file: resultFile, exit_code: null, started_at: null },
    } as unknown as RuntimeTodoRecord

    await expect(workerFinished(root, todo, 60_000)).rejects.toMatchObject({ code: 'worker_crashed' })
    expect(cleanupWorktreeProcesses).toHaveBeenCalledWith(todo.worktree_path)
  })
})
