import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { SystemResourceSampler } from '../lib/core/resources/sampler.mts'
import { fixedMachine } from './resource-fixtures.ts'
import { runWrenyardService } from '../lib/server-bootstrap/service.mts'

// The IPC suite shares its host with other test processes. Control admission
// inputs while leaving process attribution, the daemon and CLI entry points real.
const sampler = new SystemResourceSampler(resolveWrenyardStateRoot())
const machine = JSON.parse(process.env.WRENYARD_TEST_RESOURCE_SAMPLE ?? '{}')
process.exitCode = await runWrenyardService(process.argv.slice(2), { resourceSampler: {
  async sample() {
    const sample = await sampler.sample()
    return { ...sample, machine: { ...fixedMachine(machine), sampledAt: Date.now() } }
  },
} })
