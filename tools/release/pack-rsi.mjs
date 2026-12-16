#!/usr/bin/env node
// Build the local slot suite, the Web SPA and the portable node release.
// Node and pi come from the host's PATH.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareVersions, isReleaseVersion } from '../../apps/daemon/lib/layout/managed-install.mts';
import { nodeLaunchers } from '../../apps/daemon/lib/layout/node-launchers.mts';
import { packageVersion } from './release-context.mjs';
import { stageDaemon } from './pack.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUTPUT = path.join(ROOT, 'release', 'rsi');
const DIST = path.join(ROOT, 'release', 'rsi-dist');
const WINDOWS = process.platform === 'win32';
const LAUNCHER_NAME = WINDOWS ? 'wrenyard.cmd' : 'wrenyard';

function run(command, args, cwd = ROOT) {
  console.log(`[pack-rsi] $ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: WINDOWS && command === 'pnpm' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited ${result.status}`);
}

function copyFile(source, destination, mode) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
  if (mode !== undefined) fs.chmodSync(destination, mode);
}

function releaseVersion() {
  const baseline = packageVersion();
  const version = process.env.WRENYARD_SUITE_VERSION;
  if (version === undefined) return baseline;
  if (!isReleaseVersion(version)) throw new Error('WRENYARD_SUITE_VERSION must be a plain x.y.z release version');
  if (version.split('.').slice(0, 2).join('.') !== baseline.split('.').slice(0, 2).join('.') || compareVersions(version, baseline) < 0) {
    throw new Error(`WRENYARD_SUITE_VERSION ${version} must match the major and minor of ${baseline} and meet its patch baseline`);
  }
  return version;
}

function packNode(payload, dist, version, commit, minNode) {
  const url = `wrenyard-${version}.tar.gz`;
  fs.mkdirSync(dist);
  const archivePath = path.join(dist, url);
  run('tar', ['-czf', path.relative(payload, archivePath), 'wrenyard'], payload);
  const archive = fs.readFileSync(archivePath);
  const manifest = {
    schema: 1, version, commit, url, sha256: createHash('sha256').update(archive).digest('hex'),
    size: archive.length, minNode, publishedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(dist, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

function assertPayload(payload) {
  for (const rel of [`wrenyard/${LAUNCHER_NAME}`, 'wrenyard/cli.mjs', 'wrenyard/daemon/daemon.mjs', 'wrenyard/contracts/versions.json', 'web/index.html']) {
    if (!fs.statSync(path.join(payload, rel), { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing RSI payload file: ${rel}`);
  }
  for (const rel of ['wrenyard/runtime', 'pi']) {
    if (fs.existsSync(path.join(payload, rel))) throw new Error(`Unexpected bundled runtime in RSI payload: ${rel}`);
  }
  const suite = path.join(payload, 'wrenyard');
  if (fs.existsSync(path.join(suite, 'daemon', 'node_modules'))) throw new Error('RSI daemon payload must not contain node_modules');
  const native = fs.readdirSync(payload, { recursive: true }).filter((entry) => entry.endsWith('.node') || path.basename(entry) === 'binding.gyp');
  if (native.length > 0) throw new Error(`RSI payload must not contain native modules: ${native.join(', ')}`);
  const version = fs.readFileSync(path.join(suite, 'SUITE_VERSION'), 'utf8').trim();
  const entry = WINDOWS ? `.\\${LAUNCHER_NAME}` : path.join(suite, LAUNCHER_NAME);
  const smoke = spawnSync(entry, ['--version'], {
    cwd: suite, shell: WINDOWS, encoding: 'utf8', timeout: 30_000, env: { ...process.env, WRENYARD_NODE: process.execPath },
  });
  if (smoke.error) throw smoke.error;
  const firstLine = smoke.stdout.split(/\r?\n/, 1)[0];
  if (smoke.status !== 0 || firstLine !== `wrenyard ${version}`) {
    throw new Error(`RSI launcher failed its version check (exit ${smoke.status}): ${smoke.stderr || firstLine}`);
  }
}

function main() {
  const version = releaseVersion();
  const { engines } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const minNode = /^>=(\d+\.\d+\.\d+)$/.exec(engines.node)?.[1];
  if (!minNode) throw new Error('engines.node must declare a minimum Node version as >=x.y.z');
  const commit = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout?.trim();
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('Could not determine the Git commit for the node release');
  fs.mkdirSync(path.join(ROOT, '.artifacts'), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(ROOT, '.artifacts', 'rsi-'));
  const payload = path.join(tmp, 'payload');
  const suite = path.join(payload, 'wrenyard');
  const dist = path.join(tmp, 'dist');
  try {
    stageDaemon(suite);
    run(process.execPath, [path.join(ROOT, 'apps', 'cli', 'tools', 'build.mjs')]);
    copyFile(path.join(ROOT, 'apps', 'cli', 'dist', 'cli.mjs'), path.join(suite, 'cli.mjs'));
    for (const [name, content] of Object.entries(nodeLaunchers())) fs.writeFileSync(path.join(suite, name), content, { mode: 0o755 });
    copyFile(path.join(ROOT, 'contracts', 'versions.json'), path.join(suite, 'contracts', 'versions.json'));
    fs.writeFileSync(path.join(suite, 'SUITE_COMMIT'), `${commit}\n`);
    fs.writeFileSync(path.join(suite, 'SUITE_VERSION'), `${version}\n`);
    run('pnpm', ['--filter', '@wrenyard/web', 'run', 'build:web']);
    fs.cpSync(path.join(ROOT, 'apps', 'web', 'out', 'web'), path.join(payload, 'web'), { recursive: true });
    assertPayload(payload);
    packNode(payload, dist, version, commit, minNode);
    fs.rmSync(path.join(suite, WINDOWS ? 'wrenyard' : 'wrenyard.cmd'));
    fs.rmSync(OUTPUT, { recursive: true, force: true });
    fs.rmSync(DIST, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
    fs.renameSync(payload, OUTPUT);
    fs.renameSync(dist, DIST);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`[pack-rsi] built ${version} in ${OUTPUT}`);
}

main();
