#!/usr/bin/env node
// Build the Wrenyard Web App and deploy it to Cloudflare Workers Static Assets.
// All machine-specific settings (wrangler config path, output directory,
// environment, credentials) are provided via CLI flags or environment variables.

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { REPO_ROOT } from './release-context.mjs';

const DEFAULT_ASSETS_SUBDIR = join('apps', 'web', 'out', 'web');
const DEFAULT_WRANGLER_BIN = 'wrangler';
const WRANGLER_ENV_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const BARE_BINARY_NAME_RE = /^[A-Za-z0-9._-]+$/u;
const CONTROL_CHAR_RE = /[\0\r\n]/u;
const WINDOWS_CMD_UNSAFE_RE = /[\0\r\n"&|<>^%!]/u;
const WINDOWS_CMD_EXTS = new Set(['.cmd', '.bat']);
const WINDOWS_NODE_ENTRYPOINTS = Object.freeze({
  pnpm: ['pnpm', 'bin', 'pnpm.cjs'],
  wrangler: ['wrangler', 'bin', 'wrangler.js'],
});

const USAGE = `Usage: node tools/release/deploy-web-cloudflare.mjs [options]

Options:
  -c, --config <path>       Path to wrangler config file (or WRENYARD_CLOUDFLARE_CONFIG / WRANGLER_CONFIG)
      --assets-dir <path>   Built Web static assets directory (default: apps/web/out/web)
      --out-dir <path>      Alias for --assets-dir
      --account-id <id>     Optional Cloudflare account ID (or CLOUDFLARE_ACCOUNT_ID)
      --env <name>          Optional Wrangler environment name (or WRENYARD_CLOUDFLARE_ENV)
      --wrangler-bin <bin>  Wrangler executable name or path (default: wrangler)
      --skip-build          Skip running the Web build before deploy
      --dry-run             Validate options and print the JSON execution plan without deploying
  -h, --help                Show this help message

Required environment variables:
  CLOUDFLARE_API_TOKEN      Cloudflare API token with Workers deploy permission`;

export class CloudflareDeployError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CloudflareDeployError';
  }
}

function firstEnv(env, names) {
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return undefined;
}

function requireNonEmptyOption(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CloudflareDeployError(`${label} must be non-empty when provided`);
  }
  return value.trim();
}

function validateWranglerEnv(value) {
  const trimmed = requireNonEmptyOption(value, 'Wrangler environment');
  if (!WRANGLER_ENV_RE.test(trimmed)) {
    throw new CloudflareDeployError(
      `Invalid Wrangler environment name "${trimmed}": must start with an alphanumeric character and contain only letters, digits, ".", "_" or "-"`,
    );
  }
  return trimmed;
}

function validateWranglerBin(value) {
  const trimmed = requireNonEmptyOption(value, 'Wrangler binary');
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new CloudflareDeployError('Invalid Wrangler binary: control characters are not allowed');
  }
  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  if (!hasSeparator && !BARE_BINARY_NAME_RE.test(trimmed)) {
    throw new CloudflareDeployError(
      `Invalid Wrangler binary "${trimmed}": bare command names must contain only letters, digits, ".", "_" or "-"`,
    );
  }
  return trimmed;
}

