// L3 covers real Git processes and filesystem notifications. The in-process cases stay in
// project-wyproj.spec.ts. docs/development.md describes the test tiers.
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stringify } from 'yaml'
import { discoverProjects, invalidateProjectCache } from '../lib/core/project/loader.mts'
import { watchProjectDefinitions } from '../lib/daemon/services/watch-project-definitions.mts'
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

  it('refreshes cached definitions on real .wyproj and .fmproj file notifications', async () => {
    const projects = join(workspace, 'projects')
    mkdirSync(projects)
    let wake: (() => void) | undefined
    const onError = vi.fn()
    const stop = watchProjectDefinitions(workspace, async () => {
      invalidateProjectCache()
      wake?.()
    }, onError)

    async function writeAndWait(name: string, extension: string, description: string) {
      const directory = join(projects, name)
      const file = join(directory, `${name}.${extension}`)
      // A native watcher can still be attaching when the first write occurs.
      for (let attempt = 0; attempt < 5; attempt++) {
        const reported = await new Promise<boolean>(resolve => {
          const timer = setTimeout(() => resolve(false), 2000)
          wake = () => { clearTimeout(timer); resolve(true) }
          mkdirSync(directory, { recursive: true })
          writeFileSync(file, stringify({ name, description }))
        })
        wake = undefined
        if (reported) {
          expect(discoverProjects(workspace).get(name)?.config.description).toBe(description)
          return
        }
      }
      throw new Error(`The watcher did not report the change to ${name}.${extension}`)
    }

    try {
      expect(discoverProjects(workspace).size).toBe(0)
      await writeAndWait('a', 'wyproj', 'a fixture')
      await writeAndWait('b', 'fmproj', 'b fixture')
      await writeAndWait('a', 'wyproj', 'Edited fixture')
      await writeAndWait('b', 'fmproj', 'Edited legacy')
      expect(discoverProjects(workspace).has('c')).toBe(false)
      await writeAndWait('c', 'wyproj', 'c fixture')
      expect(onError).not.toHaveBeenCalled()
    } finally {
      await stop()
    }
  })
})
