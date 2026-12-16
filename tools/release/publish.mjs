#!/usr/bin/env node
// Validate the tag and publish the staged daemon archives.

import { readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { packageVersion, REPO_ROOT, requirePlainVersion, signingSummary, validateReleaseTag } from './release-context.mjs';
import { runCommand } from './run-command.mjs';
const targets = ['darwin-arm64', 'win32-x64', 'linux-x64'];

function assertAssetNames(names, version) {
  requirePlainVersion(version);
  const expected = targets.map(target => `wrenyard-daemon-${version}-${target}.tar.gz`);
  const seen = new Set(names);
  if (seen.size !== names.length) throw new Error('duplicate release asset');
  for (const name of seen) {
    if (!expected.includes(name)) throw new Error(`unexpected daemon archive: ${name}`);
  }
  for (const name of expected) {
    if (!seen.has(name)) throw new Error(`missing daemon archive: ${name}`);
  }
  return expected;
}

export function confirmCanonicalAssets({ artifactsDir, version = packageVersion() }) {
  const found = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        if (found.has(entry.name)) throw new Error(`duplicate release asset: ${entry.name}`);
        found.set(entry.name, file);
      }
    }
  };
  walk(artifactsDir);
  return assertAssetNames([...found.keys()].sort(), version).map((name) => ({ name, path: found.get(name) }));
}

// Create a draft release, upload the given assets, then publish it as a
// normal (non-prerelease) release. An existing release is refused outright and
// assets are never clobbered.
export function publishGitHubRelease({ assets, repository, tag, sha, version = packageVersion(), run = runCommand }) {
  validateReleaseTag(tag, version);
  if (!repository) throw new Error('repository is required');
  if (!sha) throw new Error('commit sha is required');
  const names = assertAssetNames(assets.map((asset) => basename(asset)), version);

  const existing = run('gh', ['release', 'view', tag, '-R', repository], { allowFailure: true });
  if (existing.status === 0) {
    throw new Error(`release ${tag} already exists; refusing to delete or overwrite it`);
  }

  const notes = [
    `Public Wrenyard ${version} release.`,
    `Built from commit ${sha}.`,
    `Signing status: ${signingSummary()}.`,
  ].join('\n');
  run('gh', ['release', 'create', tag, '-R', repository, '--title', `Wrenyard ${version}`, '--notes', notes, '--draft']);
  for (const asset of assets) {
    run('gh', ['release', 'upload', tag, asset, '-R', repository]);
  }
  run('gh', ['release', 'edit', tag, '-R', repository, '--draft=false', '--prerelease=false']);
  return names;
}

export function cleanupRunArtifacts({ repository, runId, run = runCommand }) {
  if (!repository) throw new Error('repository is required');
  if (!/^\d+$/.test(String(runId ?? ''))) throw new Error(`invalid run id: ${runId}`);
  const response = run('gh', ['api', '--paginate', '--slurp', `repos/${repository}/actions/runs/${runId}/artifacts`]);
  const pages = JSON.parse(response.stdout);
  const ids = pages.flatMap((page) => page.artifacts ?? []).map((artifact) => artifact.id);
  for (const id of ids) {
    run('gh', ['api', '-X', 'DELETE', `repos/${repository}/actions/artifacts/${id}`]);
  }
  return ids;
}

export function publishRelease({
  artifactsDir,
  repository,
  tag,
  sha,
  version = packageVersion(),
  runId,
  run = runCommand,
}) {
  validateReleaseTag(tag, version);
  const confirmed = confirmCanonicalAssets({ artifactsDir, version });
  const assets = publishGitHubRelease({
    assets: confirmed.map(({ path }) => path),
    repository,
    tag,
    sha,
    version,
    run,
  });
  cleanupRunArtifacts({ repository, runId, run });
  return { version, assets };
}

function main(argv) {
  const artifactsIndex = argv.indexOf('--artifacts');
  const result = publishRelease({
    artifactsDir: artifactsIndex >= 0 && argv[artifactsIndex + 1] ? resolve(argv[artifactsIndex + 1]) : resolve(REPO_ROOT, 'artifacts'),
    repository: process.env.GITHUB_REPOSITORY,
    tag: process.env.GITHUB_REF_NAME,
    sha: process.env.GITHUB_SHA,
    runId: process.env.GITHUB_RUN_ID,
  });
  process.stdout.write(`published ${result.version}: ${result.assets.join(', ')}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
