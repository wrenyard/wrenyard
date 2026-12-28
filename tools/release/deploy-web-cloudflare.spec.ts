import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  CloudflareDeployError,
  deployWebCloudflare,
  resolveCloudflareDeployPlan,
} from './deploy-web-cloudflare.mjs'

const REPO = resolve('/workspace/wrenyard')
const CONFIG_PATH = resolve(REPO, 'deploy/wrangler.jsonc')
const DEFAULT_ASSETS = resolve(REPO, 'apps/web/out/web')
const FAKE_TOKEN = 'cf-synthetic-api-token-placeholder'
const FAKE_ACCOUNT = '00000000000000000000000000000000'

function makeEnv(overrides: Record<string, string | undefined> = {}) {
  const base: Record<string, string | undefined> = {
    WRENYARD_CLOUDFLARE_CONFIG: 'deploy/wrangler.jsonc',
    CLOUDFLARE_API_TOKEN: FAKE_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: FAKE_ACCOUNT,
    ...overrides,
  }
  return Object.fromEntries(Object.entries(base).filter(([, value]) => value !== undefined)) as Record<string, string>
}

describe('deployWebCloudflare --dry-run', () => {
  it('returns a structured dry_run plan without calling pnpm or wrangler and without leaking secrets', () => {
    const run = vi.fn()
    const result = deployWebCloudflare(['--dry-run'], {
      cwd: REPO,
      env: makeEnv(),
      run,
      exists: (target: string) => target === CONFIG_PATH,
    })

    expect(run).not.toHaveBeenCalled()
    expect(result).toEqual({
      status: 'dry_run',
      ready: true,
      missing: [],
      cwd: REPO,
      configPath: CONFIG_PATH,
      assetsDir: DEFAULT_ASSETS,
      skipBuild: false,
      wranglerEnv: null,
      credentials: {
        apiTokenConfigured: true,
        accountIdConfigured: true,
      },
      steps: [
        {
          name: 'build',
          command: 'pnpm',
          args: ['--filter', '@wrenyard/web', 'run', 'build:web'],
          cwd: REPO,
        },
        {
          name: 'deploy',
          command: 'wrangler',
          args: ['deploy', '--config', CONFIG_PATH, '--assets', DEFAULT_ASSETS],
          cwd: REPO,
        },
      ],
    })

    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(FAKE_TOKEN)
    expect(serialized).not.toContain(FAKE_ACCOUNT)
  })

  it('returns a dry_run plan reporting missing config and credentials when run with bare --dry-run', () => {
    const run = vi.fn()
    const result = deployWebCloudflare(['--dry-run'], {
      cwd: REPO,
      env: {},
      run,
      exists: () => false,
    })

    expect(run).not.toHaveBeenCalled()
    expect(result).toEqual({
      status: 'dry_run',
      ready: false,
      missing: ['wrangler_config', 'CLOUDFLARE_API_TOKEN'],
      cwd: REPO,
      configPath: null,
      assetsDir: DEFAULT_ASSETS,
      skipBuild: false,
      wranglerEnv: null,
      credentials: {
        apiTokenConfigured: false,
        accountIdConfigured: false,
      },
      steps: [
        {
          name: 'build',
          command: 'pnpm',
          args: ['--filter', '@wrenyard/web', 'run', 'build:web'],
          cwd: REPO,
        },
        {
          name: 'deploy',
          command: 'wrangler',
          args: ['deploy', '--config', '<WRENYARD_CLOUDFLARE_CONFIG>', '--assets', DEFAULT_ASSETS],
          cwd: REPO,
        },
      ],
    })
  })

  it('omits the build step in dry_run plan when --skip-build is passed', () => {
    const run = vi.fn()
    const result = deployWebCloudflare(['--', '--dry-run', '--skip-build'], {
      cwd: REPO,
      env: makeEnv({ CLOUDFLARE_ACCOUNT_ID: undefined }),
      run,
      exists: (target: string) => target === CONFIG_PATH,
    })

    expect(run).not.toHaveBeenCalled()
    expect(result.status).toBe('dry_run')
    expect(result.skipBuild).toBe(true)
    expect(result.credentials).toEqual({
      apiTokenConfigured: true,
      accountIdConfigured: false,
    })
    expect(result.steps).toEqual([
      {
        name: 'deploy',
        command: 'wrangler',
        args: ['deploy', '--config', CONFIG_PATH, '--assets', DEFAULT_ASSETS],
        cwd: REPO,
      },
    ])
  })
})

