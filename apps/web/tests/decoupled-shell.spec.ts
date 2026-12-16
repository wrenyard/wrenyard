import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect } from 'vitest';
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite';
import { ConnectionBadge } from '../src/renderer/app/ConnectionMenu';
import { withRemote, withoutRemote } from '../src/renderer/lib/connection-profiles';
import { assertDaemonPayload } from '../../../tools/release/pack.mjs';

const root = resolve(import.meta.dirname, '../../..');

// DEC_1a and DEC_1d start a daemon and the architecture gate in child processes: see decoupled-shell.e2e.ts.

defineSpecSuite({ name: 'Daemon distribution and Web connections', requireItemIds: true, features: [
  feature('Connection and distribution', [rule('DEC_1', 'A client attaches to an independently deployed daemon', [
    example('DEC_1b', 'The badge shows the connection state without a device name through add, replace and removal'),
    example('DEC_1c', 'The daemon packager rejects an incomplete daemon payload'),
  ])]),
] }, {
  verify_DEC_1b() {
    // Source: the December 9 unified view decision: a custom node is a candidate only; nothing is selected.
    const local = { remotes: [] };
    const saved = withRemote(local, ' https://worker.example/tunnel/ ', 'first');
    const updated = withRemote(saved, 'https://worker.example/tunnel', 'replacement');
    expect(updated.remotes).toEqual([{ url: 'https://worker.example/tunnel', token: 'replacement' }]);
    expect(withoutRemote(updated, 'https://worker.example/tunnel')).toEqual(local);
    expect(() => withRemote(local, 'file:///tmp', '')).toThrow();
    const authenticatedUrl = new URL('https://worker.example');
    authenticatedUrl.username = 'operator';
    expect(() => withRemote(local, authenticatedUrl.href, '')).toThrow();
    // Source: the December 10 decision to show only a dot and the version in the sidebar footer.
    const badge = (props: { online: boolean; version?: string }) => renderToStaticMarkup(createElement(ConnectionBadge, props));
    expect(badge({ online: true, version: 'v2.0.30' })).toMatch(/bg-success[^>]*><\/span><span[^>]*>v2\.0\.30</);
    expect(badge({ online: false })).toMatch(/bg-muted-foreground\/50[^>]*><\/span><span[^>]*>离线</);
    expect(badge({ online: true, version: 'v2.0.30' })).not.toMatch(/Local|Remote|Disconnected|<strong|<svg/);
  },
  verify_DEC_1c() {
    const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts;
    expect(scripts['pack:daemon']).toBe('node tools/release/pack.mjs daemon');
    const dir = mkdtempSync(join(tmpdir(), '.dec-pack-'));
    try {
      expect(() => assertDaemonPayload(dir)).toThrow(/Missing daemon payload file/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  },
});
