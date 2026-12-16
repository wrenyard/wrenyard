#!/usr/bin/env node
// Independent native release targets. Each owns its staging and output directory.

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { entryFor } from './platform.mjs';
import { packageVersion, releaseTagFromEnv, validateNativeTarget, validateReleaseTag } from './release-context.mjs';
import { scanText } from '../check-secrets.mjs';

const RELEASE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(RELEASE_DIR, '..', '..');
const PACK_DIR = path.join(ROOT, '.artifacts', 'pack');
const PI_PACKAGE_NAMES = ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent'];
const OUTPUT_DIR = path.join(ROOT, 'release');
// Keep <resources>\wrenyard\** under 240 chars on Windows without LongPathsEnabled.
const MAX_SUITE_RELATIVE_PATH = 180;

function run(command, args, options = {}) {
  console.log(`[pack] $ ${command} ${args.join(' ')}`);
  if (process.platform === 'win32' && command === 'pnpm') {
    // Run the workspace's pnpm directly so native builds work with either a .cmd shim or a standalone pnpm.
    args = [path.join(ROOT, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'), ...args];
    command = process.execPath;
  }
  const windowsPackageManager = process.platform === 'win32' && command === 'npm';
  // `replaceEnv` starts from the supplied env alone; the default merge would
  // re-add inherited process.env keys the caller deliberately deleted.
  const env = options.replaceEnv ? { ...(options.env ?? {}) } : { ...process.env, ...(options.env ?? {}) };
  for (const key of options.unsetEnv ?? []) delete env[key];
  const result = spawnSync(windowsPackageManager ? `${command}.cmd` : command, args, {
    cwd: options.cwd ?? ROOT, env, encoding: 'utf8', shell: windowsPackageManager,
    timeout: options.timeoutMs ?? 0, maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.split(/\r?\n/u).map((line) => line.trim()).join('\n').trim().slice(-16000);
    throw new Error(`${command} exited ${result.status}${detail ? `\n${detail}` : ''}`);
  }
  return result.stdout ?? '';
}
// Best-effort git query; returns undefined when git is unavailable or fails.
function gitStdout(args) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  if (result.error || result.status !== 0) return undefined;
  return result.stdout ?? '';
}
// A real tag at HEAD must be v<root version>. A prior release's tag (whose
// committed manifest version differs from the working-tree version, the state
// while release.mjs packs before committing a bump) is not authoritative.
function validateHeadTag(version) {
  const names = (gitStdout(['tag', '--points-at', 'HEAD']) ?? '').split('\n').map((name) => name.trim()).filter(Boolean);
  for (const name of names) {
    const manifest = gitStdout(['show', `${name}:package.json`]);
    if (manifest === undefined) continue;
    let committed;
    try { committed = JSON.parse(manifest).version; } catch { continue; }
    if (committed !== version) continue;
    validateReleaseTag(name, version);
  }
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const ensureDir = (dir) => fs.mkdirSync(dir, { recursive: true });
function copyFile(source, destination, mode) {
  ensureDir(path.dirname(destination));
  fs.copyFileSync(source, destination);
  if (mode !== undefined) fs.chmodSync(destination, mode);
}
// Nearest `node_modules/<name>` visible from `fromDir`, following Node's lookup.
function findPackageDir(name, fromDir) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', ...name.split('/'));
    if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
    if (path.dirname(dir) === dir) return undefined;
  }
}
// Copies the production dependency closure of `roots` out of the build host's
// installed tree into `nodeModules`, hoisted where versions agree and nested
// where they differ. Installed native binaries are copied as built.
export function copyDependencyClosure(roots, nodeModules) {
  const hoistedVersions = new Map();
  const copyPackage = (source, target) => fs.cpSync(source, target, {
    recursive: true, force: true, dereference: true,
    filter: (entry) => {
      const name = path.basename(entry);
      if (name === 'node_modules' || name === '.bin') return false;
      return path.dirname(entry) !== source || !['test', 'tests', '__tests__'].includes(name);
    },
  });
  const visit = (name, fromDir, parentModules, optional) => {
    const source = findPackageDir(name, fromDir);
    if (!source) {
      if (optional) return;
      throw new Error(`cannot resolve ${name} from ${fromDir}`);
    }
    const { version, dependencies = {}, optionalDependencies = {} } = readJson(path.join(source, 'package.json'));
    const hoisted = hoistedVersions.get(name);
    if (hoisted === version) return;
    const target = path.join(hoisted === undefined ? nodeModules : parentModules, ...name.split('/'));
    if (fs.existsSync(target)) return;
    if (hoisted === undefined) hoistedVersions.set(name, version);
    copyPackage(source, target);
    const childModules = hoisted === undefined ? nodeModules : path.join(target, 'node_modules');
    for (const dependency of Object.keys(dependencies)) visit(dependency, source, childModules, false);
    for (const dependency of Object.keys(optionalDependencies)) visit(dependency, source, childModules, true);
  };
  for (const [name, fromDir] of roots) visit(name, fromDir, nodeModules, false);
}
// Every installed package directory under `nodeModules`, nested ones included.
function installedPackageDirs(nodeModules) {
  const dirs = [];
  const walk = (modules) => {
    if (!fs.existsSync(modules)) return;
    for (const entry of fs.readdirSync(modules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(modules, entry.name);
      const packages = entry.name.startsWith('@')
        ? fs.readdirSync(dir, { withFileTypes: true }).filter((child) => child.isDirectory()).map((child) => path.join(dir, child.name))
        : [dir];
      for (const pkg of packages) {
        dirs.push(pkg);
        walk(path.join(pkg, 'node_modules'));
      }
    }
  };
  walk(nodeModules);
  return dirs;
}
// Dependency source maps and type declarations are never loaded at runtime.
const DEPENDENCY_DEV_ONLY_FILE = /\.(?:map|d\.[cm]?ts)$/u;
function pruneDependencyDevFiles(root) {
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && DEPENDENCY_DEV_ONLY_FILE.test(entry.name)) fs.rmSync(file);
    }
  };
  walk(root);
}
// Native packages keep their compiled binary and JS entry only: no C/C++
// sources, intermediate build output or other platforms' prebuilds.
function pruneNativePackages(nodeModules) {
  const platformDir = `${process.platform}-${process.arch}`;
  const removeExcept = (dir, keep) => {
    if (!fs.existsSync(dir)) return;
    for (const child of fs.readdirSync(dir)) if (!keep(child)) fs.rmSync(path.join(dir, child), { recursive: true, force: true });
  };
  for (const pkg of installedPackageDirs(nodeModules)) {
    if (!fs.existsSync(path.join(pkg, 'binding.gyp'))) continue;
    for (const name of ['deps', 'src', 'third_party', 'scripts']) fs.rmSync(path.join(pkg, name), { recursive: true, force: true });
    removeExcept(path.join(pkg, 'build'), (child) => child === 'Release');
    removeExcept(path.join(pkg, 'build', 'Release'), (child) => child.endsWith('.node'));
    removeExcept(path.join(pkg, 'prebuilds'), (child) => child === platformDir || child === `${platformDir}.node`);
  }
}
// Resolve the pinned Node runtime from the root `node` dependency, not execPath.
function pinnedNodeBinary() {
  const require = createRequire(import.meta.url);
  const manifestFile = require.resolve('node/package.json');
  const bin = readJson(manifestFile).bin ?? {};
  const relative = (process.platform === 'win32' ? (bin['node.exe'] ?? bin.node) : bin.node) ?? Object.values(bin)[0];
  if (!relative) throw new Error('root node package declares no binary in package.json bin');
  return path.join(path.dirname(manifestFile), relative);
}
function walkRelativeFiles(root, visit) {
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) visit(path.relative(root, file).split(path.sep).join('/'));
    }
  };
  walk(root);
}
// The win32 payload must contain zero symlinks.
export function assertNoSymlinks(root, label) {
  const violations = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) violations.push(path.relative(root, file));
      else if (entry.isDirectory()) walk(file);
    }
  };
  walk(root);
  if (violations.length > 0) throw new Error(`${label} tree contains symlinks:\n${violations.join('\n')}`);
}
// contracts/versions.json is the suite root marker and must appear exactly once.
export function assertSingleSuiteMarker(root) {
  const markers = [];
  walkRelativeFiles(root, (rel) => { if (rel.endsWith('contracts/versions.json')) markers.push(rel); });
  if (markers.length !== 1 || markers[0] !== 'contracts/versions.json') {
    throw new Error(`suite must contain exactly one contracts/versions.json, found: ${markers.join(', ') || 'none'}`);
  }
}
// Enforce the Windows path budget; the failure reports the measured maximum.
export function assertSuitePathLengths(root, limit = MAX_SUITE_RELATIVE_PATH) {
  const violations = [];
  let max = 0;
  let maxPath = '';
  walkRelativeFiles(root, (rel) => {
    if (rel.length > max) [max, maxPath] = [rel.length, rel];
    if (rel.length > limit) violations.push(`${rel.length}: ${rel}`);
  });
  if (violations.length > 0) throw new Error(`suite relative path exceeds ${limit} characters (max ${max}: ${maxPath}):\n${violations.slice(0, 10).join('\n')}`);
  return { max, maxPath };
}
const FORBIDDEN_PAYLOAD_NAMES = new Set(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.npmrc', '.yarnrc', '.yarnrc.yml', '.netrc', '.pgpass', '.git-credentials', '.htpasswd']);
const FORBIDDEN_PAYLOAD_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.ppk', '.asc', '.db', '.sqlite', '.sqlite3', '.log']);
const FORBIDDEN_PAYLOAD_DIRS = new Set(['.git', '.gnupg', '.ssh', 'agent-workspace']);
const PRIVATE_KEY_BLOCK = /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/u;
// A path is a dependency tree when its last node_modules segment is not @wrenyard.
const isDependencyPath = (segments) => {
  const index = segments.lastIndexOf('node_modules');
  return index >= 0 && segments[index + 1] !== '@wrenyard';
};
// Byte variants (raw, slash/backslash and JSON-escaped) for one path candidate.
function pathByteVariants(candidate) {
  const values = new Set();
  for (const raw of [candidate, path.resolve(candidate)]) {
    for (const value of [raw, raw.replaceAll('\\', '/'), raw.replaceAll('/', '\\'), raw.replaceAll('\\', '\\\\'), raw.replaceAll('/', '\\\\')]) values.add(value);
  }
  return [...values].filter((value) => value.length > 3).map((value) => Buffer.from(value));
}
// Exact build paths are rejected everywhere; developer-home values only in first-party files.
function payloadNeedles(buildTmp, worktree) {
  const collect = (candidates) => {
    const values = new Set();
    for (const candidate of candidates) if (candidate) for (const bytes of pathByteVariants(candidate)) values.add(bytes);
    return [...values];
  };
  return { build: collect([buildTmp, worktree]), home: collect([os.homedir(), process.env.HOME, process.env.USERPROFILE]) };
}
// A checkout root such as `/workspace` is a prefix of source paths like
// `src/workspace.ts` and of identifiers like `workspace/workspaceFolders`.
// Require a path-token boundary on both sides. Single-component roots
// (`/workspace`, `/tmp`) must also be followed by a separator so a real leak
// (`/workspace/apps/...`) still matches while a Unix `/tmp` literal or an
// example `cwd: '/workspace'` does not.
function isPathTokenBoundary(bytes, index) {
  if (index < 0 || index >= bytes.length) return true;
  const c = bytes[index];
  return !((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46 || c === 95);
}
function pathComponentCount(text) {
  return text.replaceAll('\\', '/').replace(/\/+$/u, '').split('/').filter(Boolean).length;
}
function containsPathNeedle(bytes, needle) {
  if (needle.length === 0 || needle.length > bytes.length) return false;
  const requireChild = pathComponentCount(needle.toString('utf8')) <= 1;
  let from = 0;
  while (from <= bytes.length - needle.length) {
    const index = bytes.indexOf(needle, from);
    if (index === -1) return false;
    if (isPathTokenBoundary(bytes, index - 1) && isPathTokenBoundary(bytes, index + needle.length)) {
      if (!requireChild) return true;
      const after = bytes[index + needle.length];
      if (after === 47 || after === 92) return true;
    }
    from = index + 1;
  }
  return false;
}
// Bounded staged-payload gate; it reports only the path and rule, never a value.
export function assertSafeReleasePayload(stage, label, buildTmp, worktree) {
  const root = path.resolve(stage);
  const { build, home } = payloadNeedles(buildTmp, worktree);
  const violations = [];
  const report = (file, rule) => violations.push(`${path.relative(root, file)}: ${rule}`);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const segments = path.relative(root, file).split(path.sep);
      if (entry.isSymbolicLink()) continue;
      if (segments.some((segment) => FORBIDDEN_PAYLOAD_DIRS.has(segment))) { report(file, 'forbidden private/workspace payload directory'); continue; }
      if (entry.isDirectory()) { walk(file); continue; }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      const ext = path.extname(lower);
      const dependency = isDependencyPath(segments);
      if (FORBIDDEN_PAYLOAD_NAMES.has(lower)) { report(file, 'forbidden user credential/config file'); continue; }
      const bytes = fs.readFileSync(file);
      const text = bytes.includes(0) ? null : bytes.toString('utf8');
      const publicCertificate = dependency && ext === '.pem' && text
        && /^\s*-----BEGIN CERTIFICATE-----[\s\S]*-----END CERTIFICATE-----\s*$/.test(text) && !text.includes('PRIVATE KEY');
      if (FORBIDDEN_PAYLOAD_EXTENSIONS.has(ext) && !publicCertificate) { report(file, 'forbidden credential/secret/database/log file'); continue; }
      if (ext === '.map' && !dependency) report(file, 'source map payload forbidden');
      if (build.some((needle) => containsPathNeedle(bytes, needle)) || (!dependency && home.some((needle) => containsPathNeedle(bytes, needle)))) report(file, 'embeds a local developer/home/checkout absolute path');
      if (!text) continue;
      const findings = scanText(text).filter((finding) => !dependency || (finding.detector === 'pem-private-key' && PRIVATE_KEY_BLOCK.test(text)));
      if (findings.length) report(file, `secret signature detected (${[...new Set(findings.map((f) => f.detector))].join(', ')})`);
    }
  };
  walk(root);
  if (violations.length) throw new Error(`unsafe staged ${label} payload:\n${violations.join('\n')}`);
}
// Daemon suite layout: SEA CLI, pinned Node, the daemon bundle tree,
// the suite root marker and legal files. Bootstrap scripts, release-manifest
// and pnpm workspace files are deliberately absent.
function writeStage(stage, version, sea) {
  const { exeSuffix } = entryFor();
  copyFile(sea, path.join(stage, `wrenyard${exeSuffix}`), 0o755);
  copyFile(pinnedNodeBinary(), path.join(stage, 'runtime', `node${exeSuffix}`), 0o755);
  copyFile(path.join(ROOT, 'contracts', 'versions.json'), path.join(stage, 'contracts', 'versions.json'));
  for (const name of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) copyFile(path.join(ROOT, name), path.join(stage, name));
  const commit = gitStdout(['rev-parse', '--verify', 'HEAD'])?.trim();
  if (commit) fs.writeFileSync(path.join(stage, 'SUITE_COMMIT'), `${commit}\n`);
  fs.writeFileSync(path.join(stage, 'SUITE_VERSION'), `${version}\n`);
}
// The installed pi CLI package: WRENYARD_PI_PACKAGE_DIR, a workspace-resolvable
// pi package, or the package behind the `pi` executable on PATH.
function isPiPackageDir(dir) {
  try {
    return PI_PACKAGE_NAMES.includes(readJson(path.join(dir, 'package.json')).name);
  } catch {
    return false;
  }
}
function piOnPath() {
  const names = process.platform === 'win32' ? ['pi.cmd', 'pi.exe', 'pi'] : ['pi'];
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return undefined;
}
function packageDirOf(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (isPiPackageDir(dir)) return dir;
    if (path.dirname(dir) === dir) return undefined;
  }
}
// Windows npm shims are scripts naming the package entry relative to %dp0%.
function packageDirOfShim(shim) {
  const text = fs.readFileSync(shim, 'utf8');
  const match = /node_modules[\\/](@[^\\/"]+[\\/]pi-coding-agent)[\\/]/u.exec(text);
  if (!match) return undefined;
  const dir = path.join(path.dirname(shim), 'node_modules', ...match[1].split(/[\\/]/u));
  return isPiPackageDir(dir) ? fs.realpathSync(dir) : undefined;
}
export function resolvePiPackageDir(env = process.env) {
  const explicit = env.WRENYARD_PI_PACKAGE_DIR?.trim();
  if (explicit) {
    if (!path.isAbsolute(explicit) || !isPiPackageDir(explicit)) throw new Error('WRENYARD_PI_PACKAGE_DIR must be an absolute pi-coding-agent package directory');
    return fs.realpathSync(explicit);
  }
  for (const name of PI_PACKAGE_NAMES) {
    const dir = findPackageDir(name, ROOT);
    if (dir) return dir;
  }
  const shim = piOnPath();
  if (shim) {
    const dir = packageDirOf(fs.realpathSync(shim)) ?? packageDirOfShim(shim);
    if (dir) return dir;
  }
  throw new Error('cannot locate the pi runtime to bundle: install pi-coding-agent or set WRENYARD_PI_PACKAGE_DIR');
}
// Keep only this platform's `<os>-<arch>` prebuilt directories.
function pruneForeignPrebuilds(root) {
  const current = `${process.platform}-${process.arch}`;
  const triplet = /^(?:darwin|linux|win32|freebsd|android)-[a-z0-9]+$/u;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      if (entry.name === 'prebuilds') {
        for (const build of fs.readdirSync(child)) {
          if (triplet.test(build.replace(/\.node$/u, '')) && build.replace(/\.node$/u, '') !== current) fs.rmSync(path.join(child, build), { recursive: true, force: true });
        }
      } else walk(child);
    }
  };
  walk(root);
}
// POSIX launcher: resolves its own location and runs the bundled pi entry on
// the suite's pinned Node runtime staged beside it (<resources>/wrenyard).
function posixPiLauncher(entry) {
  return [
    '#!/bin/sh',
    '# Bundled pi launcher. It runs the bundled pi CLI on the pinned Node runtime',
    '# shipped in the sibling wrenyard/ resources directory.',
    'set -e',
    'bin_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)',
    'pi_root=$(dirname -- "$bin_dir")',
    'node="$pi_root/../wrenyard/runtime/node"',
    'if [ ! -x "$node" ]; then',
    '  echo "pi: bundled Node runtime is missing" >&2',
    '  exit 127',
    'fi',
    `exec "$node" "$pi_root/${entry}" "$@"`,
    '',
  ].join('\n');
}
function windowsPiLauncher(entry) {
  const windowsEntry = entry.replaceAll('/', '\\');
  return [
    '@echo off',
    'rem Bundled pi launcher on the pinned Node runtime in the sibling wrenyard resources.',
    'setlocal',
    'set "NODE_EXE=%~dp0..\\..\\wrenyard\\runtime\\node.exe"',
    'if not exist "%NODE_EXE%" (',
    '  echo pi: bundled Node runtime is missing 1>&2',
    '  exit /b 127',
    ')',
    `"%NODE_EXE%" "%~dp0..\\${windowsEntry}" %*`,
    '',
  ].join('\r\n');
}
// pi/: the installed pi CLI package and its production dependency closure,
// copied symlink-free under node_modules/ (so payload gates treat it as
// third-party), plus a first-party bin/pi launcher with only relative paths.
export function stagePiRuntime(stage, packageDir = resolvePiPackageDir()) {
  const manifest = readJson(path.join(packageDir, 'package.json'));
  const binEntry = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.pi;
  if (typeof binEntry !== 'string' || !fs.existsSync(path.join(packageDir, binEntry))) throw new Error(`${manifest.name} declares no usable pi bin entry`);
  fs.rmSync(stage, { recursive: true, force: true });
  const nodeModules = path.join(stage, 'runtime', 'node_modules');
  const packageTarget = path.join(nodeModules, ...manifest.name.split('/'));
  fs.cpSync(packageDir, packageTarget, {
    recursive: true, force: true, dereference: true,
    filter: (entry) => !['node_modules', '.bin'].includes(path.basename(entry)),
  });
  const { dependencies = {}, optionalDependencies = {} } = manifest;
  const roots = [...Object.keys(dependencies), ...Object.keys(optionalDependencies)]
    .filter((name) => name in dependencies || findPackageDir(name, packageDir))
    .map((name) => [name, packageDir]);
  copyDependencyClosure(roots, nodeModules);
  pruneDependencyDevFiles(nodeModules);
  pruneNativePackages(nodeModules);
  pruneForeignPrebuilds(nodeModules);
  const entry = path.posix.join('runtime', 'node_modules', manifest.name, binEntry.replaceAll('\\', '/').replace(/^\.\//u, ''));
  ensureDir(path.join(stage, 'bin'));
  if (process.platform === 'win32') fs.writeFileSync(path.join(stage, 'bin', 'pi.cmd'), windowsPiLauncher(entry));
  else fs.writeFileSync(path.join(stage, 'bin', 'pi'), posixPiLauncher(entry), { mode: 0o755 });
  fs.writeFileSync(path.join(stage, 'PI_VERSION'), `${manifest.version}\n`);
  return { version: manifest.version, entry };
}
// The bundled launcher must exist, be executable and reach a runnable pi entry.
export function assertStagedPi(stage, label = 'resources/pi') {
  const launcher = path.join(stage, 'bin', process.platform === 'win32' ? 'pi.cmd' : 'pi');
  if (!fs.existsSync(launcher) || !fs.statSync(launcher).isFile()) throw new Error(`${label} is missing its bin/pi launcher`);
  if (process.platform !== 'win32' && (fs.statSync(launcher).mode & 0o111) === 0) throw new Error(`${label} bin/pi is not executable`);
  return launcher;
}
// `bin/pi --version` must print the staged version through the bundled Node.
export function smokeBundledPi(stage, version, homeDir, label = 'resources/pi') {
  const launcher = assertStagedPi(stage, label);
  ensureDir(homeDir);
  const env = { PATH: process.platform === 'win32' ? process.env.PATH ?? '' : '/usr/bin:/bin', HOME: homeDir, USERPROFILE: homeDir, PI_CODING_AGENT_DIR: path.join(homeDir, 'pi-agent'), ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? '' } : {}) };
  const command = process.platform === 'win32' ? `"${launcher}"` : launcher;
  const result = spawnSync(command, ['--version'], { env, encoding: 'utf8', timeout: 60_000, shell: process.platform === 'win32' });
  if (result.error) throw result.error;
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  if (result.status !== 0 || !output.split(/\r?\n/u).some((line) => line.trim() === version || line.trim().endsWith(` ${version}`))) {
    throw new Error(`${label} bin/pi --version failed (exit ${result.status}): ${JSON.stringify(output.slice(-500))}`);
  }
}
// Build the SEA bundle consumed by build-sea.mjs, then the SEA executable.
function buildSea(tmp) {
  run(process.execPath, [path.join(ROOT, 'apps', 'cli', 'tools', 'build.mjs')], { cwd: path.join(ROOT, 'apps', 'cli') });
  const sea = path.join(tmp, `wrenyard${entryFor().exeSuffix}`);
  run(process.execPath, [path.join(RELEASE_DIR, 'build-sea.mjs'), '--cli', path.join(ROOT, 'apps', 'cli', 'dist', 'wrenyard-sea.cjs'), '--output', sea]);
  return sea;
}
// daemon/: the pure-JavaScript daemon bundle and its package manifest. SQLite
// comes from the node:sqlite built-in, so the payload carries no node_modules.
export function stageDaemon(stage) {
  run('pnpm', ['--filter', '@wrenyard/daemon', 'run', 'build']);
  const bundle = path.join(ROOT, 'apps', 'daemon', 'dist');
  const daemonDir = path.join(stage, 'daemon');
  copyFile(path.join(bundle, 'daemon.mjs'), path.join(daemonDir, 'daemon.mjs'));
  copyFile(path.join(bundle, 'package.json'), path.join(daemonDir, 'package.json'));
  if (fs.existsSync(path.join(daemonDir, 'node_modules'))) throw new Error('daemon payload must not contain node_modules');
}
const INHERITED_SMOKE_KEYS = [
  'WRENYARD_IPC_PATH', 'WRENYARD_WEB_DIR',
  'HOST', 'PORT',
  'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
];
// Isolated HOME plus private Wrenyard roots and an explicit IPC path, so the
// smoke never touches a developer's real daemon or config. The config keys
// mirror apps/daemon/lib/config normalize (service.ipc.path, workspace.root).
function isolatedSmokeEnv(homeDir) {
  const configHome = path.join(homeDir, 'config', 'wrenyard');
  const stateHome = path.join(homeDir, 'state');
  const workspaceRoot = path.join(homeDir, 'workspace');
  ensureDir(configHome);
  ensureDir(stateHome);
  ensureDir(workspaceRoot);
  const ipcPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\wrenyard-pack-${process.pid}`
    : `/tmp/wrenyard-pack-${randomUUID()}.sock`;
  const config = {
    service: { ipc: { path: ipcPath } },
    workspace: { root: workspaceRoot },
  };
  const configPath = path.join(configHome, 'config.json');
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_DATA_HOME: path.join(homeDir, 'data'),
    XDG_CACHE_HOME: path.join(homeDir, 'cache'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    WRENYARD_CONFIG_HOME: configHome,
    WRENYARD_CONFIG: configPath,
    WRENYARD_STATE_HOME: stateHome,
    WRENYARD_WEB_PORT: '0',
    WRENYARD_WORKSPACE: workspaceRoot,
  };
  for (const key of INHERITED_SMOKE_KEYS) delete env[key];
  return env;
}
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

// The last JSON object printed by a `--json` command, tolerating any leading
// informational lines.
function parseTrailingJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(`expected JSON output, got: ${JSON.stringify(text.slice(0, 200))}`);
  return JSON.parse(text.slice(start, end + 1));
}
// The CLI health contract (apps/cli/src/commands/status.mts): only an accepted
// structured status counts as healthy.
function statusHealthy(status) {
  return status?.ok === true && status?.daemon?.running === true && status?.ipc?.ok === true;
}
// Resolve true when the child has really exited within `timeoutMs`.
function childExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}
function waitForChildExit(child, timeoutMs) {
  if (childExited(child)) return Promise.resolve(true);
  return new Promise((resolveWait) => {
    let settled = false;
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolveWait(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(childExited(child)), timeoutMs);
    child.once('exit', onExit);
  });
}
// Smoke the assembled application through its bundled SEA: `--version` must be
// the target version on the first line, and the bundled control tree must run a
// foreground `daemon run` whose `daemon status --json` contract reports healthy.
// The daemon is an owned child here; the smoke stops it over IPC and awaits the
// real exit instead of using the removed detached `daemon start`.
export async function smokeDaemonSuite(seaPath, version, homeDir) {
  const env = isolatedSmokeEnv(homeDir);
  const smoke = (args, timeoutMs) => run(seaPath, args, { env, replaceEnv: true, timeoutMs });
  const versionOutput = smoke(['--version'], 30_000).trim();
  if (versionOutput.split('\n')[0]?.trim() !== `wrenyard ${version}`) {
    throw new Error(`packaged CLI reported the wrong version: ${JSON.stringify(versionOutput)}`);
  }
  const child = spawn(seaPath, ['daemon', 'run'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  let spawnError;
  child.on('error', (error) => { spawnError = error; });
  child.stdout?.on('data', (chunk) => { output = (output + chunk).slice(-8192); });
  child.stderr?.on('data', (chunk) => { output = (output + chunk).slice(-8192); });
  const deadline = Date.now() + 60_000;
  let lastError;
  try {
    for (;;) {
      if (spawnError) throw spawnError;
      if (childExited(child)) {
        throw new Error(`daemon run exited before readiness (code ${child.exitCode ?? 'none'}); output:\n${output.slice(-2000)}`);
      }
      try {
        const status = parseTrailingJson(smoke(['daemon', 'status', '--json'], 30_000));
        if (statusHealthy(status) && status.web?.enabled) {
          const page = await fetch(status.web.url, { signal: AbortSignal.timeout(5000) });
          const expected = fs.readFileSync(path.resolve(path.dirname(seaPath), '../web/index.html'), 'utf8');
          if (page.ok && await page.text() === expected) return;
          throw new Error('Packaged daemon did not serve the bundled web entry');
        }
        lastError = new Error(`isolated daemon is not healthy: ${JSON.stringify(status).slice(0, 500)}`);
      } catch (error) {
        lastError = error;
      }
      if (Date.now() >= deadline) throw lastError;
      await delay(2_000);
    }
  } finally {
    // Always attempt the isolated stop, even when readiness only partially
    // succeeded, then await the owned child's real exit.
    try {
      smoke(['daemon', 'stop'], 60_000);
    } catch (error) {
      console.error(`[pack] isolated daemon stop failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (child.pid !== undefined && !(await waitForChildExit(child, 30_000))) {
      child.kill();
      await waitForChildExit(child, 5_000);
    }
  }
}