describe('Cloudflare deploy argument and environment resolution', () => {
  it('prefers CLI flags over environment variables and resolves relative paths against cwd', () => {
    const customConfig = resolve(REPO, 'custom/wrangler.toml')
    const customAssets = resolve(REPO, 'dist/web-static')
    const plan = resolveCloudflareDeployPlan(
      [
        '--config', 'custom/wrangler.toml',
        '--assets-dir', 'dist/web-static',
        '--env', 'staging',
        '--wrangler-bin', 'npx-wrangler',
        '--account-id', '11111111111111111111111111111111',
        '--dry-run',
      ],
      {
        cwd: REPO,
        env: makeEnv({
          WRENYARD_CLOUDFLARE_CONFIG: 'deploy/wrangler.jsonc',
          WRENYARD_WEB_ASSETS_DIR: 'ignored/out',
          WRENYARD_CLOUDFLARE_ENV: 'prod',
          WRENYARD_WRANGLER_BIN: 'env-wrangler',
        }),
        exists: (target: string) => target === customConfig,
      },
    )

    expect(plan.configPath).toBe(customConfig)
    expect(plan.assetsDir).toBe(customAssets)
    expect(plan.wranglerEnv).toBe('staging')
    expect(plan.wranglerBin).toBe('npx-wrangler')
    expect(plan.accountId).toBe('11111111111111111111111111111111')
    expect(plan.steps[1]).toEqual({
      name: 'deploy',
      command: 'npx-wrangler',
      args: ['deploy', '--config', customConfig, '--assets', customAssets, '--env', 'staging'],
      cwd: REPO,
    })
  })

  it('supports fallback environment variables and --out-dir alias', () => {
    const fallbackConfig = resolve(REPO, 'alt/wrangler.json')
    const outDir = resolve(REPO, 'build/out')
    const plan = resolveCloudflareDeployPlan(['--out-dir', 'build/out'], {
      cwd: REPO,
      env: {
        WRANGLER_CONFIG: 'alt/wrangler.json',
        CLOUDFLARE_ENV: 'preview',
        WRANGLER_BIN: '/opt/bin/wrangler',
        CLOUDFLARE_API_TOKEN: FAKE_TOKEN,
      },
      exists: (target: string) => target === fallbackConfig,
    })

    expect(plan.configPath).toBe(fallbackConfig)
    expect(plan.assetsDir).toBe(outDir)
    expect(plan.wranglerEnv).toBe('preview')
    expect(plan.wranglerBin).toBe('/opt/bin/wrangler')
  })
})

describe('Cloudflare deploy validation errors', () => {
  it('throws when wrangler config path is missing during deploy', () => {
    const run = vi.fn()
    expect(() => deployWebCloudflare([], {
      cwd: REPO,
      env: makeEnv({ WRENYARD_CLOUDFLARE_CONFIG: undefined }),
      run,
      exists: () => true,
    })).toThrow(/Missing Wrangler config path/)
    expect(run).not.toHaveBeenCalled()
  })

  it('throws when specified wrangler config file does not exist', () => {
    const run = vi.fn()
    expect(() => deployWebCloudflare(['--dry-run'], {
      cwd: REPO,
      env: makeEnv(),
      run,
      exists: () => false,
    })).toThrow(/Wrangler config file not found/)
    expect(run).not.toHaveBeenCalled()
  })

  it('throws when CLOUDFLARE_API_TOKEN is missing or blank during deploy', () => {
    const run = vi.fn()
    for (const token of [undefined, '   ']) {
      expect(() => deployWebCloudflare([], {
        cwd: REPO,
        env: makeEnv({ CLOUDFLARE_API_TOKEN: token }),
        run,
        exists: (target: string) => target === CONFIG_PATH,
      })).toThrow(/Missing Cloudflare API token/)
    }
    expect(run).not.toHaveBeenCalled()
  })

  it.each([
    [['--config', ''], /Wrangler config path must be non-empty/],
    [['--assets-dir', '  '], /Assets directory must be non-empty/],
    [['--account-id', ''], /Cloudflare account ID must be non-empty/],
    [['--env', ''], /Wrangler environment must be non-empty/],
    [['--wrangler-bin', ''], /Wrangler binary must be non-empty/],
    [['--env', 'prod & whoami'], /Invalid Wrangler environment name/],
    [['--env', 'prod|calc'], /Invalid Wrangler environment name/],
    [['--env', 'prod;id'], /Invalid Wrangler environment name/],
    [['--env=-bad-leading-dash'], /Invalid Wrangler environment name/],
    [['--env', 'prod%COMSPEC%'], /Invalid Wrangler environment name/],
    [['--wrangler-bin', 'wrangler & whoami'], /Invalid Wrangler binary/],
    [['--wrangler-bin', 'wrangler|dir'], /Invalid Wrangler binary/],
    [['--wrangler-bin', 'wrangler\ncalc'], /Invalid Wrangler binary/],
    [['--assets-dir', 'a', '--out-dir', 'b'], /either --assets-dir or --out-dir/],
    [['--unknown-flag'], /Unknown option/],
    [['extra-arg'], /Unexpected positional argument/],
  ] as const)('rejects invalid CLI arguments %j', (args, expected) => {
    const run = vi.fn()
    expect(() => deployWebCloudflare([...args, '--dry-run'], {
      cwd: REPO,
      env: makeEnv(),
      run,
      exists: () => true,
    })).toThrow(expected)
    expect(run).not.toHaveBeenCalled()
  })
})

