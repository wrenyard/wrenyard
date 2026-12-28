#!/usr/bin/env node
// Architecture invariant gate. Enforces workspace discovery parity, 5-tier
// acyclic package DAG, package exports encapsulation, dependency hygiene,
// browser/renderer node:* isolation, relative import specifier consistency,
// and daemon runtime blocking calls.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isolationViolation } from './architecture-isolation.mjs';
import { daemonBlockingErrors, findDaemonBlockingCalls } from './daemon-runtime-blocking.mjs';
import { daemonBlockingExceptions } from './daemon-runtime-blocking-exceptions.mjs';
import { executionBoundaryErrors } from './execution-boundary.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TIERS = {
  '@wrenyard/models': 0,
  '@wrenyard/paths': 0,
  '@wrenyard/execution': 0,
  '@wrenyard/session': 0,

  '@wrenyard/ai-protocol': 1,
  '@wrenyard/protocol': 1,
  '@wrenyard/session-jsonl': 1,

  '@wrenyard/ai': 2,
  '@wrenyard/control': 2,
  '@wrenyard/client-pi': 2,
  '@wrenyard/client-acp': 2,
  '@wrenyard/mesh': 2,

  '@wrenyard/daemon': 4,
  '@wrenyard/relay': 4,
  '@wrenyard/tracker': 4,
  '@wrenyard/cli': 4,
  '@wrenyard/web': 4,
};

// Temporary documented exceptions to be retired in later waves.
const KNOWN_APP_EDGES = new Set(['@wrenyard/cli->@wrenyard/daemon']);

function parseWorkspaceGlobs() {
  const ws = readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
  const globs = [];
  let inPkgs = false;
  for (const raw of ws.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    if (/^packages:\s*$/.test(t)) { inPkgs = true; continue; }
    if (inPkgs) {
      if (!raw.startsWith(' ') && !raw.startsWith('\t') && !t.startsWith('-')) break;
      const m = t.match(/^-\s*["']?([^"']+)["']?$/);
      if (m) globs.push(m[1].replace(/\/+$/, ''));
    }
  }
  return globs;
}

function discoverPackages() {
  const pkgs = [];
  const seen = new Set();
  for (const g of parseWorkspaceGlobs()) {
    const dirs = [];
    if (g.endsWith('/*')) {
      const base = path.join(root, g.slice(0, -2));
      if (existsSync(base)) {
        for (const ent of readdirSync(base, { withFileTypes: true })) {
          if (ent.isDirectory()) dirs.push(path.posix.join(g.slice(0, -2), ent.name));
        }
      }
    } else {
      dirs.push(g);
    }
    for (const dir of dirs) {
      const pkgPath = path.join(root, dir, 'package.json');
      if (!existsSync(pkgPath) || seen.has(dir)) continue;
      seen.add(dir);
      const json = JSON.parse(readFileSync(pkgPath, 'utf8'));
      pkgs.push({
        dir,
        name: json.name,
        exports: json.exports || {},
        deps: Object.keys(json.dependencies || {}),
        devDeps: Object.keys(json.devDependencies || {}),
      });
    }
  }
  return pkgs.sort((a, b) => b.dir.length - a.dir.length);
}

const errors = [];
const pkgs = discoverPackages();
const pkgByName = new Map();
for (const p of pkgs) {
  if (!p.name) { errors.push(`${p.dir}/package.json: missing name`); continue; }
  if (pkgByName.has(p.name)) errors.push(`duplicate package name ${p.name}`);
  pkgByName.set(p.name, p);
  if (!(p.name in TIERS)) errors.push(`package ${p.name} (${p.dir}) is not assigned a tier in tools/check-architecture.mjs`);
  if (typeof p.exports === 'object' && p.exports !== null) {
    for (const [sub, target] of Object.entries(p.exports)) {
      if (typeof target === 'string' && !target.includes('*') && !existsSync(path.join(root, p.dir, target))) {
        errors.push(`${p.name}: export "${sub}" points to missing file ${target}`);
      }
    }
  }
}

let isolationCount = 0;
function checkIsolation(file, spec) {
  if (isolationViolation(spec)) {
    errors.push(`${file}: isolation violation ("${spec}")`);
    isolationCount++;
  }
}

