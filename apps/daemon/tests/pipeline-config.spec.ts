import Ajv from 'ajv'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stringify } from 'yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  pipelineCheckoutSchema,
  pipelineConfigSchema,
  pipelineLogChunkEventSchema,
  pipelineRunSummarySchema,
  pipelineRunUpdatedEventSchema,
  pipelineSseEventSchema,
  pipelineTriggerSchema,
  type PipelineConfig,
  type PipelineRunSummary,
  type PipelineSummary,
} from '@wrenyard/protocol/pipeline'
import { daemonStatusResultSchema } from '@wrenyard/protocol/daemon'
import {
  discoverProjects,
  discoverProjectsAsync,
  invalidateProjectCache,
} from '../lib/core/project/loader.mts'
import { PipelineService } from '../lib/daemon/services/pipelines/service.mts'
import { WrenyardEventBus } from '../lib/events/event-bus.mts'
import { parseMethodParams, parseMethodResult } from '../lib/protocol/validate.mts'

let root: string
let workspace: string

function writeWyproj(projectPath: string, fields: Record<string, unknown> = {}): void {
  const segments = projectPath.split('/')
  const name = segments[segments.length - 1]!
  const path = join(workspace, 'projects', ...segments, `${name}.wyproj`)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, stringify({ name, description: `${projectPath} fixture`, ...fields }))
}

function basePipeline(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'build-main',
    name: 'Build Main',
    env: 'mac-studio',
    trigger: { kind: 'branch_change', branch: 'rsi', on_rewrite: 'run' },
    command: 'pnpm build',
    ...overrides,
  }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pipeline-config-')))
  workspace = join(root, 'workspace')
  mkdirSync(workspace)
})

afterEach(() => {
  vi.restoreAllMocks()
  invalidateProjectCache()
  rmSync(root, { recursive: true, force: true })
})

