import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { afterAll, beforeAll, expect } from 'vitest'
import { loadWrenyardServiceConfig, MODEL_ROLE_SLOTS, resolveRoleModel } from '../../apps/daemon/lib/config/index.mts'
import { Sandbox, closeServer, listen } from './_sandbox.ts'
import { defineSpecSuite, example, feature, rule } from './_suite.ts'

// Source: Step 1 spec tests baseline, rules MAG_1 through MAG_3.
const SPEC = { name: 'magpie-astra-routing', features: [
  feature('Configured Models For Execution', [rule('MAG_1', 'Resolve configured role choices or inherit Pi defaults', [
    example('MAG_1a', 'Endpoint-only configuration leaves model choice to Pi'),
    example('MAG_1b', 'An explicit worker model and reasoning level win'),
  ])]),
  feature('Pi Discovery And Model Metadata', [rule('MAG_2', 'Normalize Magpie model discovery metadata', [
    example('MAG_2a', 'Pi reports the group ID, context, output limit and image support'),
  ])]),
  feature('Historical Gateway Configuration', [rule('MAG_3', 'Start the daemon without binding the configured gateway port', [
    example('MAG_3a', 'A running daemon leaves the configured legacy gateway port free'),
  ])]),
] }
let box: Sandbox
let port: number
beforeAll(async () => {
  box = new Sandbox()
  const reservation = createServer()
  port = await listen(reservation)
  await closeServer(reservation)
  await box.init({ gateway: { portMode: 'fixed', port }, models: { default: { model: 'magpie/group/worker' } } })
  await box.start()
}, 40_000)
afterAll(() => box.dispose(), 50_000)
defineSpecSuite(SPEC, { verify_MAG_1a, verify_MAG_1b, verify_MAG_2a, verify_MAG_3a })

async function verify_MAG_1a() {
  const configPath = join(box.root, 'endpoint-only.json')
  writeFileSync(configPath, JSON.stringify({ endpoint: { url: 'invalid' } }))
  const config = loadWrenyardServiceConfig(configPath, { env: box.env })
  for (const role of ['default', ...MODEL_ROLE_SLOTS] as const) {
    expect(resolveRoleModel(config, role).model).toBe('pi-default')
  }
}
async function verify_MAG_1b() {
  const explicit = new Sandbox()
  try {
    await explicit.init({ models: { worker: { model: 'group/worker', reasoningEffort: 'medium' } } })
    const config = loadWrenyardServiceConfig(explicit.config, { env: explicit.env })
    expect(resolveRoleModel(config, 'worker')).toEqual({ model: 'pi:group/worker', reasoningEffort: 'medium' })
  } finally { await explicit.dispose() }
}
async function verify_MAG_2a() {
  const connection = await box.rpc<{ models: unknown[] }>('gateway.connection')
  expect(Object.keys(connection)).toEqual(['models'])
  expect(connection.models).toContainEqual(expect.objectContaining({ publicId: 'pi:magpie/group/worker', provider: 'magpie',
    id: 'group/worker', contextWindow: 200000, maxOutputTokens: 32000, capabilities: ['text', 'image'] }))
  expect(await box.rpc('gateway.settings')).toEqual({ defaultWorkerModel: 'pi:magpie/group/worker' })
}
async function verify_MAG_3a() {
  expect(await box.rpc('daemon.status')).toMatchObject({ ok: true })
  const probe = createServer()
  try { expect(await listen(probe, port)).toBe(port) } finally { if (probe.listening) await closeServer(probe) }
}