function parseDeployArgs(args) {
  const sanitized = args.filter((arg) => arg !== '--');
  let parsed;
  try {
    parsed = parseArgs({
      args: sanitized,
      allowPositionals: true,
      options: {
        config: { type: 'string', short: 'c' },
        'assets-dir': { type: 'string' },
        'out-dir': { type: 'string' },
        'account-id': { type: 'string' },
        env: { type: 'string' },
        'wrangler-bin': { type: 'string' },
        'skip-build': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new CloudflareDeployError(error instanceof Error ? error.message : String(error));
  }
  if (parsed.positionals.length > 0) {
    throw new CloudflareDeployError(`Unexpected positional argument: ${parsed.positionals[0]}`);
  }
  return parsed.values;
}

function checkedRun(run, command, args, options, label = command) {
  const result = run(command, args, options);
  if (result?.error) throw result.error;
  if (!result || result.status !== 0) {
    const detail = result?.signal ? `signal ${result.signal}` : `exit ${result?.status ?? 'unknown'}`;
    throw new CloudflareDeployError(`${label} failed (${detail})`);
  }
  return result;
}

function stripWindowsExt(command) {
  return command.replace(/\.(?:cmd|bat|exe|com)$/iu, '').toLowerCase();
}

function findNodeEntrypoint(baseDir, commandName, checkFile) {
  const rel = WINDOWS_NODE_ENTRYPOINTS[commandName];
  if (!rel) return null;
  const candidate = join(baseDir, 'node_modules', ...rel);
  return checkFile(candidate) ? candidate : null;
}

function findOnWindowsPath(command, env, checkFile) {
  const rawPath = env.PATH ?? env.Path ?? '';
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return null;
  const dirs = rawPath
    .split(';')
    .map((entry) => entry.trim().replace(/^"+|"+$/gu, ''))
    .filter(Boolean);
  const hasExt = extname(command) !== '';
  const candidates = hasExt
    ? [command]
    : [`${command}.exe`, `${command}.com`, `${command}.cmd`, `${command}.bat`, command];
  for (const dir of dirs) {
    for (const name of candidates) {
      const fullPath = join(dir, name);
      if (checkFile(fullPath)) return fullPath;
    }
  }
  return null;
}

function quoteWindowsCmdToken(token, label) {
  if (WINDOWS_CMD_UNSAFE_RE.test(token)) {
    throw new CloudflareDeployError(
      `Refusing to pass unsafe Windows shell characters in ${label}: ${token}`,
    );
  }
  return /\s/u.test(token) ? `"${token}"` : token;
}

function resolveStepInvocation(
  command,
  args,
  { cwd, env, checkFile, platform = process.platform, execPath = process.execPath },
) {
  const baseOptions = {
    cwd,
    env,
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
  };
  if (platform !== 'win32') {
    return { command, args, options: baseOptions };
  }

  const hasSeparator = command.includes('/') || command.includes('\\');
  const commandKey = stripWindowsExt(command);

  if (!hasSeparator) {
    const localEntry = findNodeEntrypoint(cwd, commandKey, checkFile)
      ?? (cwd !== REPO_ROOT ? findNodeEntrypoint(REPO_ROOT, commandKey, checkFile) : null);
    if (localEntry) {
      return { command: execPath, args: [localEntry, ...args], options: baseOptions };
    }
  }

  const resolvedPath = hasSeparator
    ? (checkFile(command) ? command : null)
    : findOnWindowsPath(command, env, checkFile);

  if (resolvedPath) {
    const ext = extname(resolvedPath).toLowerCase();
    if (WINDOWS_CMD_EXTS.has(ext)) {
      const siblingEntry = findNodeEntrypoint(dirname(resolvedPath), commandKey, checkFile);
      if (siblingEntry) {
        return { command: execPath, args: [siblingEntry, ...args], options: baseOptions };
      }
      const cmdLine = [
        quoteWindowsCmdToken(resolvedPath, 'command'),
        ...args.map((arg, index) => quoteWindowsCmdToken(arg, `argument #${index + 1}`)),
      ].join(' ');
      const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
      return {
        command: comspec,
        args: ['/d', '/s', '/c', `"${cmdLine}"`],
        options: { ...baseOptions, windowsVerbatimArguments: true },
      };
    }
    return { command: resolvedPath, args, options: baseOptions };
  }

  return { command, args, options: baseOptions };
}

export function resolveCloudflareDeployPlan(
  args = [],
  {
    cwd = REPO_ROOT,
    env = process.env,
    exists = existsSync,
    isFile,
  } = {},
) {
  const values = parseDeployArgs(args);
  const checkFile = isFile ?? ((target) => exists(target) && (exists === existsSync ? statSync(target).isFile() : true));

  const rawConfig = values.config !== undefined
    ? requireNonEmptyOption(values.config, 'Wrangler config path')
    : firstEnv(env, ['WRENYARD_CLOUDFLARE_CONFIG', 'CLOUDFLARE_WRANGLER_CONFIG', 'WRANGLER_CONFIG']);
  const configPath = rawConfig ? resolve(cwd, rawConfig) : null;
  if (configPath && !checkFile(configPath)) {
    throw new CloudflareDeployError(`Wrangler config file not found: ${configPath}`);
  }

  if (
    values['assets-dir'] !== undefined
    && values['out-dir'] !== undefined
    && values['assets-dir'] !== values['out-dir']
  ) {
    throw new CloudflareDeployError('Specify either --assets-dir or --out-dir, not both');
  }
  const cliAssetsDir = values['assets-dir'] ?? values['out-dir'];
  const rawAssetsDir = cliAssetsDir !== undefined
    ? requireNonEmptyOption(cliAssetsDir, 'Assets directory')
    : (firstEnv(env, ['WRENYARD_WEB_ASSETS_DIR', 'CLOUDFLARE_WEB_ASSETS_DIR']) ?? DEFAULT_ASSETS_SUBDIR);
  const assetsDir = resolve(cwd, rawAssetsDir);

  const accountId = values['account-id'] !== undefined
    ? requireNonEmptyOption(values['account-id'], 'Cloudflare account ID')
    : (firstEnv(env, ['CLOUDFLARE_ACCOUNT_ID']) ?? null);

  const rawWranglerEnv = values.env !== undefined
    ? requireNonEmptyOption(values.env, 'Wrangler environment')
    : (firstEnv(env, ['WRENYARD_CLOUDFLARE_ENV', 'CLOUDFLARE_ENV']) ?? null);
  const wranglerEnv = rawWranglerEnv !== null ? validateWranglerEnv(rawWranglerEnv) : null;

  const rawWranglerBin = values['wrangler-bin'] !== undefined
    ? requireNonEmptyOption(values['wrangler-bin'], 'Wrangler binary')
    : (firstEnv(env, ['WRENYARD_WRANGLER_BIN', 'WRANGLER_BIN']) ?? DEFAULT_WRANGLER_BIN);
  const wranglerBin = validateWranglerBin(rawWranglerBin);

  const apiToken = firstEnv(env, ['CLOUDFLARE_API_TOKEN']) ?? null;
  const skipBuild = Boolean(values['skip-build']);
  const dryRun = Boolean(values['dry-run']);

  const missing = [];
  if (!configPath) missing.push('wrangler_config');
  if (!apiToken) missing.push('CLOUDFLARE_API_TOKEN');

  if (!dryRun) {
    if (!configPath) {
      throw new CloudflareDeployError(
        'Missing Wrangler config path: pass --config <path> or set WRENYARD_CLOUDFLARE_CONFIG',
      );
    }
    if (!apiToken) {
      throw new CloudflareDeployError('Missing Cloudflare API token: set CLOUDFLARE_API_TOKEN');
    }
  }

  const steps = [];
  if (!skipBuild) {
    steps.push({
      name: 'build',
      command: 'pnpm',
      args: ['--filter', '@wrenyard/web', 'run', 'build:web'],
      cwd,
    });
  }
  steps.push({
    name: 'deploy',
    command: wranglerBin,
    args: [
      'deploy',
      '--config',
      configPath ?? '<WRENYARD_CLOUDFLARE_CONFIG>',
      '--assets',
      assetsDir,
      ...(wranglerEnv ? ['--env', wranglerEnv] : []),
    ],
    cwd,
  });

  return {
    cwd,
    configPath,
    assetsDir,
    skipBuild,
    dryRun,
    ready: missing.length === 0,
    missing,
    wranglerEnv,
    wranglerBin,
    apiToken,
    accountId,
    steps,
  };
}

function publicPlan(status, plan) {
  return {
    status,
    ready: plan.ready,
    missing: plan.missing,
    cwd: plan.cwd,
    configPath: plan.configPath,
    assetsDir: plan.assetsDir,
    skipBuild: plan.skipBuild,
    wranglerEnv: plan.wranglerEnv,
    credentials: {
      apiTokenConfigured: Boolean(plan.apiToken),
      accountIdConfigured: Boolean(plan.accountId),
    },
    steps: plan.steps,
  };
}

export function deployWebCloudflare(
  args = [],
  {
    cwd = REPO_ROOT,
    env = process.env,
    run = spawnSync,
    exists = existsSync,
    isFile,
    isDirectory,
    platform = process.platform,
    execPath = process.execPath,
  } = {},
) {
  const plan = resolveCloudflareDeployPlan(args, { cwd, env, exists, isFile });
  if (plan.dryRun) {
    return publicPlan('dry_run', plan);
  }

  const checkFile = isFile ?? ((target) => exists(target) && (exists === existsSync ? statSync(target).isFile() : true));
  const checkDirectory = isDirectory
    ?? ((target) => exists(target) && (exists === existsSync ? statSync(target).isDirectory() : true));

  for (const step of plan.steps) {
    if (step.name === 'build') {
      const invocation = resolveStepInvocation(step.command, step.args, {
        cwd: step.cwd,
        env,
        checkFile,
        platform,
        execPath,
      });
      checkedRun(run, invocation.command, invocation.args, invocation.options, step.command);
      continue;
    }

    if (!checkDirectory(plan.assetsDir)) {
      throw new CloudflareDeployError(`Built Web assets directory not found: ${plan.assetsDir}`);
    }

    const deployEnv = {
      ...env,
      CLOUDFLARE_API_TOKEN: plan.apiToken,
      ...(plan.accountId ? { CLOUDFLARE_ACCOUNT_ID: plan.accountId } : {}),
    };
    const invocation = resolveStepInvocation(step.command, step.args, {
      cwd: step.cwd,
      env: deployEnv,
      checkFile,
      platform,
      execPath,
    });
    checkedRun(run, invocation.command, invocation.args, invocation.options, step.command);
  }

  return publicPlan('deployed', plan);
}

function main(argv) {
  const sanitized = argv.filter((arg) => arg !== '--');
  if (sanitized.includes('--help') || sanitized.includes('-h')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const result = deployWebCloudflare(argv);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[deploy-web-cloudflare] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
