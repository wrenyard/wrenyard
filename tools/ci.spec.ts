import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildPackageGraph,
  classifyRootChanges,
  detectBase,
  ownerOf,
  parseStatus,
  parseWorkspaceGlobs,
  planStages,
  resolveAffectedPackages,
  runCi,
} from './ci.mjs'

// shared <- protocol <- daemon <- cli, with web on protocol and relay as a daemon devDependency.
const graph = buildPackageGraph([
  { dir: 'packages/shared', manifest: { name: '@t/shared' } },
  { dir: 'packages/protocol', manifest: { name: '@t/protocol', dependencies: { '@t/shared': 'workspace:*', ws: '8' } } },
  { dir: 'packages/session/session', manifest: { name: '@t/session' } },
  { dir: 'packages/session/session-jsonl', manifest: { name: '@t/session-jsonl', peerDependencies: { '@t/session': 'workspace:*' } } },
  { dir: 'apps/relay', manifest: { name: '@t/relay' } },
  { dir: 'apps/daemon', manifest: { name: '@t/daemon', dependencies: { '@t/protocol': 'workspace:*' }, devDependencies: { '@t/relay': 'workspace:*' } } },
  { dir: 'apps/cli', manifest: { name: '@t/cli', dependencies: { '@t/daemon': 'workspace:*' } } },
  { dir: 'apps/web', manifest: { name: '@t/web', dependencies: { '@t/protocol': 'workspace:*' } } },
])
const everyPackage = [...graph.keys()].sort()

describe('buildPackageGraph', () => {
  it('links dependencies, devDependencies and peerDependencies, and ignores external packages', () => {
    expect([...graph.get('packages/protocol')!.dependents].sort()).toEqual(['apps/daemon', 'apps/web'])
    expect([...graph.get('apps/relay')!.dependents]).toEqual(['apps/daemon'])
    expect([...graph.get('packages/session/session')!.dependents]).toEqual(['packages/session/session-jsonl'])
    expect(graph.size).toBe(8)
  })
})

describe('ownerOf', () => {
  it('matches whole path segments', () => {
    expect(ownerOf(graph, 'packages/session/session-jsonl/src/index.ts')).toBe('packages/session/session-jsonl')
    expect(ownerOf(graph, 'packages/session/session/src/index.ts')).toBe('packages/session/session')
    expect(ownerOf(graph, 'apps/unknown/src/index.ts')).toBe('root')
    expect(ownerOf(graph, 'README.md')).toBe('root')
  })
})

describe('resolveAffectedPackages', () => {
  it('tests only apps/web when only apps/web changed', () => {
    expect(resolveAffectedPackages(graph, ['apps/web/src/main.tsx', 'apps/web/package.json', 'apps/web/tsconfig.web.json']))
      .toMatchObject({ mode: 'affected', packages: ['apps/web'] })
  })

  it('adds direct and transitive dependents of a shared package', () => {
    expect(resolveAffectedPackages(graph, ['packages/shared/src/index.ts']))
      .toMatchObject({ mode: 'affected', packages: ['apps/cli', 'apps/daemon', 'apps/web', 'packages/protocol', 'packages/shared'] })
  })

  it('terminates on a dependency cycle', () => {
    const cycle = buildPackageGraph([
      { dir: 'packages/a', manifest: { name: 'a', dependencies: { b: '*' } } },
      { dir: 'packages/b', manifest: { name: 'b', devDependencies: { a: '*' } } },
    ])
    expect(resolveAffectedPackages(cycle, ['packages/a/x.ts']).packages).toEqual(['packages/a', 'packages/b'])
  })

  it.each(['package.json', 'pnpm-lock.yaml', 'vitest.config.ts', 'tsconfig.json', 'tools/ci.mjs', '.github/workflows/ci.yml'])(
    'tests everything when %s changed',
    (file) => {
      expect(resolveAffectedPackages(graph, ['apps/web/src/main.tsx', file])).toMatchObject({ mode: 'all', packages: everyPackage })
    },
  )

  it('tests everything for a file in a directory that is not a known package', () => {
    expect(resolveAffectedPackages(graph, ['packages/removed/src/index.ts']).mode).toBe('all')
  })

  it('skips package tests for a docs-only change', () => {
    expect(resolveAffectedPackages(graph, ['README.md', 'docs/guides/bots.md'])).toMatchObject({ mode: 'docs', packages: [] })
  })

  it('ignores root docs when a package also changed', () => {
    expect(resolveAffectedPackages(graph, ['README.md', 'apps/cli/src/index.mts'])).toMatchObject({ mode: 'affected', packages: ['apps/cli'] })
  })

  it('tests everything for an empty diff and for --all', () => {
    expect(resolveAffectedPackages(graph, [])).toMatchObject({ mode: 'all', packages: everyPackage })
    expect(resolveAffectedPackages(graph, ['README.md'], { all: true })).toMatchObject({ mode: 'all', packages: everyPackage })
  })
})

