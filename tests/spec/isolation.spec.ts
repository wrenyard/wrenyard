import { existsSync, readFileSync } from 'node:fs'
import { expect } from 'vitest'
import { defineSpecSuite, example, feature, rule } from './_suite.ts'

// Source: Step 1 spec tests baseline, rule ISO_2. The gates that run the architecture and licensing
// tools in a child process (ISO_2a, ISO_3) are in isolation.e2e.ts.
const SPEC = { name: 'isolation', features: [
  feature('Zero Active Reference To Legacy', [rule('ISO_2', 'Active packages and tests have no retired dependencies or imports', [
    example('ISO_2b', 'The obsolete provider and multi-client directories are gone'),
  ])]),
] }
defineSpecSuite(SPEC, { verify_ISO_2b })

function verify_ISO_2b() {
  for (const dir of ['packages/providers', 'packages/agent/clients', 'packages/ai/provider']) expect(existsSync(dir), dir).toBe(false)
  expect(JSON.parse(readFileSync('packages/agent/client-pi/package.json', 'utf8')).name).toBe('@wrenyard/client-pi')
}