describe('ST-1: .wyproj automation.pipelines parsing and validation', () => {
  it.each([
    ['synchronous', discoverProjects],
    ['asynchronous', discoverProjectsAsync],
  ] as const)(
    'parses valid branch_change, schedule (at & cron), and manual pipelines with defaults during %s discovery',
    async (_mode, discover) => {
      writeWyproj('demo', {
        delivery: { checks: [{ command: 'pnpm test' }] },
        automation: {
          pipelines: [
            {
              id: 'deploy-main',
              name: 'Deploy Main',
              env: 'mac-studio',
              trigger: { kind: 'branch_change', branch: 'rsi' },
              review: ['security', 'privacy', 'security'],
              command: 'pnpm run deploy',
            },
            {
              id: 'release-watch',
              name: 'Release Watch',
              env: 'win-builder',
              enabled: false,
              trigger: { kind: 'branch_change', branch: 'release/v1.0', on_rewrite: 'ignore' },
              command: 'pnpm release',
              detached: true,
              notify: 'always',
            },
            {
              id: 'nightly-at',
              name: 'Nightly At',
              env: 'mac-studio',
              trigger: { kind: 'schedule', at: ['23:30', '09:00', '09:00'], days: 'mon-fri' },
              command: 'pnpm nightly',
              notify: 'none',
            },
            {
              id: 'weekly-cron',
              name: 'Weekly Cron',
              env: 'mac-studio',
              trigger: { kind: 'schedule', cron: '0   9 * * 1-5' },
              command: 'pnpm audit',
            },
            {
              id: 'manual-pack',
              name: 'Manual Pack',
              env: 'mac-studio',
              trigger: { kind: 'manual' },
              command: 'pnpm pack:daemon',
            },
          ],
        },
      })

      const projects = await discover(workspace)
      const config = projects.get('demo')?.config
      expect(config?.delivery).toEqual({ checks: [{ command: 'pnpm test' }] })
      expect(config?.automation?.pipelines).toEqual([
        {
          id: 'deploy-main',
          name: 'Deploy Main',
          env: 'mac-studio',
          enabled: true,
          trigger: { kind: 'branch_change', branch: 'rsi', on_rewrite: 'run' },
          review: ['security', 'privacy'],
          command: 'pnpm run deploy',
          detached: false,
          notify: 'failure',
        },
        {
          id: 'release-watch',
          name: 'Release Watch',
          env: 'win-builder',
          enabled: false,
          trigger: { kind: 'branch_change', branch: 'release/v1.0', on_rewrite: 'ignore' },
          review: [],
          command: 'pnpm release',
          detached: true,
          notify: 'always',
        },
        {
          id: 'nightly-at',
          name: 'Nightly At',
          env: 'mac-studio',
          enabled: true,
          trigger: { kind: 'schedule', at: ['09:00', '23:30'], days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
          review: [],
          command: 'pnpm nightly',
          detached: false,
          notify: 'none',
        },
        {
          id: 'weekly-cron',
          name: 'Weekly Cron',
          env: 'mac-studio',
          enabled: true,
          trigger: { kind: 'schedule', cron: '0 9 * * 1-5' },
          review: [],
          command: 'pnpm audit',
          detached: false,
          notify: 'failure',
        },
        {
          id: 'manual-pack',
          name: 'Manual Pack',
          env: 'mac-studio',
          enabled: true,
          trigger: { kind: 'manual' },
          review: [],
          command: 'pnpm pack:daemon',
          detached: false,
          notify: 'failure',
        },
      ])
    },
  )

  it('remains compatible with legacy automation.ci alongside automation.pipelines', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    writeWyproj('legacy-mix', {
      automation: {
        ci: [{ command: 'pnpm test' }],
        pipelines: [basePipeline()],
      },
    })
    const config = discoverProjects(workspace).get('legacy-mix')?.config
    expect(config?.delivery).toEqual({ checks: [{ command: 'pnpm test' }] })
    expect(config?.automation?.pipelines).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/automation\.ci.*delivery\.checks/))
  })

  it.each([
    ['synchronous', discoverProjects],
    ['asynchronous', discoverProjectsAsync],
  ] as const)(
    'preserves hosts, worktree, automation.ci, and disabled automation.pipelines across multi-project and nested %s discovery and pipeline.list',
    async (_mode, discover) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const ajv = new Ajv({ allErrors: true, strict: false })
      const validateConfig = ajv.compile(pipelineConfigSchema)
      const checkout = join(root, 'checkout')
      mkdirSync(checkout, { recursive: true })

      writeWyproj('suite', {
        git: { remote: 'https://example.invalid/suite.git', default_branch: 'main' },
        hosts: { 'mac-studio': checkout },
        worktree: { prewarm: ['node_modules'] },
        automation: {
          ci: [{ name: 'gate', command: 'pnpm run ci', timeout_ms: 1800000 }],
          pipelines: [
            {
              id: 'nightly-publish',
              name: 'Nightly Publish',
              env: 'mac-studio',
              enabled: false,
              trigger: { kind: 'schedule', at: ['03:00'] },
              review: ['security', 'privacy'],
              command: 'node tools/publish-main.mjs --skip-audit',
              notify: 'always',
            },
            {
              id: 'web-deploy',
              name: 'Web Deploy',
              env: 'mac-studio',
              enabled: false,
              trigger: { kind: 'branch_change', branch: 'main', on_rewrite: 'ignore' },
              command: 'node tools/deploy-web.mjs',
              notify: 'failure',
            },
            {
              id: 'public-release',
              name: 'Public Release',
              env: 'mac-studio',
              enabled: false,
              trigger: { kind: 'manual' },
              review: ['security', 'privacy'],
              command: 'node tools/publish-main.mjs',
              notify: 'always',
            },
          ],
        },
      })

      writeWyproj('suite/portal', {
        git: { remote: 'https://example.invalid/suite-portal.git', default_branch: 'main' },
        hosts: { 'mac-studio': checkout },
        automation: {
          ci: [{ name: 'verify', command: 'node scripts/verify.mjs', timeout_ms: 60000 }],
          pipelines: [
            {
              id: 'portal-publish',
              name: 'Portal Publish',
              env: 'mac-studio',
              enabled: false,
              trigger: { kind: 'branch_change', branch: 'main' },
              command: 'bash scripts/publish.sh',
              notify: 'failure',
            },
          ],
        },
      })

      writeWyproj('app-alpha', {
        git: { remote: 'https://example.invalid/app-alpha.git', default_branch: 'main' },
        hosts: { 'mac-studio': checkout, 'win-builder': 'D:\\repos\\app-alpha' },
        automation: {
          pipelines: [
            {
              id: 'alpha-web-ci',
              name: 'Alpha Web CI',
              env: 'mac-studio',
              enabled: false,
              trigger: { kind: 'branch_change', branch: 'main' },
              command: 'python3 -u tools/web-ci/ci.py',
              notify: 'failure',
            },
            {
              id: 'alpha-native-ci',
              name: 'Alpha Native CI',
              env: 'mac-studio',
              enabled: false,
              trigger: { kind: 'branch_change', branch: 'main' },
              command: 'python3 -u tools/native-ci/ci.py',
              notify: 'failure',
            },
          ],
        },
      })

      writeWyproj('app-beta', {
        git: { remote: 'https://example.invalid/app-beta.git', default_branch: 'main' },
        hosts: { 'mac-studio': checkout },
        worktree: { prewarm: ['.cache'] },
        automation: {
          ci: [{ name: 'gate', command: 'bash tools/test/run_ci.sh' }],
          pipelines: [
            {
              id: 'beta-web-ci',
              name: 'Beta Web CI',
              env: 'mac-studio',
              enabled: false,
              trigger: { kind: 'branch_change', branch: 'main' },
              command: 'python3 -u tools/web/ci.py',
              notify: 'failure',
            },
          ],
        },
      })

      writeWyproj('app-gamma', {
        git: { remote: 'https://example.invalid/app-gamma.git', default_branch: 'main' },
        hosts: { 'mac-studio': checkout },
        worktree: { prewarm: ['.cache'] },
        automation: {
          pipelines: [
            {
              id: 'gamma-web-ci',
              name: 'Gamma Web CI',
              env: 'mac-studio',
              enabled: false,
              trigger: { kind: 'branch_change', branch: 'main' },
              command: 'python3 -u tools/web/ci.py',
              notify: 'failure',
            },
          ],
        },
      })

      const projects = await discover(workspace)
      expect([...projects.keys()].sort()).toEqual([
        'app-alpha',
        'app-beta',
        'app-gamma',
        'suite',
        'suite/portal',
      ])

      const suiteConfig = projects.get('suite')?.config
      expect(suiteConfig?.hosts).toEqual({ 'mac-studio': checkout })
      expect(suiteConfig?.worktree).toEqual({ prewarm: ['node_modules'] })
      expect(suiteConfig?.delivery).toEqual({ checks: [{ name: 'gate', command: 'pnpm run ci' }] })
      expect(suiteConfig?.automation?.pipelines).toEqual([
        {
          id: 'nightly-publish',
          name: 'Nightly Publish',
          env: 'mac-studio',
          enabled: false,
          trigger: { kind: 'schedule', at: ['03:00'] },
          review: ['security', 'privacy'],
          command: 'node tools/publish-main.mjs --skip-audit',
          detached: false,
          notify: 'always',
        },
        {
          id: 'web-deploy',
          name: 'Web Deploy',
          env: 'mac-studio',
          enabled: false,
          trigger: { kind: 'branch_change', branch: 'main', on_rewrite: 'ignore' },
          review: [],
          command: 'node tools/deploy-web.mjs',
          detached: false,
          notify: 'failure',
        },
        {
          id: 'public-release',
          name: 'Public Release',
          env: 'mac-studio',
          enabled: false,
          trigger: { kind: 'manual' },
          review: ['security', 'privacy'],
          command: 'node tools/publish-main.mjs',
          detached: false,
          notify: 'always',
        },
      ])

      expect(projects.get('suite/portal')?.config.delivery).toEqual({
        checks: [{ name: 'verify', command: 'node scripts/verify.mjs' }],
      })
      expect(projects.get('app-beta')?.config.delivery).toEqual({
        checks: [{ name: 'gate', command: 'bash tools/test/run_ci.sh' }],
      })

      for (const node of projects.values()) {
        for (const pipeline of node.config.automation?.pipelines ?? []) {
          expect(validateConfig(pipeline)).toBe(true)
          expect(pipeline.enabled).toBe(false)
        }
      }

      const spawnFn = vi.fn()
      const service = new PipelineService({
        workspaceRoot: workspace,
        stateDir: join(root, `state-${_mode}`),
        currentEnvName: () => 'mac-studio',
        hostname: () => 'mac-studio',
        eventBus: new WrenyardEventBus(),
        spawnFn: spawnFn as never,
        gitRunner: vi.fn(async () => '1111111111111111111111111111111111111111') as never,
        watchFn: vi.fn(() => ({ close: vi.fn() })) as never,
      })
      try {
        await service.start()
        const listed = parseMethodResult('pipeline.list', service.list())
        expect(listed.pipelines.map(p => `${p.project}:${p.config.id}`)).toEqual([
          'app-alpha:alpha-native-ci',
          'app-alpha:alpha-web-ci',
          'app-beta:beta-web-ci',
          'app-gamma:gamma-web-ci',
          'suite:nightly-publish',
          'suite:public-release',
          'suite:web-deploy',
          'suite/portal:portal-publish',
        ])
        for (const summary of listed.pipelines) {
          expect(summary.enabled).toBe(false)
          expect(summary.config.enabled).toBe(false)
          expect(summary.local).toBe(true)
          expect(summary.nextRunAt).toBeUndefined()
          expect(summary.lastRun).toBeUndefined()
        }
        expect(service.list({ includeDisabled: false }).pipelines).toEqual([])
        expect(spawnFn).not.toHaveBeenCalled()
      } finally {
        await service.stop()
      }
    },
  )

  it('allows the same pipeline id in two different projects', () => {
    writeWyproj('alpha', { automation: { pipelines: [basePipeline({ id: 'deploy' })] } })
    writeWyproj('beta', { automation: { pipelines: [basePipeline({ id: 'deploy' })] } })
    const projects = discoverProjects(workspace)
    expect(projects.get('alpha')?.config.automation?.pipelines[0].id).toBe('deploy')
    expect(projects.get('beta')?.config.automation?.pipelines[0].id).toBe('deploy')
  })

  it.each([
    ['synchronous', discoverProjects],
    ['asynchronous', discoverProjectsAsync],
  ] as const)(
    'parses optional escalate_on_failure (default off, explicit true/false, orthogonal to notify) during %s discovery',
    async (_mode, discover) => {
      writeWyproj('esc-demo', {
        automation: {
          pipelines: [
            basePipeline({ id: 'default-off' }),
            basePipeline({ id: 'explicit-on', escalate_on_failure: true, notify: 'none' }),
            basePipeline({ id: 'explicit-off', escalate_on_failure: false, notify: 'always' }),
          ],
        },
      })

      const pipelines = (await discover(workspace)).get('esc-demo')?.config.automation?.pipelines
      expect(pipelines).toEqual([
        expect.objectContaining({ id: 'default-off', notify: 'failure' }),
        expect.objectContaining({ id: 'explicit-on', escalate_on_failure: true, notify: 'none' }),
        expect.objectContaining({ id: 'explicit-off', escalate_on_failure: false, notify: 'always' }),
      ])
      expect(pipelines?.[0]).not.toHaveProperty('escalate_on_failure')
      expect(pipelines?.[0]?.escalate_on_failure).toBeUndefined()
    },
  )

  it.each([
    ['non-object automation', { automation: 'invalid' }, /automation must be an object/],
    ['non-array pipelines', { automation: { pipelines: {} } }, /automation\.pipelines must be an array/],
    ['missing id', { automation: { pipelines: [basePipeline({ id: undefined })] } }, /\.id must be/],
    ['missing name', { automation: { pipelines: [basePipeline({ name: '   ' })] } }, /\.name must be/],
    ['missing env', { automation: { pipelines: [basePipeline({ env: '' })] } }, /\.env must be/],
    ['missing trigger', { automation: { pipelines: [basePipeline({ trigger: undefined })] } }, /\.trigger must be/],
    ['missing command', { automation: { pipelines: [basePipeline({ command: '  ' })] } }, /\.command must be/],
    ['NUL in command', { automation: { pipelines: [basePipeline({ command: 'echo\0hi' })] } }, /\.command must be/],
    [
      'duplicate id in same project',
      { automation: { pipelines: [basePipeline({ id: 'deploy' }), basePipeline({ id: 'deploy' })] } },
      /Duplicate pipeline id 'deploy'/,
    ],
    [
      'case-insensitive duplicate id in same project',
      { automation: { pipelines: [basePipeline({ id: 'Deploy' }), basePipeline({ id: 'deploy' })] } },
      /Duplicate pipeline id 'deploy'/,
    ],
    ['path traversal id', { automation: { pipelines: [basePipeline({ id: '../escape' })] } }, /\.id must be/],
    ['slash in id', { automation: { pipelines: [basePipeline({ id: 'a/b' })] } }, /\.id must be/],
    ['Windows reserved id CON', { automation: { pipelines: [basePipeline({ id: 'CON' })] } }, /\.id must be/],
    ['Windows reserved id nul.log', { automation: { pipelines: [basePipeline({ id: 'nul.log' })] } }, /\.id must be/],
    ['trailing dot id', { automation: { pipelines: [basePipeline({ id: 'build.' })] } }, /\.id must be/],
    ['unknown trigger kind', { automation: { pipelines: [basePipeline({ trigger: { kind: 'webhook' } })] } }, /\.trigger\.kind/],
    ['legacy type trigger field rejected', { automation: { pipelines: [basePipeline({ trigger: { type: 'branch_change', branch: 'rsi' } })] } }, /\.trigger\.kind/],
    ['branch_change with unknown field', { automation: { pipelines: [basePipeline({ trigger: { kind: 'branch_change', branch: 'rsi', extra: true } })] } }, /not supported for branch_change/],
    ['remote branch name', { automation: { pipelines: [basePipeline({ trigger: { kind: 'branch_change', branch: 'origin/main' } })] } }, /\.trigger\.branch/],
    ['refs/heads branch name', { automation: { pipelines: [basePipeline({ trigger: { kind: 'branch_change', branch: 'refs/heads/main' } })] } }, /\.trigger\.branch/],
    ['invalid branch leading dash', { automation: { pipelines: [basePipeline({ trigger: { kind: 'branch_change', branch: '-bad' } })] } }, /\.trigger\.branch/],
    ['invalid on_rewrite', { automation: { pipelines: [basePipeline({ trigger: { kind: 'branch_change', branch: 'main', on_rewrite: 'skip' } })] } }, /\.trigger\.on_rewrite/],
    ['schedule with intervalMinutes', { automation: { pipelines: [basePipeline({ trigger: { kind: 'schedule', intervalMinutes: 15 } })] } }, /only supports 'at' or 'cron'/],
    ['schedule with unknown field', { automation: { pipelines: [basePipeline({ trigger: { kind: 'schedule', cron: '0 9 * * *', extra: 1 } })] } }, /not supported for schedule/],
    ['schedule with neither at nor cron', { automation: { pipelines: [basePipeline({ trigger: { kind: 'schedule' } })] } }, /Specify exactly one/],
    ['schedule with both at and cron', { automation: { pipelines: [basePipeline({ trigger: { kind: 'schedule', at: '09:00', cron: '0 9 * * *' } })] } }, /Specify exactly one/],
    ['schedule with invalid cron macro', { automation: { pipelines: [basePipeline({ trigger: { kind: 'schedule', cron: '@daily' } })] } }, /macros/],
    ['schedule with 6-field cron', { automation: { pipelines: [basePipeline({ trigger: { kind: 'schedule', cron: '0 0 9 * * *' } })] } }, /seconds/],
    ['schedule with impossible cron date', { automation: { pipelines: [basePipeline({ trigger: { kind: 'schedule', cron: '0 0 30 2 *' } })] } }, /366 days/],
    ['schedule with invalid at format', { automation: { pipelines: [basePipeline({ trigger: { kind: 'schedule', at: '25:00' } })] } }, /HH:MM/],
    ['manual with extra field', { automation: { pipelines: [basePipeline({ trigger: { kind: 'manual', branch: 'main' } })] } }, /not supported for manual/],
    ['non-array review', { automation: { pipelines: [basePipeline({ review: 'security' })] } }, /\.review must be an array/],
    ['unknown review kind', { automation: { pipelines: [basePipeline({ review: ['security', 'lint'] })] } }, /\.review\[1\] must be/],
    ['unknown notify policy', { automation: { pipelines: [basePipeline({ notify: 'all' })] } }, /\.notify must be/],
    ['non-boolean enabled', { automation: { pipelines: [basePipeline({ enabled: 'yes' })] } }, /\.enabled must be a boolean/],
    ['non-boolean detached', { automation: { pipelines: [basePipeline({ detached: 1 })] } }, /\.detached must be a boolean/],
    ['non-boolean escalate_on_failure (string)', { automation: { pipelines: [basePipeline({ escalate_on_failure: 'true' })] } }, /\.escalate_on_failure must be a boolean/],
    ['non-boolean escalate_on_failure (number)', { automation: { pipelines: [basePipeline({ escalate_on_failure: 1 })] } }, /\.escalate_on_failure must be a boolean/],
    ['non-boolean escalate_on_failure (null)', { automation: { pipelines: [basePipeline({ escalate_on_failure: null })] } }, /\.escalate_on_failure must be a boolean/],
  ] as const)('rejects invalid pipeline config: %s', (_label, fields, expectedError) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    writeWyproj('bad', fields)
    expect(discoverProjects(workspace).has('bad')).toBe(false)
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0][0]).toMatch(expectedError)
  })
})

