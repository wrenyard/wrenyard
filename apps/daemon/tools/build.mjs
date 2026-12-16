import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Bundles the daemon and its npm dependencies into dist/daemon.mjs.
// SQLite comes from the node:sqlite built-in at runtime.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
const worker = await build({
  entryPoints: [join(root, 'lib', 'db', 'database-worker.mts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  write: false,
});
await build({
  entryPoints: [join(root, 'lib', 'main.mts')],
  outfile: join(dist, 'daemon.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: 'external',
  // Bundled CommonJS dependencies still require Node built-ins at runtime.
  banner: { js: "import { createRequire as __wrenyardCreateRequire } from 'node:module'; const require = __wrenyardCreateRequire(import.meta.url);" },
  define: {
    __WRENYARD_BUNDLE_SUITE_ROOT__: JSON.stringify('..'),
    __WRENYARD_DATABASE_WORKER__: JSON.stringify(worker.outputFiles[0].text),
  },
  // The optional native accelerators of `ws` stay external: `ws` looks them up at runtime and works without them.
  external: ['bufferutil', 'utf-8-validate'],
  logLevel: 'info',
});
await writeFile(join(dist, 'package.json'), `${JSON.stringify({
  name: '@wrenyard/daemon-bundle',
  private: true,
  type: 'module',
}, null, 2)}\n`);
