import { expect, it } from 'vitest'
import { packageTestPlan } from './test-package.mjs'

const spec = 'apps/daemon/tests/message-addressing.spec.ts'

it.each([
  { args: [], files: ['apps/daemon/tests'] },
  { args: [spec], files: [spec] },
  { args: ['--', 'tests/message-addressing.spec.ts'], files: [spec] },
  { args: ['.\\tests\\message-addressing.spec.ts', 'apps\\daemon\\tests\\ci-reuse.spec.ts'], files: [spec, 'apps/daemon/tests/ci-reuse.spec.ts'] },
  { args: ['--project', 'e2e', 'tests/example.e2e.ts'], files: ['apps/daemon/tests/example.e2e.ts'] },
])('selects only the requested spec filters for $args', ({ args, files }) => {
  expect(packageTestPlan('apps\\daemon', args)).toMatchObject({ files, options: { project: ['spec'] } })
})