describe('ST-2: loader checkout validation, detached exclusion, and single-pipeline fault isolation', () => {
  it.each([
    ['synchronous', discoverProjects],
    ['asynchronous', discoverProjectsAsync],
  ] as const)(
    'accepts omitted checkout, true, {} normalized to true, { ref }, { branch }, and keeps detached: true without checkout (%s)',
    async (_mode, discover) => {
      writeWyproj('checkout-ok', {
        git: { remote: '', default_branch: 'main' },
        worktree: { pool: 2 },
        automation: {
          pipelines: [
            basePipeline({ id: 'inplace-detached', detached: true }),
            basePipeline({ id: 'co-true', checkout: true }),
            basePipeline({ id: 'co-empty-obj', checkout: {} }),
            basePipeline({ id: 'co-ref', checkout: { ref: 'release/v1.0' } }),
            basePipeline({ id: 'co-branch', checkout: { branch: 'staging' } }),
          ],
        },
      })

      const projects = await discover(workspace)
      const pipelines = projects.get('checkout-ok')?.config.automation?.pipelines
      expect(pipelines).toHaveLength(5)
      expect(pipelines?.[0]?.checkout).toBeUndefined()
      expect(pipelines?.[0]?.detached).toBe(true)
      expect(pipelines?.[1]?.checkout).toBe(true)
      expect(pipelines?.[2]?.checkout).toBe(true)
      expect(pipelines?.[3]?.checkout).toEqual({ ref: 'release/v1.0' })
      expect(pipelines?.[4]?.checkout).toEqual({ branch: 'staging' })
    },
  )

  it.each([
    ['checkout: false', { checkout: false }],
    ['checkout: null', { checkout: null }],
    ['checkout: empty string', { checkout: '' }],
    ['checkout: non-object string', { checkout: 'main' }],
    ['checkout: empty ref', { checkout: { ref: '' } }],
    ['checkout: empty branch', { checkout: { branch: '   ' } }],
    ['checkout: both ref and branch', { checkout: { ref: 'main', branch: 'dev' } }],
    ['checkout: undeclared pool', { checkout: { pool: 2 } }],
    ['checkout: undeclared detached_head', { checkout: { detached_head: true } }],
    ['checkout: ref with undeclared extra', { checkout: { ref: 'main', pool: 1 } }],
    ['checkout: ref origin/main', { checkout: { ref: 'origin/main' } }],
    ['checkout: ref refs/heads/main', { checkout: { ref: 'refs/heads/main' } }],
    ['checkout: ref HEAD', { checkout: { ref: 'HEAD' } }],
    ['checkout: ref bare 40-hex SHA', { checkout: { ref: 'a'.repeat(40) } }],
    ['checkout: ref bare 64-hex SHA', { checkout: { ref: 'b'.repeat(64) } }],
    ['checkout: branch origin/main', { checkout: { branch: 'origin/main' } }],
    ['checkout: branch refs/heads/main', { checkout: { branch: 'refs/heads/main' } }],
    ['checkout: branch HEAD', { checkout: { branch: 'HEAD' } }],
    ['checkout: branch bare SHA', { checkout: { branch: 'c'.repeat(40) } }],
    ['checkout: branch reserved wrenyard/ namespace', { checkout: { branch: 'wrenyard/ci-1' } }],
    ['checkout: branch reserved wrenyard/pool/ namespace', { checkout: { branch: 'wrenyard/pool/slot1' } }],
    ['checkout combined with detached: true', { checkout: true, detached: true }],
    ['checkout.ref combined with detached: true', { checkout: { ref: 'main' }, detached: true }],
    ['checkout.branch combined with detached: true', { checkout: { branch: 'dev' }, detached: true }],
  ] as const)(
    'rejects invalid checkout (%s) without breaking sibling valid pipelines or Router project discovery',
    (_label, badOverrides) => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      writeWyproj('mixed-proj', {
        git: { remote: '', default_branch: 'main' },
        automation: {
          pipelines: [
            basePipeline({ id: 'bad-one', ...badOverrides }),
            basePipeline({ id: 'good-sibling', checkout: true }),
          ],
        },
      })

      const projects = discoverProjects(workspace)
      expect(projects.has('mixed-proj')).toBe(true)
      const pipelines = projects.get('mixed-proj')?.config.automation?.pipelines ?? []
      expect(pipelines.map(p => p.id)).toEqual(['good-sibling'])
      expect(errorSpy).toHaveBeenCalled()
    },
  )

  it('rejects checkout on non-Git projects and invalid worktree.pool without silent downgrade or dropping valid siblings', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    writeWyproj('group-only', {
      automation: {
        pipelines: [
          basePipeline({ id: 'bad-checkout', checkout: true }),
          basePipeline({ id: 'ok-inplace' }),
        ],
      },
    })
    writeWyproj('bad-pool', {
      git: { remote: '', default_branch: 'main' },
      worktree: { pool: 0 },
      automation: {
        pipelines: [
          basePipeline({ id: 'bad-pool-checkout', checkout: { ref: 'main' } }),
          basePipeline({ id: 'ok-inplace-2' }),
        ],
      },
    })

    const projects = discoverProjects(workspace)
    expect(projects.has('group-only')).toBe(true)
    expect(projects.get('group-only')?.config.automation?.pipelines.map(p => p.id)).toEqual(['ok-inplace'])

    expect(projects.has('bad-pool')).toBe(true)
    expect(projects.get('bad-pool')?.config.worktree?.poolInvalid).toBe(true)
    expect(projects.get('bad-pool')?.config.automation?.pipelines.map(p => p.id)).toEqual(['ok-inplace-2'])
    expect(errorSpy).toHaveBeenCalled()
  })
})