export function assertDaemonPayload(payload) {
  const exe = entryFor().exeSuffix;
  for (const rel of [`wrenyard/wrenyard${exe}`, `wrenyard/runtime/node${exe}`, 'wrenyard/daemon/daemon.mjs', 'web/index.html']) {
    if (!fs.statSync(path.join(payload, rel), { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing daemon payload file: ${rel}`);
  }
  assertStagedPi(path.join(payload, 'pi'));
  assertSingleSuiteMarker(path.join(payload, 'wrenyard'));
  const entry = fs.readFileSync(path.join(payload, 'web/index.html'), 'utf8');
  const assets = [...entry.matchAll(/(?:src|href)="\/(browser-assets\/[^"?#]+)"/gu)];
  if (!assets.some(([, rel]) => rel.endsWith('.js'))) throw new Error('Missing Web SPA entry script');
  for (const [, rel] of assets) {
    if (!fs.statSync(path.join(payload, 'web', rel), { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing SPA asset: ${rel}`);
  }
}

async function main() {
  const version = packageVersion();
  const tag = releaseTagFromEnv();
  if (tag) validateReleaseTag(tag, version);
  validateHeadTag(version);
  const target = entryFor();
  validateNativeTarget(target.triplet);
  if (process.argv[2] !== 'daemon' || process.argv.length !== 3) throw new Error('usage: pack.mjs daemon');
  const output = path.join(OUTPUT_DIR, 'daemon');
  ensureDir(PACK_DIR);
  const tmp = fs.mkdtempSync(path.join(PACK_DIR, 'daemon-'));
  const payload = path.join(tmp, 'payload');
  const suite = path.join(payload, 'wrenyard');
  const piDir = path.join(payload, 'pi');
  try {
    for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = tmp;
    const sea = buildSea(tmp);
    stageDaemon(suite);
    writeStage(suite, version, sea);
    const pi = stagePiRuntime(piDir);
    run('pnpm', ['--filter', '@wrenyard/web', 'run', 'build:web']);
    fs.cpSync(path.join(ROOT, 'apps/web/out/web'), path.join(payload, 'web'), { recursive: true });
    assertDaemonPayload(payload);
    assertSuitePathLengths(suite);
    assertSuitePathLengths(piDir);
    assertNoSymlinks(payload, 'daemon payload');
    assertSafeReleasePayload(payload, 'daemon', tmp, ROOT);
    smokeBundledPi(piDir, pi.version, path.join(tmp, 'pi-home'));
    await smokeDaemonSuite(path.join(suite, `wrenyard${target.exeSuffix}`), version, path.join(tmp, 'home'));
    ensureDir(OUTPUT_DIR);
    fs.rmSync(output, { recursive: true, force: true });
    fs.renameSync(payload, output);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
  console.log(`[pack] built daemon ${version} for ${target.triplet} in ${output}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(`[pack] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
