// L3 half of project-wyproj.spec.ts: these tests start real child processes (git). The in-process cases stay in
// project-wyproj.spec.ts. docs/development.md describes the test tiers.
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateProjectCache } from '../lib/core/project/loader.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string
let workspace: string
let rpc: RpcRouter
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'project-wyproj-')))
  workspace = join(root, 'workspace')
  mkdirSync(workspace)
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  rpc = new RpcRouter()
  registerProjectHandlers(rpc, { workspaceRoot: workspace })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  invalidateProjectCache()
  rmSync(root, { recursive: true, force: true })
})

describe('Project registration files', () => {

  // Workspace 2.0 spec, section D (registration): the command writes a .wyproj and nothing else.
  it('registers a nested project as a .wyproj file without writing a legacy .fmproj', async () => {
    const checkout = join(root, 'demo-sub')
    mkdirSync(checkout)
    expect(await call('project.register', { project: 'demo/sub', description: 'Demo sub-project', checkout_path: checkout }))
      .toEqual({ project: 'demo/sub', file: 'projects/demo/sub/sub.wyproj', path: checkout, registered: true })
    expect(readdirSync(join(workspace, 'projects', 'demo', 'sub'))).toEqual(['sub.wyproj'])
    expect(await call('project.describe', { project: 'demo/sub' })).toMatchObject({ name: 'demo/sub', path: checkout, noWorktree: true })
  })
})
