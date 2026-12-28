import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Test fixtures use isolated daemons and supply their own identities when needed.
// Keep the launching ticket worker's identity out of the test process.
delete process.env.WRENYARD_SCOPE
delete process.env.WRENYARD_AGENT_ACTOR

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./apps/web/src', import.meta.url)) } },
  test: {
    setupFiles: ['tests/spec/_test-env.ts'],
    maxWorkers: 2,
    reporters: ['default'],
    passWithNoTests: true,
    // `pnpm test` runs the spec project: in-process unit and contract tests (`*.spec.ts`, `*.spec.tsx`).
    // `pnpm test:e2e` runs the e2e project: tests that start real processes (`*.e2e.ts`, `*.e2e.tsx`).
    // A plain `vitest run <file>` finds the file in either project.
    projects: [
      {
        extends: true,
        test: {
          name: 'spec',
          include: [
            'apps/web/tests/**/*.spec.tsx',
            'apps/**/tests/**/*.spec.ts',
            'packages/**/tests/**/*.spec.ts',
            'tests/spec/**/*.spec.ts',
            'tools/**/*.spec.ts',
          ],
        },
      },
      {
        extends: true,
        test: {
          name: 'e2e',
          testTimeout: 30_000,
          retry: 1,
          include: [
            'apps/web/tests/**/*.e2e.tsx',
            'apps/**/tests/**/*.e2e.ts',
            'packages/**/tests/**/*.e2e.ts',
            'tests/spec/**/*.e2e.ts',
            'tools/**/*.e2e.ts',
          ],
        },
      },
    ],
  },
})
