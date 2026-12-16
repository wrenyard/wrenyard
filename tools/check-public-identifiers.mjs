#!/usr/bin/env node
// Candidate-file guard that rejects private/public-boundary identifiers before
// any clean public snapshot is produced from this suite. Operates on tracked
// (staged) plus new untracked non-ignored source files, and never prints
// environment or ignored machine state.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const suiteRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Paths never scanned: generated artifacts, lockfiles, binary payloads, the
// exact provenance snapshot document.
const SKIP_PATH = [
  /(^|\/)\.artifacts(\/|$)/,
  /(^|\/)dist(\/|$)/,
  /(^|\/)build(\/|$)/,
  /(^|\/)coverage(\/|$)/,
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/i,
  /^docs\/migration\/source-snapshots\.md$/,
  /\.(png|jpe?g|gif|ico|icns|woff2?|ttf|eot|pdf|exe|dmg|app|zip|tar|gz|dylib)$/i,
];

const PATTERNS = [
  { name: 'internal endpoint fragment', re: /\.(internal|corp|intranet)\b|\.svc\.cluster\.local\b/i },
  { name: 'absolute user home path', re: /\/Users\/[\w.-]+|(?<![\w.-])\/home\/[\w.-]+/ },
  { name: 'absolute Windows user home path', re: /[A-Za-z]:(\\\\?|\/)Users(\\\\?|\/)[A-Za-z0-9_.-]+/i },
];

// One case-insensitive literal per line. Keep the list and its contents out of diagnostics.
const requireDenylist = process.argv.includes('--require-denylist') || process.env.WRENYARD_REQUIRE_DENYLIST === '1';
const denylist = process.env.WRENYARD_PRIVATE_IDENTIFIERS_FILE || join(homedir(), '.config/wrenyard/public-denylist.txt');
try {
  const terms = readFileSync(denylist, 'utf8').split('\n').map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
  if (terms.length) {
    PATTERNS.push({ name: 'private identifier', re: new RegExp(terms.map(RegExp.escape).join('|'), 'i') });
  } else if (requireDenylist) {
    console.error('error: private identifiers denylist is empty');
    process.exit(1);
  }
} catch (error) {
  if (error.code !== 'ENOENT' || requireDenylist) {
    console.error('error: cannot load private identifiers');
    process.exit(1);
  }
}

let files;
try {
  files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: suiteRoot, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
} catch {
  console.error('error: cannot list candidate files via git ls-files');
  process.exit(1);
}

let scanned = 0;
const hits = [];

for (const file of files) {
  if (SKIP_PATH.some((re) => re.test(file))) continue;
  let content;
  try {
    const candidate = join(suiteRoot, file);
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      content = readlinkSync(candidate, 'utf8');
    } else if (stat.isFile()) {
      content = readFileSync(candidate, 'utf8');
    } else {
      continue;
    }
  } catch {
    continue;
  }
  if (content.includes('\u0000')) continue; // binary content
  scanned += 1;
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const pattern of PATTERNS) {
      if (pattern.re.test(line)) hits.push(`${file}:${i + 1}: ${pattern.name}`);
    }
  }
}

if (hits.length > 0) {
  for (const hit of hits) console.error(`leak: ${hit}`);
  console.error(`public identifier check failed: ${hits.length} match(es) across ${scanned} scanned file(s)`);
  process.exit(1);
}

console.log(`public identifier check OK: ${scanned} candidate file(s) scanned`);
