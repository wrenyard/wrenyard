import { posix, relative, resolve } from 'node:path';
import { parseCLI, startVitest } from 'vitest/node';

export function packageTestPlan(packageDir, argv) {
  // pnpm may forward the separator. Vitest would ignore the file filters after it.
  const args = argv.filter((arg) => arg !== '--');
  const { filter, options } = parseCLI(['vitest', 'run', ...args]);
  const dir = packageDir.replaceAll('\\', '/');
  // Vitest unions positional filters, so the directory is only a fallback.
  const files = filter.length ? filter.map((file) => {
    const path = posix.normalize(file.replaceAll('\\', '/'));
    return path.startsWith('apps/') ? path : posix.join(dir, path);
  }) : [`${dir}/tests`];
  return { files, options: { ...options, project: ['spec'] } };
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..');
  const { files, options } = packageTestPlan(relative(root, process.cwd()), process.argv.slice(2));
  process.chdir(root);
  await startVitest('test', files, options);
}