describe('classifyRootChanges', () => {
  it('separates docs, global config and unknown root files', () => {
    expect(classifyRootChanges([]).kind).toBe('none')
    expect(classifyRootChanges(['CHANGELOG.md', 'docs/images/agents.png']).kind).toBe('docs')
    expect(classifyRootChanges(['README.md', 'pnpm-workspace.yaml'])).toEqual({ kind: 'all', reason: 'global config changed: pnpm-workspace.yaml' })
    expect(classifyRootChanges(['contracts/versions.json']).kind).toBe('all')
    expect(classifyRootChanges(['tests/spec/README.md']).kind).toBe('all')
  })
})

describe('planStages', () => {
  const commands = (plan: Parameters<typeof planStages>[0], options?: Parameters<typeof planStages>[1]) =>
    planStages(plan, options).map((stage) => stage.args.join(' '))

  it('runs only the spec tests of the affected packages by default', () => {
    expect(commands({ mode: 'affected', packages: ['apps/web', 'packages/session/session'] })).toEqual([
      'lint',
      'check',
      'test apps/web/ packages/session/session/',
    ])
  })

  it('adds the e2e tests of the same packages with --e2e', () => {
    expect(commands({ mode: 'affected', packages: ['apps/web', 'packages/session/session'] }, { e2e: true })).toEqual([
      'lint',
      'check',
      'test apps/web/ packages/session/session/',
      'test:e2e apps/web/ packages/session/session/',
    ])
  })

  it('runs unfiltered tests in mode all, and no tests in mode docs', () => {
    expect(commands({ mode: 'all', packages: everyPackage })).toEqual(['lint', 'check', 'test'])
    expect(commands({ mode: 'all', packages: everyPackage }, { e2e: true })).toEqual(['lint', 'check', 'test', 'test:e2e'])
    expect(commands({ mode: 'docs', packages: [] })).toEqual(['lint', 'check'])
    expect(commands({ mode: 'docs', packages: [] }, { e2e: true })).toEqual(['lint', 'check'])
  })
})

