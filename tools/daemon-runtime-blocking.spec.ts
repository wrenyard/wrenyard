import { posix } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { daemonBlockingErrors, findDaemonBlockingCalls } from './daemon-runtime-blocking.mjs';

const handler = 'apps/daemon/lib/server/handler.mts';
const gitSource = 'apps/daemon/lib/core/vcs/git.mts';

function scan(source: string, dependencies: Record<string, string> = {}, entry = handler) {
  const files = new Map(Object.entries({ ...dependencies, [entry]: source }).map(([file, text]) =>
    [file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)]));
  return findDaemonBlockingCalls(files, (from: string, spec: string) =>
    spec.startsWith('.') ? posix.join(posix.dirname(from), spec) : spec);
}

function locations(calls: ReturnType<typeof scan>) {
  return calls.map(({ file, line, api }) => [file, line, api]);
}

describe('daemon runtime blocking calls', () => {
  it.each([
    ['named and aliased ESM imports', "import { execSync as execute, spawnSync } from 'node:child_process'", 'execute(); spawnSync()',
      ['child_process.execSync', 'child_process.spawnSync']],
    ['namespace imports and literal properties', "import * as child from 'child_process'", "child['execFileSync']?.()",
      ['child_process.execFileSync']],
    ['default imports and const aliases', "import child from 'node:child_process'; const launch = child.spawnSync", 'launch()',
      ['child_process.spawnSync']],
    ['destructured require aliases', "const { ['execSync']: execute } = require('child_process')", 'execute()',
      ['child_process.execSync']],
    ['require namespaces and inline require', "const child = require('node:child_process')", "child.spawnSync(); require('child_process').execSync()",
      ['child_process.spawnSync', 'child_process.execSync']],
    ['require created in ESM', "import { createRequire as make } from 'node:module'; const load = make(import.meta.url)",
      "load('node:child_process').execSync()", ['child_process.execSync']],
    ['literal dynamic imports', "const { execFileSync: execute } = await import('child_process')", "execute(); (await import('node:child_process')).execSync()",
      ['child_process.execFileSync', 'child_process.execSync']],
    ['global and destructured atomic waits', 'const { wait: sleep } = globalThis.Atomics', "Atomics.wait(); globalThis['Atomics']['wait'](); sleep()",
      ['Atomics.wait', 'Atomics.wait', 'Atomics.wait']],
  ])('reports the canonical APIs and call line for %s', (_form, declaration, calls, apis) => {
    expect(locations(scan(`${declaration}\n\n${calls}`))).toEqual(apis.map((api) => [handler, 3, api]));
  });

  it('recognizes destructured bindings in a CommonJS source file', () => {
    const file = 'apps/daemon/lib/server/handler.cjs';
    const calls = scan("const { spawnSync: run } = require('child_process')\nrun()", {}, file);
    expect(locations(calls)).toEqual([[file, 2, 'child_process.spawnSync']]);
  });

  it('traces named, star and namespace re-exports to the original APIs', () => {
    const calls = scan([
      "import { sync, child } from './barrel.mts'",
      "sync(); child['execSync']();",
      "(await import('./barrel.mts')).sync()",
      "const { sync: run } = require('./barrel.mts'); run()",
    ].join('\n'), {
      [gitSource]: 'export function runGitSync() {}',
      'apps/daemon/lib/server/barrel.mts': "export * from './bridge.mts'; export * as child from 'child_process'",
      'apps/daemon/lib/server/bridge.mts': "export { runGitSync as sync } from '../core/vcs/git.mts'",
    });
    expect(locations(calls)).toEqual([
      [handler, 2, 'runGitSync'], [handler, 2, 'child_process.execSync'],
      [handler, 3, 'runGitSync'], [handler, 4, 'runGitSync'],
    ]);
  });

  it('resolves audited Git wrappers by declaration', () => {
    const manager = 'apps/daemon/lib/core/project/manager.mts';
    const driver = 'apps/daemon/lib/core/project/worktree-driver.mts';
    const calls = scan("import '../core/project/manager.mts'; import '../core/project/worktree-driver.mts'", {
      [manager]: [
        'class ProjectManager {',
        '  private git() {}',
        '  status() { this["git"]() }',
        '}',
        'class Other { git() {}; status() { this.git() } }',
      ].join('\n'),
      [driver]: 'function git() {}\nfunction run() {}\ngit(); run();\nfunction other(git, run) { git(); run() }\n{ const git = () => {}; git() }',
    });
    expect(calls).toEqual([
      { file: manager, line: 3, owner: 'ProjectManager.status', api: 'ProjectManager.git' },
    ]);
  });

  it('follows runtime adapters and leaves tools, tests, CLI and worker-only entries out of scope', () => {
    const adapter = 'packages/adapter/src/index.ts';
    const core = 'apps/daemon/lib/core/adapter.mts';
    const text = "require('node:child_process').execSync()";
    const calls = scan([
      "import '../core/adapter.mts'",
      "import type { Data } from '../core/types.mts'",
      "import { Worker as Thread } from 'node:worker_threads'",
      "new Thread(new URL('../daemon/execution/worker.mts', import.meta.url))",
      "new Thread(new URL('../core/adapter.mts', import.meta.url))",
      "new Thread(`Atomics.wait(view, 0, 0)`, { eval: true })",
    ].join('\n'), {
      [core]: `import '${adapter}'\n${text}`,
      [adapter]: text,
      'apps/daemon/lib/core/types.mts': text,
      'apps/daemon/lib/daemon/execution/worker.mts': text,
      'apps/daemon/lib/server/handler.spec.ts': text,
      'apps/daemon/lib/server/tools/probe.mts': text,
      'apps/cli/src/command.mts': text,
      'tools/probe.mjs': text,
    });
    expect(locations(calls)).toEqual([[core, 2, 'child_process.execSync'], [adapter, 1, 'child_process.execSync']]);
  });

  it('ignores other declarations, lexical shadows, type-only references and source text', () => {
    const calls = scan(`
      import { execSync } from 'child_process'
      import * as child from 'node:child_process'
      import { runGitSync } from './business.mts'
      import type { spawnSync } from 'node:child_process'
      type ProcessCall = typeof import('node:child_process').execFileSync
      const use = execSync
      function shadow(execSync, child, Atomics, require, globalThis) {
        execSync(); child.spawnSync(); Atomics.wait(); globalThis.Atomics.wait()
        require('child_process').execSync()
      }
      { const child = { spawnSync() {} }; child.spawnSync() }
      const unrelated = { execFileSync() {} }; unrelated.execFileSync()
      Atomics.waitAsync(); runGitSync()
      const prose = 'Atomics.wait(); spawnSync()' // child.execSync()
    `, { 'apps/daemon/lib/server/business.mts': 'export function runGitSync() {}' });
    expect(calls).toEqual([]);
  });
});

