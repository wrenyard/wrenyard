import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, type WatchListener, type WatchOptions } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stringify } from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { discoverProjects, discoverProjectsAsync, invalidateProjectCache, isProjectDefinitionFile } from '../lib/core/project/loader.mts'
import { runGit } from '../lib/core/vcs/git.mts'
import { ProjectManager } from '../lib/core/project/manager.mts'
import { watchProjectDefinitions } from '../lib/daemon/services/watch-project-definitions.mts'
import type { MethodParams, MethodResult, WrenyardMethod } from '../lib/protocol/registry.mts'
import { registerProjectHandlers } from '../lib/server/handlers/project.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

vi.mock('../lib/core/vcs/git.mts', () => ({ runGit: vi.fn(), runGitSync: vi.fn() }))

const listeners = new Map<string, WatchListener<string>>()
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
  watch(path: string, _options: WatchOptions, listener: WatchListener<string>) {
    listeners.set(path, listener)
    return Object.assign(new EventEmitter(), { close: () => listeners.delete(path) })
  },
}))

let root: string
let workspace: string
let rpc: RpcRouter
const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
const manager = () => new ProjectManager({ workspaceRoot: workspace, stateRoot: join(root, 'state') })

function write(relativePath: string, content: string): void {
  const path = join(workspace, relativePath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/** A project definition in the YAML format shared by both extensions. */
function definition(name: string, fields: Record<string, unknown> = {}): string {
  return stringify({ name, description: `${name} fixture`, ...fields })
}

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

describe('Git project onboarding', () => {
  const failure = { code: 1, stdout: '', stderr: '' }
  const output = (value: string) => ({ code: 0, stdout: `${value}\n`, stderr: '' })
  let checkout: string
  beforeEach(() => {
    checkout = join(root, 'example repo')
    mkdirSync(checkout)
    vi.mocked(runGit).mockReset().mockImplementation(async (cwd, args) => {
      switch (args.join(' ')) {
        case 'rev-parse --show-toplevel': return output(cwd)
        case 'for-each-ref --format=%(refname:strip=2) refs/heads': return output('trunk')
        case 'symbolic-ref --short refs/remotes/origin/HEAD': return failure
        case 'branch --show-current': return output('trunk')
        default: return failure
      }
    })
  })

  it('previews a local-only checkout without writes and immediately publishes the confirmed settings', async () => {
    writeFileSync(join(checkout, 'package.json'), JSON.stringify({ packageManager: 'pnpm@10', scripts: { ci: 'test' } }))
    const draft = await call('project.probe', { checkout_path: checkout })
    expect(draft).toEqual({ checkout_path: checkout, project: 'example-repo', default_branch: 'trunk', ci: ['pnpm run ci'] })
    expect(readdirSync(workspace)).toEqual([])
    expect(await call('project.catalog', {})).toEqual([])
    const confirmed = { ...draft, project: 'example', ci: ['pnpm test'] }
    expect(await call('project.add', confirmed)).toMatchObject({ file: 'projects/example/example.wyproj', registered: true })
    expect(await call('project.catalog', {})).toEqual([{ name: 'example' }])
    expect(discoverProjects(workspace).get('example')?.config).toMatchObject({
      hosts: { [hostname()]: checkout }, git: { default_branch: 'trunk' }, automation: { ci: [{ command: 'pnpm test' }] },
    })
    await expect(call('project.add', confirmed)).rejects.toMatchObject({ data: { code: 'project_exists' } })
  })

  it.each([['go.mod', 'go test ./...'], ['Cargo.toml', 'cargo test'], ['pyproject.toml', 'python -m pytest']])(
    'suggests CI from %s and prefers the remote default', async (file, ci) => {
      writeFileSync(join(checkout, file), '')
      vi.mocked(runGit).mockResolvedValueOnce(output(checkout)).mockResolvedValueOnce(output('main\nrelease')).mockResolvedValueOnce(output('origin/release'))
      expect(await call('project.probe', { checkout_path: checkout })).toMatchObject({ default_branch: 'release', ci: [ci] })
    })

  it('refuses traversal, non-repositories and nested directories on both calls, including a changed checkout', async () => {
    const draft = await call('project.probe', { checkout_path: checkout })
    for (const checkout_path of ['../repo', `${checkout}/../repo`, `${checkout}\\..\\repo`]) {
      await expect(call('project.probe', { checkout_path })).rejects.toMatchObject({ data: { code: 'invalid_checkout' } })
      await expect(call('project.add', { ...draft, checkout_path })).rejects.toMatchObject({ data: { code: 'invalid_checkout' } })
    }
    for (const result of [failure, output(root)]) {
      vi.mocked(runGit).mockResolvedValue(result)
      await expect(call('project.probe', { checkout_path: checkout })).rejects.toMatchObject({ data: { code: 'not_git_root' } })
      await expect(call('project.add', draft)).rejects.toMatchObject({ data: { code: 'not_git_root' } })
    }
    expect(readdirSync(workspace)).toEqual([])
  })

  it('refuses unsafe names, branch overrides and redirected registration paths', async () => {
    const draft = await call('project.probe', { checkout_path: checkout })
    await expect(call('project.add', { ...draft, project: '../escape' })).rejects.toMatchObject({ data: { code: 'invalid_project_id' } })
    await expect(call('project.add', { ...draft, default_branch: '-bad' })).rejects.toMatchObject({ data: { code: 'invalid_branch' } })
    symlinkSync(checkout, join(workspace, 'projects'), 'junction')
    await expect(call('project.add', draft)).rejects.toMatchObject({ data: { code: 'invalid_project_id' } })
    expect(readdirSync(checkout)).toEqual([])
  })
})

describe('Project registration files', () => {
  // Workspace 2.0 spec, section D (dual-extension loading): .wyproj and legacy .fmproj share one format and hierarchy.
  it('loads a .wyproj and a legacy .fmproj together and keeps the implicit parent hierarchy', () => {
    const checkout = join(root, 'checkout')
    write('projects/gol/gol.wyproj', definition('gol', { hosts: { [hostname()]: checkout }, git: { remote: 'https://example.com/gol.git', default_branch: 'main' } }))
    write('projects/gol/arts/arts.fmproj', definition('arts', { hosts: { [hostname()]: checkout }, git: { remote: 'https://example.com/gol-arts.git', default_branch: 'develop' } }))
    const projects = discoverProjects(workspace)
    expect([...projects.keys()].sort()).toEqual(['gol', 'gol/arts'])
    expect(projects.get('gol/arts')?.parent).toBe(projects.get('gol'))
    expect(manager().listProjects()).toMatchObject([
      { name: 'gol', gitRemote: 'https://example.com/gol.git', defaultBranch: 'main' },
      { name: 'gol/arts', gitRemote: 'https://example.com/gol-arts.git', defaultBranch: 'develop' },
    ])
  })

  // Workspace 2.0 spec, section D (priority): a .wyproj replaces a same-named legacy .fmproj with one hint.
  it.each([
    ['synchronous', discoverProjects], ['asynchronous', discoverProjectsAsync],
  ] as const)('loads only the .wyproj and prints one hint during %s discovery when both extensions define the same project', async (_scan, discover) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fields = { hosts: { [hostname()]: join(root, 'checkout') }, git: { remote: 'https://example.com/app.git' } }
    write('projects/app/app.wyproj', definition('app', { ...fields, git: { ...fields.git, default_branch: 'main' } }))
    write('projects/app/app.fmproj', definition('app', { ...fields, git: { ...fields.git, default_branch: 'legacy' } }))
    await discover(workspace)
    expect(manager().listProjects()).toMatchObject([{ name: 'app', defaultBranch: 'main' }])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/projects\/app\/app\.fmproj is ignored: projects\/app\/app\.wyproj/u))
    expect(error).not.toHaveBeenCalled()
  })

  // Workspace 2.0 spec, section D (priority): the replaced legacy file does not break the hierarchy below it.
  it('attaches child projects to the .wyproj when a directory holds both extensions', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    write('projects/gol/gol.wyproj', definition('gol'))
    write('projects/gol/gol.fmproj', definition('gol'))
    write('projects/gol/arts/arts.wyproj', definition('arts'))
    const projects = discoverProjects(workspace)
    expect([...projects.keys()].sort()).toEqual(['gol', 'gol/arts'])
    expect(projects.get('gol/arts')?.parent).toBe(projects.get('gol'))
  })

  it('shares an async scan and preserves a newer synchronous workspace cache', async () => {
    write('projects/app/app.wyproj', definition('app'))
    const pending = discoverProjectsAsync(workspace)
    expect(discoverProjectsAsync(workspace)).toBe(pending)

    // The asynchronous scan is waiting on disk when another workspace publishes its catalog.
    const otherWorkspace = join(root, 'other-workspace')
    const newer = discoverProjects(otherWorkspace)
    expect([...(await pending).keys()]).toEqual(['app'])
    expect(discoverProjects(otherWorkspace)).toBe(newer)
  })

  // Windows compatibility audit: validate every new segment, including parent directories.
  it.each(['CON', 'PrN.txt/sub', 'group/AuX.md', 'nul', 'com1', 'LPT9.a.b', 'group./sub', 'group/sub '])(
    'rejects non-portable project id %j before creating directories', async project => {
      await expect(call('project.register', { project, description: 'Example' }))
        .rejects.toMatchObject({ data: { code: 'invalid_project_id' } })
      expect(readdirSync(workspace)).toEqual([])
    })

  it('suggests the on-disk casing of an existing parent before registering a child', async () => {
    const parent = join(workspace, 'projects', 'Game')
    mkdirSync(parent, { recursive: true })
    const alias = join(workspace, 'projects', 'game')
    // On case-sensitive volumes, provide the same alias via a directory link.
    if (!existsSync(alias)) symlinkSync(parent, alias, 'junction')
    await expect(call('project.register', { project: 'game/render', description: 'Renderer' }))
      .rejects.toThrow('Game/render')
    expect(readdirSync(parent)).toEqual([])
    await call('project.register', { project: 'Game/render', description: 'Renderer' })
    expect(discoverProjects(workspace).has('Game/render')).toBe(true)
  })

  // Workspace 2.0 spec, section D (registration): an existing file under either extension refuses the same id,
  // whether or not that file is a loadable project, and nothing is written.
  it.each([
    ['wyproj', 'loadable'], ['wyproj', 'broken'], ['fmproj', 'loadable'], ['fmproj', 'broken'],
  ] as const)('refuses to register over an existing .%s file (%s) and writes nothing', async (extension, state) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    write(`projects/old/old.${extension}`, state === 'loadable' ? definition('old') : 'not a project')
    await expect(call('project.register', { project: 'old', description: 'Replacement' }))
      .rejects.toMatchObject({ data: { code: 'project_exists' } })
    expect(readdirSync(join(workspace, 'projects', 'old'))).toEqual([`old.${extension}`])
  })

  // Workspace 2.0 spec, section D (watch): the definition predicate is pure and covers both extensions only.
  it('recognizes both definition extensions and no other file as project definitions', () => {
    expect(isProjectDefinitionFile('a.wyproj')).toBe(true)
    expect(isProjectDefinitionFile('a.fmproj')).toBe(true)
    expect(isProjectDefinitionFile('a.md')).toBe(false)
  })

  describe('project definition watcher', () => {
    const refresh = vi.fn(async () => invalidateProjectCache())
    const onError = vi.fn()
    let projects: string
    let stop: () => Promise<void>

    beforeEach(() => {
      vi.useFakeTimers()
      refresh.mockClear()
      onError.mockClear()
      projects = join(workspace, 'projects')
      mkdirSync(projects)
      stop = watchProjectDefinitions(workspace, refresh, onError)
    })

    afterEach(async () => {
      await stop()
      vi.useRealTimers()
      expect(onError).not.toHaveBeenCalled()
    })

    it.each(['wyproj', 'fmproj'])('refreshes the cache on .%s creation and debounces edits', async extension => {
      const notify = listeners.get(projects)!
      const file = join('app', `app.${extension}`)
      const initial = discoverProjects(workspace)
      write(join('projects', file), definition('app'))
      notify('rename', file)
      expect(discoverProjects(workspace)).toBe(initial)
      await vi.advanceTimersByTimeAsync(100)
      expect(discoverProjects(workspace).get('app')?.config.description).toBe('app fixture')

      write(join('projects', file), definition('app', { description: 'Edited fixture' }))
      notify('change', file)
      await vi.advanceTimersByTimeAsync(99)
      notify('change', file)
      await vi.advanceTimersByTimeAsync(99)
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(discoverProjects(workspace).get('app')?.config.description).toBe('app fixture')
      await vi.advanceTimersByTimeAsync(1)
      expect(refresh).toHaveBeenCalledTimes(2)
      expect(discoverProjects(workspace).get('app')?.config.description).toBe('Edited fixture')
    })

    it('reattaches after projects is replaced and refreshes on a directory rename', async () => {
      const original = listeners.get(projects)
      expect(discoverProjects(workspace).size).toBe(0)
      renameSync(projects, join(workspace, 'old'))
      write('projects/a/a.wyproj', definition('a'))
      listeners.get(workspace)!('rename', 'projects')
      await vi.advanceTimersByTimeAsync(100)
      expect(discoverProjects(workspace).has('a')).toBe(true)
      expect(listeners.get(projects)).not.toBe(original)

      write('incoming/b.fmproj', definition('b'))
      renameSync(join(workspace, 'incoming'), join(projects, 'b'))
      listeners.get(projects)!('rename', 'b')
      await vi.advanceTimersByTimeAsync(100)
      expect(discoverProjects(workspace).has('b')).toBe(true)
    })

    it('ignores unrelated workspace entries and non-definition edits', async () => {
      const initial = discoverProjects(workspace)
      listeners.get(workspace)!('rename', 'docs')
      listeners.get(projects)!('change', 'README.md')
      await vi.advanceTimersByTimeAsync(100)
      expect(refresh).not.toHaveBeenCalled()
      expect(discoverProjects(workspace)).toBe(initial)
    })
  })

  // Workspace 2.0 spec, section D (CI): automation.ci in a .wyproj parses as it does in a legacy .fmproj.
  it('returns the automation.ci commands of a .wyproj from project.describe', async () => {
    const ci = [{ name: 'gate', command: 'pnpm lint && pnpm check && pnpm test' }, { command: 'pnpm build' }]
    write('projects/wrenyard/wrenyard.wyproj', definition('wrenyard', { hosts: { [hostname()]: root }, automation: { ci } }))
    expect(await call('project.describe', { project: 'wrenyard' })).toMatchObject({ name: 'wrenyard', automation: { ci } })
  })

  // Both file extensions silently ignore legacy timeout_ms in automation.ci.
  it.each(['wyproj', 'fmproj'])('ignores a legacy automation.ci timeout_ms in a .%s without skipping the project', async extension => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ci = [{ command: 'pnpm test', timeout_ms: 0 }, { command: 'pnpm lint', name: 'Lint', timeout_ms: 1_800_000 }]
    write(`projects/wrenyard/wrenyard.${extension}`, definition('wrenyard', { hosts: { [hostname()]: root }, automation: { ci } }))
    expect(error).not.toHaveBeenCalled()
    expect(discoverProjects(workspace).get('wrenyard')?.config.automation).toEqual({ ci: [{ command: 'pnpm test' }, { command: 'pnpm lint', name: 'Lint' }] })
    expect(await call('project.describe', { project: 'wrenyard' })).toEqual(expect.objectContaining({ automation: { ci: [{ command: 'pnpm test' }, { command: 'pnpm lint', name: 'Lint' }] } }))
  })

  // Workspace 2.0 spec, section D (CI): an invalid command list skips the whole project and names the offending field.
  it('skips a .wyproj whose automation.ci has an invalid command and reports the field path', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    write('projects/wrenyard/wrenyard.wyproj', definition('wrenyard', { hosts: { [hostname()]: root }, automation: { ci: [{ command: ' ' }] } }))
    expect(discoverProjects(workspace).has('wrenyard')).toBe(false)
    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('projects/wrenyard/wrenyard.wyproj: automation.ci[0].command must be'))
    await expect(call('project.describe', { project: 'wrenyard' })).rejects.toThrow(/not registered/u)
  })
})