describe('Pipeline RPC & SSE JSON Schemas', () => {
  const sampleConfig: PipelineConfig = {
    id: 'deploy-main',
    name: 'Deploy Main',
    env: 'mac-studio',
    enabled: true,
    trigger: { kind: 'branch_change', branch: 'rsi', on_rewrite: 'run' },
    review: ['security', 'privacy'],
    command: 'pnpm deploy',
    detached: false,
    notify: 'failure',
  }

  const sampleRun: PipelineRunSummary = {
    runId: 'run-01',
    project: 'demo',
    pipelineId: 'deploy-main',
    pipelineName: 'Deploy Main',
    env: 'mac-studio',
    status: 'succeeded',
    triggerType: 'branch_change',
    triggerSource: 'router',
    triggerReason: '前进 (1111111 → 2222222)',
    branch: 'main',
    fromSha: '1111111111111111111111111111111111111111',
    toSha: '2222222222222222222222222222222222222222',
    branchChangeKind: 'fast_forward',
    detached: false,
    exitCode: 0,
    signal: null,
    review: {
      status: 'passed',
      checks: ['security', 'privacy'],
      summary: 'No issues found',
      findings: [],
      reviewedAt: '2026-12-25T12:00:00.000Z',
      durationMs: 420,
    },
    createdAt: '2026-12-25T12:00:00.000Z',
    startedAt: '2026-12-25T12:00:01.000Z',
    finishedAt: '2026-12-25T12:00:05.000Z',
    durationMs: 4000,
  }

  const sampleSummary: PipelineSummary = {
    project: 'demo',
    config: sampleConfig,
    local: true,
    enabled: true,
    pendingCoalesce: false,
    lastSha: sampleRun.toSha,
    lastRun: sampleRun,
  }

  it('validates trigger schemas with kind discriminator and rejects unknown fields', () => {
    const ajv = new Ajv({ allErrors: true, strict: false })
    const validateTrigger = ajv.compile(pipelineTriggerSchema)
    const validateConfig = ajv.compile(pipelineConfigSchema)

    expect(validateTrigger({ kind: 'branch_change', branch: 'rsi', on_rewrite: 'run' })).toBe(true)
    expect(validateTrigger({ kind: 'manual' })).toBe(true)
    expect(validateTrigger({ kind: 'schedule', cron: '0 9 * * 1-5' })).toBe(true)
    expect(validateConfig(sampleConfig)).toBe(true)
    expect(validateConfig({ ...sampleConfig, escalate_on_failure: true })).toBe(true)
    expect(validateConfig({ ...sampleConfig, escalate_on_failure: false })).toBe(true)
    expect(validateConfig({ ...sampleConfig, escalate_on_failure: 'yes' })).toBe(false)
    expect(validateConfig({ ...sampleConfig, escalate_on_failure: 1 })).toBe(false)
    expect(validateConfig({ ...sampleConfig, trigger: { kind: 'manual' } })).toBe(true)

    expect(validateTrigger({ type: 'branch_change', branch: 'rsi', on_rewrite: 'run' })).toBe(false)
    expect(validateTrigger({ type: 'manual' })).toBe(false)
    expect(validateTrigger({ kind: 'branch_change', branch: 'rsi', on_rewrite: 'run', extra: true })).toBe(false)
    expect(validateTrigger({ kind: 'manual', extra: true })).toBe(false)
    expect(validateTrigger({ kind: 'schedule', cron: '0 9 * * 1-5', extra: true })).toBe(false)
  })

  it('validates all 6 pipeline.* RPC param and result schemas through daemon validator', () => {
    expect(parseMethodParams('pipeline.list', { project: 'demo' })).toEqual({ project: 'demo' })
    expect(parseMethodResult('pipeline.list', { pipelines: [sampleSummary] })).toEqual({ pipelines: [sampleSummary] })

    expect(parseMethodParams('pipeline.runs', { project: 'demo', pipelineId: 'deploy-main', limit: 20 })).toEqual({
      project: 'demo',
      pipelineId: 'deploy-main',
      limit: 20,
    })
    expect(parseMethodResult('pipeline.runs', { runs: [sampleRun], hasMore: false })).toEqual({
      runs: [sampleRun],
      hasMore: false,
    })

    expect(parseMethodParams('pipeline.logs', { runId: 'run-01', offset: 0, limit: 4096 })).toEqual({
      runId: 'run-01',
      offset: 0,
      limit: 4096,
    })
    expect(parseMethodResult('pipeline.logs', {
      runId: 'run-01',
      content: 'ok\n',
      offset: 0,
      nextOffset: 3,
      truncated: false,
      eof: true,
    })).toMatchObject({ nextOffset: 3, eof: true })
    expect(parseMethodResult('pipeline.logs', {
      runId: 'run-01',
      content: 'ok\n',
      offset: 0,
      nextOffset: 3,
      truncated: false,
      eof: true,
      review: sampleRun.review,
    })).toMatchObject({
      nextOffset: 3,
      eof: true,
      review: { status: 'passed', checks: ['security', 'privacy'] },
    })
    expect(() => parseMethodResult('pipeline.logs', {
      runId: 'run-01',
      content: 'ok\n',
      offset: 0,
      nextOffset: 3,
      truncated: false,
      eof: true,
      review: { status: 'invalid' },
    })).toThrow()

    expect(parseMethodParams('pipeline.trigger', { project: 'demo', pipelineId: 'deploy-main' })).toEqual({
      project: 'demo',
      pipelineId: 'deploy-main',
    })
    expect(parseMethodResult('pipeline.trigger', { run: sampleRun })).toEqual({ run: sampleRun })

    expect(parseMethodParams('pipeline.stop', { runId: 'run-01' })).toEqual({ runId: 'run-01' })
    expect(parseMethodResult('pipeline.stop', { run: { ...sampleRun, status: 'cancelled' }, stopped: true })).toMatchObject({
      stopped: true,
    })

    expect(parseMethodParams('pipeline.toggle', { project: 'demo', pipelineId: 'deploy-main', enabled: false })).toEqual({
      project: 'demo',
      pipelineId: 'deploy-main',
      enabled: false,
    })
    expect(parseMethodResult('pipeline.toggle', { pipeline: { ...sampleSummary, enabled: false } })).toMatchObject({
      pipeline: { enabled: false },
    })

    expect(() => parseMethodParams('pipeline.trigger', { project: 'demo' })).toThrow()
    expect(() => parseMethodParams('pipeline.toggle', { project: 'demo', pipelineId: 'deploy-main' })).toThrow()
  })

  it('validates pipeline.run.updated and pipeline.log.chunk SSE event schemas with Ajv', () => {
    const ajv = new Ajv({ allErrors: true, strict: false })
    const validateRunUpdated = ajv.compile(pipelineRunUpdatedEventSchema)
    const validateLogChunk = ajv.compile(pipelineLogChunkEventSchema)
    const validateSse = ajv.compile(pipelineSseEventSchema)

    const runUpdatedEvent = {
      kind: 'pipeline.run.updated',
      data: {
        workspace: '/tmp/ws',
        project: 'demo',
        pipelineId: 'deploy-main',
        run: sampleRun,
        pendingCoalesce: false,
      },
      occurredAt: '2026-12-25T12:00:05.000Z',
    }
    const logChunkEvent = {
      kind: 'pipeline.log.chunk',
      data: {
        workspace: '/tmp/ws',
        project: 'demo',
        pipelineId: 'deploy-main',
        runId: 'run-01',
        stream: 'stdout',
        chunk: 'Building...\n',
        offset: 0,
        seq: 1,
      },
      occurredAt: '2026-12-25T12:00:02.000Z',
    }

    expect(validateRunUpdated(runUpdatedEvent)).toBe(true)
    expect(validateLogChunk(logChunkEvent)).toBe(true)
    expect(validateSse(runUpdatedEvent)).toBe(true)
    expect(validateSse(logChunkEvent)).toBe(true)
    expect(validateSse({ kind: 'pipeline.unknown', data: {}, occurredAt: '2026-12-25T12:00:00.000Z' })).toBe(false)
  })

  it('ST-1: validates checkout shapes, detached mutual exclusion, new run summary fields, and daemon.status blockers with Ajv', () => {
    const ajv = new Ajv({ allErrors: true, strict: false })
    const validateCheckout = ajv.compile(pipelineCheckoutSchema)
    const validateConfig = ajv.compile(pipelineConfigSchema)
    const validateRun = ajv.compile(pipelineRunSummarySchema)
    const validateDaemonStatus = ajv.compile(daemonStatusResultSchema)

    for (const valid of [true, { ref: 'main' }, { ref: 'release/v1.2' }, { branch: 'develop' }]) {
      expect(validateCheckout(valid)).toBe(true)
    }

    for (const invalid of [
      false,
      null,
      '',
      {},
      { ref: '' },
      { branch: '' },
      { ref: 'main', branch: 'dev' },
      { pool: 2 },
      { detached_head: true },
      { ref: 'main', pool: 2 },
      { ref: 'origin/main' },
      { ref: 'refs/heads/main' },
      { ref: 'HEAD' },
      { ref: 'a'.repeat(40) },
      { ref: 'b'.repeat(64) },
      { branch: 'origin/main' },
      { branch: 'refs/heads/main' },
      { branch: 'HEAD' },
      { branch: 'a'.repeat(40) },
      { branch: 'wrenyard/foo' },
      { branch: 'wrenyard/pool/slot1' },
    ]) {
      expect(validateCheckout(invalid), `expected checkout ${JSON.stringify(invalid)} to fail`).toBe(false)
    }

    expect(validateConfig({ ...sampleConfig, detached: true })).toBe(true)
    expect(validateConfig({ ...sampleConfig, checkout: true })).toBe(true)
    expect(validateConfig({ ...sampleConfig, checkout: { ref: 'main' } })).toBe(true)
    expect(validateConfig({ ...sampleConfig, checkout: { branch: 'release' } })).toBe(true)
    expect(validateConfig({ ...sampleConfig, checkout: true, detached: true })).toBe(false)
    expect(validateConfig({ ...sampleConfig, checkout: { ref: 'main' }, detached: true })).toBe(false)
    expect(validateConfig({ ...sampleConfig, checkout: { branch: 'release' }, detached: true })).toBe(false)

    const extendedRun: PipelineRunSummary = {
      ...sampleRun,
      phase: 'preparing',
      worktreeId: 'wt123456',
      checkoutBranch: 'wrenyard/pipeline/run-01',
      checkoutRef: 'main',
      checkoutSha: '2'.repeat(40),
      commandStatus: 'succeeded',
      cleanupError: 'temp cleanup warning',
    }
    expect(validateRun(extendedRun)).toBe(true)
    for (const validPhase of ['project_queue', 'waiting_worktree', 'preparing', 'releasing'] as const) {
      expect(validateRun({ ...extendedRun, phase: validPhase })).toBe(true)
    }
    for (const invalidPhase of ['reviewing', 'running', 'preparing_worktree', 'releasing_worktree', 'invalid_phase']) {
      expect(validateRun({ ...extendedRun, phase: invalidPhase })).toBe(false)
    }
    expect(validateRun({ ...extendedRun, commandStatus: 'blocked' })).toBe(false)

    expect(validateDaemonStatus({
      ok: true,
      shutting_down: true,
      idle: false,
      activeExecutionCount: 0,
      blockingPipelines: [{
        runId: 'run-01',
        project: 'demo',
        pipelineId: 'deploy-main',
        phase: 'running',
        durationMs: 25_000,
        checkout: true,
        drainExempt: true,
      }],
      lowDisk: { status: 'ok', availableBytes: 10_000_000_000, minimumBytes: 3_000_000_000, error: null },
    })).toBe(true)
  })
})