for (const file of ['package.json', ...pkgs.map((p) => `${p.dir}/package.json`)]) {
  const manifest = JSON.parse(readFileSync(path.join(root, file), 'utf8'));
  for (const [name, version] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
    checkIsolation(file, name);
    const alias = /^(?:workspace:|npm:)(@wrenyard\/[^@/]+)(?:@|$)/.exec(version);
    if (alias) checkIsolation(file, alias[1]);
  }
}

const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(Boolean);
const trackedSet = new Set(tracked);
const codeFiles = tracked.filter((f) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f) && existsSync(path.join(root, f)));

function ownerPkg(relFile) {
  for (const p of pkgs) {
    if (relFile === p.dir || relFile.startsWith(p.dir + '/')) return p;
  }
  return null;
}

function resolveRel(fromRel, spec) {
  let base;
  if (spec.startsWith('@/') && fromRel.startsWith('apps/web/')) {
    base = path.posix.normalize('apps/web/src/' + spec.slice(2));
  } else if (spec.startsWith('.')) {
    base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  } else {
    return null;
  }
  const candidates = [
    base,
    base + '.ts', base + '.tsx', base + '.mts', base + '.cts', base + '.js', base + '.mjs', base + '.cjs',
    base.replace(/\.js$/, '.ts'), base.replace(/\.mjs$/, '.mts'), base.replace(/\.cjs$/, '.cts'), base.replace(/\.jsx$/, '.tsx'),
    base + '/index.ts', base + '/index.tsx', base + '/index.mts', base + '/index.js', base + '/index.mjs',
  ];
  for (const c of candidates) if (trackedSet.has(c)) return c;
  return null;
}

function workspaceImport(spec) {
  const [scope, name, ...parts] = spec.split('/');
  const targetName = `${scope}/${name}`;
  return { targetName, targetPkg: pkgByName.get(targetName), subpath: parts.length ? `./${parts.join('/')}` : '.' };
}

function resolveRuntimeImport(file, spec) {
  if (!spec.startsWith('@wrenyard/')) return resolveRel(file, spec);
  const { targetPkg, subpath } = workspaceImport(spec);
  const exports = targetPkg?.exports;
  const target = typeof exports === 'string' && subpath === '.' ? exports : exports?.[subpath];
  if (typeof target === 'string') return path.posix.join(targetPkg.dir, target);
}

const usedPkgDeps = new Map(pkgs.map((p) => [p.name, new Set()]));
const fileValueEdges = new Map();
const sourceFiles = new Map();

