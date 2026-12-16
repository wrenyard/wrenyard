#!/usr/bin/env node
// Affected-package CI runner. Runs lint and check, then the spec tests (unit and
// contract) of the changed workspace packages and of every package that depends on
// them. The e2e tests start real processes and run only with --e2e; the nightly
// release in tools/publish-main.mjs runs them in full.
//
// Start it with `pnpm run ci` or `node tools/ci.mjs`. Never use the bare `pnpm ci`:
// that is a pnpm builtin which deletes node_modules, reinstalls, and runs no tests.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, globSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = `Usage: pnpm run ci [--all] [--base <ref>] [--e2e] [--dry-run]

  --all         test every workspace package and the root suite
  --base <ref>  compare HEAD with <ref> instead of the detected base
  --e2e         also run the e2e tests (real processes) of the same packages
  --dry-run     print the plan and run nothing`;

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies'];

// Root files that can change the result of any package.
const GLOBAL_PATTERNS = [
  /^package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /^tsconfig[^/]*\.json$/,
  /^vitest[^/]*\.ts$/,
  /^biome\.json$/,
  /^\.oxlintrc\.json$/,
  /^tools\//,
  /^\.github\//,
];

const DOCS_PATTERNS = [/^docs\//, /^[^/]+\.md$/];

/** Reads the globs of the `packages:` block in pnpm-workspace.yaml. */
export function parseWorkspaceGlobs(yaml) {
  const block = /^packages:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))+)/m.exec(yaml)?.[1] ?? '';
  return [...block.matchAll(/^[ \t]+-[ \t]*["']?([^"'\s]+)/gm)].map((match) => match[1]);
}

/** Reads the manifest of every workspace package below `root`. */
export function discoverPackages(root) {
  const globs = parseWorkspaceGlobs(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'));
  const files = globs.flatMap((glob) => globSync(`${glob}/package.json`, { cwd: root }));
  const packages = [...new Set(files)].map((file) => ({
    dir: dirname(file).replaceAll('\\', '/'),
    manifest: JSON.parse(readFileSync(join(root, file), 'utf8')),
  }));
  if (packages.length === 0) throw new Error('no workspace packages found in pnpm-workspace.yaml');
  return packages;
}

/**
 * Builds the workspace graph, keyed by package directory.
 * `dependents` holds the packages that directly depend on each package.
 */
export function buildPackageGraph(packages) {
  const graph = new Map();
  const dirByName = new Map();
  for (const { dir, manifest } of packages) {
    graph.set(dir, { name: manifest.name, dependents: new Set() });
    dirByName.set(manifest.name, dir);
  }
  for (const { dir, manifest } of packages) {
    for (const field of DEPENDENCY_FIELDS) {
      for (const name of Object.keys(manifest[field] ?? {})) {
        const dependency = dirByName.get(name);
        if (dependency !== undefined && dependency !== dir) graph.get(dependency).dependents.add(dir);
      }
    }
  }
  return graph;
}

/** Returns the directory of the package that owns `file`, or `root`. */
export function ownerOf(graph, file) {
  let owner = 'root';
  for (const dir of graph.keys()) {
    if (file.startsWith(`${dir}/`) && (owner === 'root' || dir.length > owner.length)) owner = dir;
  }
  return owner;
}

/**
 * Classifies the changed files that no package owns:
 * `none`, `docs` (no effect on tests), or `all` (every package can be affected).
 * An unknown root file gives `all`, so that a new kind of file never skips tests.
 */
export function classifyRootChanges(files) {
  if (files.length === 0) return { kind: 'none' };
  const isGlobal = (file) => GLOBAL_PATTERNS.some((pattern) => pattern.test(file));
  const isDocs = (file) => DOCS_PATTERNS.some((pattern) => pattern.test(file));
  const config = files.find(isGlobal);
  if (config) return { kind: 'all', reason: `global config changed: ${config}` };
  const other = files.find((file) => !isDocs(file));
  if (other) return { kind: 'all', reason: `root file outside every package changed: ${other}` };
  return { kind: 'docs' };
}

/** Adds every direct and transitive dependent to the given package directories. */
export function withDependents(graph, dirs) {
  const affected = new Set(dirs);
  // A Set iterates over entries that are added during the loop.
  for (const dir of affected) {
    for (const dependent of graph.get(dir).dependents) affected.add(dependent);
  }
  return [...affected].sort();
}

/** Decides which packages to test: mode `all`, `affected`, or `docs`. */
export function resolveAffectedPackages(graph, changedFiles, { all = false } = {}) {
  const everything = (reason) => ({ mode: 'all', reason, packages: [...graph.keys()].sort() });
  if (all) return everything('--all');
  if (changedFiles.length === 0) return everything('no changed files');

  const owners = changedFiles.map((file) => ownerOf(graph, file));
  const root = classifyRootChanges(changedFiles.filter((_, index) => owners[index] === 'root'));
  if (root.kind === 'all') return everything(root.reason);

  const changed = owners.filter((owner) => owner !== 'root');
  if (changed.length === 0) return { mode: 'docs', reason: 'docs-only change', packages: [] };
  return { mode: 'affected', reason: 'changed packages and their dependents', packages: withDependents(graph, changed) };
}

/**
 * Lists the stages to run, in order. The first failure stops the run.
 * The e2e tests start real processes and run only when `e2e` is set.
 */
export function planStages({ mode, packages }, { e2e = false } = {}) {
  const stages = [
    { name: 'lint', args: ['lint'] },
    { name: 'check', args: ['check'] },
  ];
  if (mode === 'docs') return stages;
  // No filter also selects the root suites in tests/spec and tools. The trailing
  // slash keeps packages/session/session from matching packages/session/session-jsonl.
  const filters = mode === 'all' ? [] : packages.map((dir) => `${dir}/`);
  stages.push({ name: 'test', args: ['test', ...filters] });
  if (e2e) stages.push({ name: 'test:e2e', args: ['test:e2e', ...filters] });
  return stages;
}

/** Returns the paths in `git status --porcelain -z --no-renames` output. */
export function parseStatus(output) {
  return output.split('\0').filter(Boolean).map((entry) => entry.slice(3));
}

/**
 * Selects the commit to compare HEAD with. `git(args)` returns trimmed output, or
 * null when the command fails. A null base means that only the working tree counts.
 */
export function detectBase(git, override) {
  if (override !== undefined) {
    const base = git(['merge-base', override, 'HEAD']);
    if (!base) throw new Error(`--base ${override}: no common commit with HEAD`);
    return { ref: override, base };
  }
  const head = git(['rev-parse', 'HEAD']);
  for (const ref of ['rsi', 'origin/rsi']) {
    const base = git(['merge-base', ref, 'HEAD']);
    if (base && base !== head) return { ref, base };
  }
  return { ref: null, base: null };
}

function detectChanges(root, override) {
  const run = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const tryGit = (args) => {
    try {
      return run(args).trim();
    } catch {
      return null;
    }
  };
  const { ref, base } = detectBase(tryGit, override);
  // Without rename detection, a moved file counts for its old and its new package.
  const committed = base ? run(['diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`]).split('\0').filter(Boolean) : [];
  const dirty = parseStatus(run(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']));
  // A symlinked node_modules does not match the `node_modules/` ignore rule.
  const files = [...new Set([...committed, ...dirty])].filter((file) => !/(^|\/)node_modules(\/|$)/.test(file)).sort();
  return { ref, base, files };
}

function printPlan({ dryRun, e2e, changes, plan, graph, stages }) {
  console.log(`[ci] mode: ${plan.mode} (${plan.reason})${dryRun ? ' [dry run]' : ''}`);
  console.log(`[ci] base: ${changes.base ? `${changes.ref} (${changes.base.slice(0, 8)})` : 'none, working tree only'}`);
  console.log(`[ci] changed files: ${changes.files.length}`);
  if (dryRun) for (const file of changes.files) console.log(`[ci]   ${file}`);
  console.log(`[ci] affected packages: ${plan.packages.length} of ${graph.size}`);
  for (const dir of plan.packages) console.log(`[ci]   ${dir} (${graph.get(dir).name})`);
  if (plan.mode === 'docs') console.log('[ci] docs-only change, skipping package tests');
  if (plan.mode === 'affected') console.log('[ci] root suite tests/spec runs only in mode all');
  if (plan.mode !== 'docs' && !e2e) console.log('[ci] e2e tests skipped; pass --e2e to run them');
  if (dryRun) {
    console.log('[ci] planned commands:');
    for (const stage of stages) console.log(`[ci]   pnpm ${stage.args.join(' ')}`);
  }
}

function runStages(root, stages) {
  const timings = [];
  let exitCode = 0;
  for (const { name, args } of stages) {
    console.log(`\n[ci] > pnpm ${args.join(' ')}`);
    const started = performance.now();
    const result = spawnSync('pnpm', args, {
      cwd: root,
      stdio: 'inherit',
      // pnpm is a .cmd shim on Windows, which only a shell can start.
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    const passed = !result.error && result.status === 0;
    timings.push({ name, passed, seconds: (performance.now() - started) / 1000 });
    if (!passed) {
      console.error(`[ci] ${name} failed: ${result.error?.message ?? result.signal ?? `exit ${result.status}`}`);
      exitCode = result.status || 1;
      break;
    }
  }

  console.log('\n[ci] summary');
  for (const { name, passed, seconds } of timings) {
    console.log(`[ci]   ${passed ? 'ok  ' : 'FAIL'} ${name.padEnd(8)} ${seconds.toFixed(1)}s`);
  }
  for (const { name } of stages.slice(timings.length)) console.log(`[ci]   skip ${name}`);
  console.log(`[ci]   total ${timings.reduce((sum, timing) => sum + timing.seconds, 0).toFixed(1)}s`);
  return exitCode;
}

function main(argv) {
  let options;
  try {
    options = parseArgs({
      args: argv.filter((arg) => arg !== '--'),
      options: {
        all: { type: 'boolean', default: false },
        base: { type: 'string' },
        e2e: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }).values;
  } catch (error) {
    console.error(`[ci] ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const graph = buildPackageGraph(discoverPackages(root));
  const changes = detectChanges(root, options.base);
  const plan = resolveAffectedPackages(graph, changes.files, { all: options.all });
  const stages = planStages(plan, { e2e: options.e2e });
  printPlan({ dryRun: options['dry-run'], e2e: options.e2e, changes, plan, graph, stages });
  return options['dry-run'] ? 0 : runStages(root, stages);
}

// Compare real paths: on macOS, /tmp is a symlink to /private/tmp.
const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`[ci] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
