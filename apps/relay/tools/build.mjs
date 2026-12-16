import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Bundles the relay and its dependencies into one ESM file that needs only Node.
// The optional native accelerators of `ws` stay external: `ws` looks them up at
// runtime and works without them.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await build({
  entryPoints: [join(root, 'lib', 'main.mts')],
  outfile: join(dist, 'relay.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: false,
  // Bundled CommonJS dependencies still require Node built-ins at runtime.
  banner: { js: "import { createRequire as __wrenyardCreateRequire } from 'node:module'; const require = __wrenyardCreateRequire(import.meta.url);" },
  external: ['bufferutil', 'utf-8-validate'],
  logLevel: 'info',
});
