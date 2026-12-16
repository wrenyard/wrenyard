import { resolve } from 'node:path';
import { build } from 'esbuild';

// SEA entry: the complete CLI as one CommonJS bundle. The executable sits at the
// suite root, so module-relative paths resolve from process.execPath (`__filename`
// in a SEA). The daemon itself is never loaded by the CLI: `daemon run` starts
// the bundled daemon with the suite's Node runtime.
await build({
  absWorkingDir: resolve(import.meta.dirname, '..'),
  entryPoints: ['src/index.mts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  outfile: 'dist/wrenyard-sea.cjs',
  sourcemap: false,
  banner: { js: "const __wrenyardImportMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
  define: {
    'import.meta.url': '__wrenyardImportMetaUrl',
    __WRENYARD_BUNDLE_SUITE_ROOT__: JSON.stringify('.'),
  },
  external: ['@wrenyard/daemon/bootstrap'],
  logLevel: 'info',
});

// Lightweight local entry: the same CLI as one ESM file run by the host's Node.
// The file sits at the suite root, so the suite root is its own directory.
await build({
  absWorkingDir: resolve(import.meta.dirname, '..'),
  entryPoints: ['src/index.mts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  outfile: 'dist/cli.mjs',
  sourcemap: false,
  banner: { js: "import { createRequire as __wrenyardCreateRequire } from 'node:module'; const require = __wrenyardCreateRequire(import.meta.url);" },
  define: { __WRENYARD_BUNDLE_SUITE_ROOT__: JSON.stringify('.') },
  external: ['@wrenyard/daemon/bootstrap'],
  logLevel: 'info',
});
