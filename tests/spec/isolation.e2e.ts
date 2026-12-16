import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, expect } from 'vitest'
import { defineSpecSuite, example, feature, property, rule } from './_suite.ts'
import { Sandbox } from './_sandbox.ts'

// Source: Step 1 spec tests baseline, rules ISO_2 and ISO_3. These items run the architecture and licensing
// tools in a child process; ISO_2b is in isolation.spec.ts.
const SPEC = { name: 'isolation', features: [
  feature('Zero Active Reference To Legacy', [rule('ISO_2', 'Active packages and tests have no retired dependencies or imports', [
    property('ISO_2a', 'All active manifests and source imports pass isolation scanning'),
  ])]),
  feature('Architecture Gate Enforces Isolation', [rule('ISO_3', 'Enforce the architecture and licensing gates', [
    example('ISO_3a', 'The real workspace passes both gates with zero cycles'),
  ])]),
] }
let box: Sandbox
beforeAll(async () => { box = new Sandbox(); await box.init() })
afterAll(() => box.dispose())
defineSpecSuite(SPEC, { verify_ISO_2a, verify_ISO_3a })

function architecture() {
  return execFileSync(process.execPath, ['tools/check-architecture.mjs'], { encoding: 'utf8', env: box.env })
}
function verify_ISO_2a() {
  // The production gate walks manifest edges and the TypeScript AST (including root tests).
  expect(architecture()).toContain('0 isolation violations')
}
function verify_ISO_3a() {
  expect(architecture()).toContain('0 package cycles')
  expect(execFileSync(process.execPath, ['tools/release/verify-legal.mjs'], { encoding: 'utf8', env: box.env })).toContain('verify-legal: OK')
}