for (const f of codeFiles) {
  const pkg = ownerPkg(f);
  const src = readFileSync(path.join(root, f), 'utf8');
  const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true);
  sourceFiles.set(f, sf);
  const vEdges = new Set();
  fileValueEdges.set(f, vEdges);

  const isCli = pkg?.name === '@wrenyard/cli';
  const isTestOrTool = f.includes('/tests/') || f.startsWith('tools/') || f.includes('/tools/') || f.includes('/scripts/');

  function checkSpec(spec, isTypeOnly) {
    if (isCli && /(?:^|\/)(?:ticket-router-service|(?:core\/)?router\/engine)(?:\.[cm]?[jt]s)?$/.test(path.posix.normalize(spec))) {
      errors.push(`${f}: CLI must access the ticket router over daemon IPC ("${spec}")`);
    }
    checkIsolation(f, spec);
    if (spec.startsWith('@wrenyard/')) {
      const { targetName, targetPkg, subpath } = workspaceImport(spec);
      if (pkg) usedPkgDeps.get(pkg.name)?.add(targetName);
      if (pkg && targetName !== pkg.name) {
        const declared = isTestOrTool ? [...pkg.deps, ...pkg.devDeps] : pkg.deps;
        if (!declared.includes(targetName) && !(pkg.name === '@wrenyard/web' && pkg.devDeps.includes(targetName))) {
          errors.push(`${f}: undeclared dependency ${targetName} (import "${spec}")`);
        }
        const tTier = TIERS[targetName];
        const sTier = TIERS[pkg.name];
        if (!isTestOrTool && sTier !== undefined && tTier !== undefined && tTier > sTier) {
          if (!KNOWN_APP_EDGES.has(`${pkg.name}->${targetName}`)) {
            errors.push(`${f}: layer violation ${pkg.name} (L${sTier}) -> ${targetName} (L${tTier})`);
          }
        }
      }
      if (targetPkg && typeof targetPkg.exports === 'object' && targetPkg.exports !== null) {
        if (!(subpath in targetPkg.exports)) {
          errors.push(`${f}: "${spec}" bypasses ${targetName}#exports`);
        } else if (!isTypeOnly && typeof targetPkg.exports[subpath] === 'string') {
          vEdges.add(path.posix.normalize(path.posix.join(targetPkg.dir, targetPkg.exports[subpath])));
        }
      }
    } else if (spec.startsWith('node:')) {
      if (!isTypeOnly) vEdges.add(spec);
    } else if (spec.startsWith('.') || spec.startsWith('@/')) {
      if (spec.startsWith('.') && !isTestOrTool && pkg?.dir.startsWith('packages/') && f.includes('/src/')) {
        if (!/\.(ts|tsx|mts|json|css)$/.test(spec) && !spec.endsWith('.json')) {
          errors.push(`${f}: relative import "${spec}" in packages/**/src/** must use explicit .ts/.tsx/.css/.json extension`);
        }
      }
      const res = resolveRel(f, spec);
      if (res && !isTypeOnly) vEdges.add(res);
    }
  }

  function visit(node) {
    if (isCli && (ts.isImportSpecifier(node) || ts.isExportSpecifier(node))) {
      const name = (node.propertyName ?? node.name).text;
      if (['TicketRouterService', 'RouterEngine', 'TicketRouter'].includes(name)) {
        errors.push(`${f}: CLI must access ${name} over daemon IPC`);
      }
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const c = node.importClause;
      let t = Boolean(c?.isTypeOnly);
      if (!t && c && !c.name && c.namedBindings && ts.isNamedImports(c.namedBindings) && c.namedBindings.elements.length > 0 && c.namedBindings.elements.every((e) => e.isTypeOnly)) t = true;
      checkSpec(node.moduleSpecifier.text, t);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      let t = Boolean(node.isTypeOnly);
      if (!t && node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length > 0 && node.exportClause.elements.every((e) => e.isTypeOnly)) t = true;
      checkSpec(node.moduleSpecifier.text, t);
    } else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      checkSpec(node.arguments[0].text, false);
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression)) {
      checkSpec(node.expression.text, false);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      checkSpec(node.argument.literal.text, true);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

// Unused @wrenyard/* runtime dependencies
for (const p of pkgs) {
  const used = usedPkgDeps.get(p.name) || new Set();
  for (const d of p.deps) {
    if (d.startsWith('@wrenyard/') && !used.has(d)) {
      errors.push(`${p.dir}/package.json: unused runtime dependency ${d}`);
    }
  }
}

// Package-level SCC cycle check
{
  let idx = 0;
  const indices = new Map(), low = new Map(), onS = new Set(), S = [];
  function scc(v) {
    indices.set(v, idx); low.set(v, idx); idx++;
    S.push(v); onS.add(v);
    const p = pkgByName.get(v);
    for (const w of p ? p.deps.filter((d) => pkgByName.has(d)) : []) {
      if (!indices.has(w)) { scc(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onS.has(w)) low.set(v, Math.min(low.get(v), indices.get(w)));
    }
    if (low.get(v) === indices.get(v)) {
      const comp = []; let w;
      do { w = S.pop(); onS.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1) errors.push(`package-level circular dependency: ${comp.join(' <-> ')}`);
    }
  }
  for (const p of pkgs) if (!indices.has(p.name)) scc(p.name);
}

// Renderer web node:* isolation check
{
  const webRoots = codeFiles.filter((f) =>
    f.startsWith('apps/web/src/renderer/')
  );
  const visited = new Set();
  const queue = [...webRoots];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of fileValueEdges.get(cur) || []) {
      if (nxt.startsWith('node:')) {
        errors.push(`renderer/web reachable node:* import: ${cur} -> ${nxt}`);
      } else if (!visited.has(nxt)) {
        queue.push(nxt);
      }
    }
  }
}

const daemonBlockingCalls = findDaemonBlockingCalls(sourceFiles, resolveRuntimeImport);
errors.push(...daemonBlockingErrors(daemonBlockingCalls, daemonBlockingExceptions));
errors.push(...executionBoundaryErrors(sourceFiles, resolveRuntimeImport));

if (errors.length > 0) {
  console.error('check-architecture: FAIL');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(`architecture check OK: ${pkgs.length} packages, 0 package cycles, 0 renderer node:* leaks, ${isolationCount} isolation violations, ${daemonBlockingCalls.length} documented daemon blocking call sites`);
