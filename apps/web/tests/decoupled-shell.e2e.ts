import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect } from 'vitest';
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite';
import { Sandbox } from '../../../tests/spec/_sandbox';

const root = resolve(import.meta.dirname, '../../..');

// DEC_1a and DEC_1d start a daemon and the architecture gate in child processes; DEC_1b and DEC_1c are in
// decoupled-shell.spec.ts.

defineSpecSuite({ name: 'Daemon distribution and Web connections', requireItemIds: true, features: [
  feature('Connection and distribution', [rule('DEC_1', 'A client attaches to an independently deployed daemon', [
    example('DEC_1a', 'An isolated daemon reports healthy over IPC'),
    example('DEC_1d', 'Production module dependencies satisfy the workspace architecture gate'),
  ])]),
] }, {
  async verify_DEC_1a() {
    const daemon = new Sandbox();
    try {
      await daemon.init();
      await daemon.start();
      expect(await daemon.rpc('daemon.status')).toMatchObject({ ok: true, shutting_down: false });
    } finally { await daemon.dispose(); }
  },
  verify_DEC_1d() {
    expect(execFileSync(process.execPath, ['tools/check-architecture.mjs'], { cwd: root, encoding: 'utf8' })).toContain('architecture check OK');
  },
});