describe('daemon runtime blocking exceptions', () => {
  const exceptions = { [handler]: { migration: 'Board locking', sites: [['handle', 'Atomics.wait', 2]] } };
  const first = 'function handle() {\n  Atomics.wait()';

  it('accepts the recorded count and fails on call growth at the precise line', () => {
    expect(daemonBlockingErrors(scan(`${first}\n  Atomics.wait()\n}`), exceptions)).toEqual([]);
    expect(daemonBlockingErrors(scan(`${first}\n  Atomics.wait()\n  Atomics.wait()\n}`), exceptions)).toEqual([
      `${handler}:4: daemon runtime blocking exception exceeded in handle: Atomics.wait; use Atomics.waitAsync instead`,
    ]);
  });

  it('fails when a call moves to a different owner or the recorded count shrinks', () => {
    const calls = scan(`${first}\n}\nfunction other() { Atomics.wait() }`);
    expect(daemonBlockingErrors(calls, exceptions)).toEqual([
      `${handler}:4: daemon runtime blocking call in other: Atomics.wait; use Atomics.waitAsync instead`,
      `${handler}: stale daemon runtime blocking exception in handle: Atomics.wait (1 unused; Board locking)`,
    ]);
    expect(daemonBlockingErrors([], exceptions)).toEqual([
      `${handler}: stale daemon runtime blocking exception in handle: Atomics.wait (2 unused; Board locking)`,
    ]);
    expect(daemonBlockingErrors([], {})).toEqual([]);
  });
});