describe('deployWebCloudflare execution', () => {
  it('builds Web assets and invokes wrangler deploy with credentials in env', () => {
    const existing = new Set<string>([CONFIG_PATH])
    const run = vi.fn((command: string) => {
      if (command === 'pnpm') existing.add(DEFAULT_ASSETS)
      return { status: 0 }
    })

    const result = deployWebCloudflare(['--env', 'production'], {
      cwd: REPO,
      env: makeEnv(),
      run,
      exists: (target: string) => existing.has(target),
    })

    expect(result.status).toBe('deployed')
    expect(run).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenNthCalledWith(
      1,
      'pnpm',
      ['--filter', '@wrenyard/web', 'run', 'build:web'],
      expect.objectContaining({ cwd: REPO, stdio: 'inherit', windowsHide: true }),
    )
    expect(run).toHaveBeenNthCalledWith(
      2,
      'wrangler',
      ['deploy', '--config', CONFIG_PATH, '--assets', DEFAULT_ASSETS, '--env', 'production'],
      expect.objectContaining({
        cwd: REPO,
        stdio: 'inherit',
        windowsHide: true,
        env: expect.objectContaining({
          CLOUDFLARE_API_TOKEN: FAKE_TOKEN,
          CLOUDFLARE_ACCOUNT_ID: FAKE_ACCOUNT,
        }),
      }),
    )
  })

  it('skips build when --skip-build is set and deploys existing assets directly', () => {
    const run = vi.fn().mockReturnValue({ status: 0 })
    const result = deployWebCloudflare(['--skip-build'], {
      cwd: REPO,
      env: makeEnv({ CLOUDFLARE_ACCOUNT_ID: undefined }),
      run,
      exists: (target: string) => target === CONFIG_PATH || target === DEFAULT_ASSETS,
    })

    expect(result.status).toBe('deployed')
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(
      'wrangler',
      ['deploy', '--config', CONFIG_PATH, '--assets', DEFAULT_ASSETS],
      expect.objectContaining({
        env: expect.objectContaining({ CLOUDFLARE_API_TOKEN: FAKE_TOKEN }),
      }),
    )
    expect(run.mock.calls[0][2].env).not.toHaveProperty('CLOUDFLARE_ACCOUNT_ID')
  })

  it('stops before wrangler deploy when the Web build fails', () => {
    const run = vi.fn().mockReturnValueOnce({ status: 1 })
    expect(() => deployWebCloudflare([], {
      cwd: REPO,
      env: makeEnv(),
      run,
      exists: () => true,
    })).toThrow(CloudflareDeployError)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).not.toHaveBeenCalledWith('wrangler', expect.anything(), expect.anything())
  })

  it('stops before wrangler deploy when the assets directory is missing', () => {
    const run = vi.fn().mockReturnValue({ status: 0 })
    expect(() => deployWebCloudflare([], {
      cwd: REPO,
      env: makeEnv(),
      run,
      exists: (target: string) => target === CONFIG_PATH,
    })).toThrow(/Built Web assets directory not found/)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('surfaces wrangler spawn errors and non-zero exits', () => {
    const enoent = Object.assign(new Error('spawn wrangler ENOENT'), { code: 'ENOENT' })
    const runSpawnErr = vi.fn().mockReturnValueOnce({ status: null, error: enoent })
    expect(() => deployWebCloudflare(['--skip-build'], {
      cwd: REPO,
      env: makeEnv(),
      run: runSpawnErr,
      exists: () => true,
    })).toThrow(/ENOENT/)

    const runSignal = vi.fn().mockReturnValueOnce({ status: null, signal: 'SIGTERM' })
    expect(() => deployWebCloudflare(['--skip-build'], {
      cwd: REPO,
      env: makeEnv(),
      run: runSignal,
      exists: () => true,
    })).toThrow(/wrangler failed \(signal SIGTERM\)/)
  })

  it('rejects invalid Wrangler environment names supplied via environment variables', () => {
    const run = vi.fn()
    for (const envName of ['WRENYARD_CLOUDFLARE_ENV', 'CLOUDFLARE_ENV']) {
      expect(() => deployWebCloudflare(['--dry-run'], {
        cwd: REPO,
        env: makeEnv({ [envName]: 'staging & calc.exe' }),
        run,
        exists: (target: string) => target === CONFIG_PATH,
      })).toThrow(/Invalid Wrangler environment name/)
    }
    expect(run).not.toHaveBeenCalled()
  })

  it('never passes shell: true on Windows and prefers local node entrypoints when present', () => {
    const localWranglerJs = join(REPO, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
    const localPnpmCjs = join(REPO, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
    const existing = new Set<string>([CONFIG_PATH, DEFAULT_ASSETS, localWranglerJs, localPnpmCjs])
    const run = vi.fn().mockReturnValue({ status: 0 })

    const result = deployWebCloudflare(['--env', 'prod_v1.2'], {
      cwd: REPO,
      env: makeEnv(),
      run,
      exists: (target: string) => existing.has(target),
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
    })

    expect(result.status).toBe('deployed')
    expect(run).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenNthCalledWith(
      1,
      'C:\\Program Files\\nodejs\\node.exe',
      [localPnpmCjs, '--filter', '@wrenyard/web', 'run', 'build:web'],
      expect.objectContaining({ shell: false, windowsHide: true }),
    )
    expect(run).toHaveBeenNthCalledWith(
      2,
      'C:\\Program Files\\nodejs\\node.exe',
      [localWranglerJs, 'deploy', '--config', CONFIG_PATH, '--assets', DEFAULT_ASSETS, '--env', 'prod_v1.2'],
      expect.objectContaining({ shell: false, windowsHide: true }),
    )
  })

  it('resolves global Windows wrangler.cmd to its sibling JS entrypoint without shell: true', () => {
    const npmBinDir = resolve(REPO, 'global-npm')
    const wranglerCmd = join(npmBinDir, 'wrangler.cmd')
    const wranglerJs = join(npmBinDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
    const existing = new Set<string>([CONFIG_PATH, DEFAULT_ASSETS, wranglerCmd, wranglerJs])
    const run = vi.fn().mockReturnValue({ status: 0 })

    deployWebCloudflare(['--skip-build', '--env', 'staging'], {
      cwd: REPO,
      env: makeEnv({ PATH: npmBinDir }),
      run,
      exists: (target: string) => existing.has(target),
      platform: 'win32',
      execPath: 'node.exe',
    })

    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(
      'node.exe',
      [wranglerJs, 'deploy', '--config', CONFIG_PATH, '--assets', DEFAULT_ASSETS, '--env', 'staging'],
      expect.objectContaining({ shell: false, windowsHide: true }),
    )
  })

  it('invokes standalone Windows .cmd shims via ComSpec without shell: true and rejects unsafe metacharacters', () => {
    const shimDir = resolve(REPO, 'shims')
    const wranglerCmd = join(shimDir, 'wrangler.cmd')
    const existing = new Set<string>([CONFIG_PATH, DEFAULT_ASSETS, wranglerCmd])
    const run = vi.fn().mockReturnValue({ status: 0 })

    deployWebCloudflare(['--skip-build', '--env', 'production'], {
      cwd: REPO,
      env: makeEnv({ PATH: shimDir, ComSpec: 'C:\\Windows\\System32\\cmd.exe' }),
      run,
      exists: (target: string) => existing.has(target),
      platform: 'win32',
    })

    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', `"${wranglerCmd} deploy --config ${CONFIG_PATH} --assets ${DEFAULT_ASSETS} --env production"`],
      expect.objectContaining({ shell: false, windowsVerbatimArguments: true, windowsHide: true }),
    )

    const unsafeAssets = resolve(REPO, 'out&calc')
    const runUnsafe = vi.fn()
    expect(() => deployWebCloudflare(['--skip-build', '--assets-dir', 'out&calc'], {
      cwd: REPO,
      env: makeEnv({ PATH: shimDir }),
      run: runUnsafe,
      exists: (target: string) => target === CONFIG_PATH || target === unsafeAssets || target === wranglerCmd,
      platform: 'win32',
    })).toThrow(/unsafe Windows shell characters/)
    expect(runUnsafe).not.toHaveBeenCalled()
  })
})