describe('CI with a synchronized lockfile', () => {
  const stages = planStages({ mode: 'all', packages: [] })
  const pinned = { status: 0, stdout: 'v24.0.1\n' }
  const broken = { status: null, error: new Error('ENOENT') }
  const wrong = { status: 0, stdout: 'v24.0.2\n' }
  let root: string
  let node: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ci-spec-'))
    node = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'node.exe' : 'node')
    mkdirSync(join(root, 'node_modules', '.pnpm'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { node: '24.0.1' } }))
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9')
    writeFileSync(join(root, 'node_modules', '.pnpm', 'lock.yaml'), 'lockfileVersion: 9')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  it('checks the local executable and reuses the exact version without rebuilding', () => {
    const run = vi.fn().mockReturnValueOnce(pinned).mockReturnValue({ status: 0 })
    expect(runCi(root, [], stages, run)).toBe(0)
    expect(run.mock.calls.map(([command, args]) => [command, args])).toEqual([
      [node, ['--version']], ['pnpm', ['lint']], ['pnpm', ['check']], ['pnpm', ['test']],
    ])
  })

  it.each([
    ['a broken link', broken],
    ['an inaccessible executable', { status: null, error: new Error('EACCES') }],
    ['a different patch version', wrong],
  ])('rebuilds only Node offline for %s and verifies it before lint', (_, initial) => {
    const run = vi.fn().mockReturnValueOnce(initial).mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce(pinned).mockReturnValue({ status: 0 })
    expect(runCi(root, [], stages, run)).toBe(0)
    expect(run).toHaveBeenNthCalledWith(2, 'pnpm', ['rebuild', 'node'], expect.objectContaining({
      cwd: root, env: expect.objectContaining({ npm_config_offline: 'true' }),
    }))
    expect(run.mock.calls.map(([command, args]) => [command, args])).toEqual([
      [node, ['--version']], ['pnpm', ['rebuild', 'node']], [node, ['--version']],
      ['pnpm', ['lint']], ['pnpm', ['check']], ['pnpm', ['test']],
    ])
  })

  it('stops before any stage when the offline rebuild fails', () => {
    const run = vi.fn().mockReturnValueOnce(broken).mockReturnValueOnce({ status: 1 })
    expect(runCi(root, [], stages, run)).toBe(1)
    expect(run).toHaveBeenCalledTimes(2)
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/exit 1.*v24\.0\.1.*ENOENT/))
  })

  it('reports both versions and stops if the rebuilt executable still differs', () => {
    const run = vi.fn().mockReturnValueOnce(broken).mockReturnValueOnce({ status: 0 }).mockReturnValueOnce(wrong)
    expect(runCi(root, [], stages, run)).toBe(1)
    expect(run).toHaveBeenCalledTimes(3)
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/v24\.0\.1.*v24\.0\.2/))
  })
})

describe('detectBase', () => {
  const fakeGit = (mergeBases: Record<string, string>) => (args: string[]) =>
    args[0] === 'rev-parse' ? 'head' : mergeBases[args[1]] ?? null

  it('prefers --base, then rsi, then origin/rsi', () => {
    const git = fakeGit({ main: 'm', rsi: 'r', 'origin/rsi': 'o' })
    expect(detectBase(git, 'main')).toEqual({ ref: 'main', base: 'm' })
    expect(detectBase(git)).toEqual({ ref: 'rsi', base: 'r' })
    expect(detectBase(fakeGit({ rsi: 'head', 'origin/rsi': 'o' }))).toEqual({ ref: 'origin/rsi', base: 'o' })
  })

  it('uses only the working tree when no ref is behind HEAD', () => {
    expect(detectBase(fakeGit({ rsi: 'head', 'origin/rsi': 'head' }))).toEqual({ ref: null, base: null })
    expect(detectBase(fakeGit({}))).toEqual({ ref: null, base: null })
  })

  it('rejects an unknown --base instead of testing too little', () => {
    expect(() => detectBase(fakeGit({}), 'typo')).toThrow('--base typo')
  })
})

describe('parsers', () => {
  it('reads tracked, staged and untracked paths from git status', () => {
    expect(parseStatus(' M apps/web/a b.ts\0A  tools/x.mjs\0?? new.ts\0')).toEqual(['apps/web/a b.ts', 'tools/x.mjs', 'new.ts'])
    expect(parseStatus('')).toEqual([])
  })

  it('reads only the packages block of pnpm-workspace.yaml', () => {
    const yaml = 'packages:\n  - "apps/*"\n  - packages/ai/*\n\n# note\noverrides:\n  a: 1\nexclude:\n  - "**/dist"\n'
    expect(parseWorkspaceGlobs(yaml)).toEqual(['apps/*', 'packages/ai/*'])
    expect(parseWorkspaceGlobs(yaml.replaceAll('\n', '\r\n'))).toEqual(['apps/*', 'packages/ai/*'])
  })
})
