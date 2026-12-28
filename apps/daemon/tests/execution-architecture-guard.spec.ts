// Execution-layer architecture boundary guard tests.
import { execFileSync } from 'node:child_process'
import path, { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { executionBoundaryErrors } from '../../../tools/execution-boundary.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function checkFiles(files: Record<string, string>): string[] {
  const map = new Map(
    Object.entries(files).map(([file, text]) => [
      file,
      ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true),
    ]),
  )
  return executionBoundaryErrors(map, (from: string, spec: string) => {
    if (!spec.startsWith('.')) return null
    return posix.normalize(posix.join(posix.dirname(from), spec))
  })
}

describe('ST-1: execution-layer architecture boundary gate (positive & repo-wide)', () => {
  it('allows valid facade/contract imports, driver-private client imports, and non-role execution code', () => {
    const errors = checkFiles({
      'apps/daemon/lib/daemon/services/worker-service.mts': [
        "import { AgentExecutor, LiveTurns, RunRegistry } from '../execution/index.mts'",
        "import type { AgentRunSpec, AgentEvent } from '../execution/contract.mts'",
        'export type UsesFacade = [AgentExecutor, LiveTurns, RunRegistry, AgentRunSpec, AgentEvent]',
      ].join('\n'),
      'apps/daemon/lib/daemon/execution/index.mts': [
        "import { PiDriver } from './drivers/pi/index.mts'",
        "import { AcpDriver } from './drivers/acp/index.mts'",
        "import { LiveTurns } from './live-turn.mts'",
        'export { PiDriver, AcpDriver, LiveTurns }',
      ].join('\n'),
      'apps/daemon/lib/daemon/execution/drivers/pi/index.mts': [
        "import { listPiModels } from '@wrenyard/client-pi'",
        "import { buildPiArgs } from './pi-args.mts'",
        "import { CanonicalEventLog } from '../../canonical-log.mts'",
        'export { listPiModels, buildPiArgs, CanonicalEventLog }',
      ].join('\n'),
      'apps/daemon/lib/daemon/execution/drivers/acp/index.mts': [
        "import { AcpAgent } from '@wrenyard/client-acp'",
        "import { AcpRun } from './acp-run.mts'",
        "import { CanonicalEventLog } from '../../canonical-log.mts'",
        'export { AcpAgent, AcpRun, CanonicalEventLog }',
      ].join('\n'),
      'apps/daemon/lib/daemon/execution/contract.mts': [
        'export interface AgentConcurrencySpec {',
        "  readonly pool: 'compute' | 'interactive'",
        "  readonly processWork?: 'worker' | 'reviewer' | 'bot'",
        "  readonly budgetClass?: 'worker' | 'reviewer' | 'bot'",
        '}',
        'export function validateSpec(spec: Record<string, unknown>) {',
        "  if ('role' in spec && spec.role !== undefined) throw new Error('no role')",
        '}',
      ].join('\n'),
      'apps/daemon/lib/daemon/execution/canonical-log.mts': [
        'export function handleMessage(role: string) {',
        "  if (role === 'assistant' || role === 'user' || role === 'toolResult') return true",
        '  return false',
        '}',
      ].join('\n'),
      // Tests are outside production runtime boundary enforcement.
      'apps/daemon/tests/some-driver.spec.ts': [
        "import { fakeAgent } from '@wrenyard/client-acp/testing'",
        "import { PiDriver } from '../lib/daemon/execution/drivers/pi/index.mts'",
        'export { fakeAgent, PiDriver }',
      ].join('\n'),
    })
    expect(errors).toEqual([])
  })

  it('passes check-architecture.mjs on the real repository cleanly', () => {
    const stdout = execFileSync(process.execPath, [path.join(REPO_ROOT, 'tools', 'check-architecture.mjs')], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    expect(stdout).toContain('architecture check OK')
  })
})

describe('ST-2: negative interception across all 4 execution-layer red lines', () => {
  it('Rule 1: blocks @wrenyard/client-pi and @wrenyard/client-acp imports outside execution/drivers/*', () => {
    const errors = checkFiles({
      'apps/daemon/lib/daemon/services/bad-pi.mts': [
        "import { listPiModels } from '@wrenyard/client-pi'",
        "import type { PiModelList } from '@wrenyard/client-pi'",
        "export { resolveBundledPiExecutable } from '@wrenyard/client-pi'",
        "export async function load() { return import('@wrenyard/client-pi') }",
      ].join('\n'),
      'apps/daemon/lib/core/router/bad-acp.mts': [
        "import { AcpAgent } from '@wrenyard/client-acp'",
        "const mod = require('@wrenyard/client-acp/testing')",
        "type T = import('@wrenyard/client-acp').AcpClientDefinition",
        'export { AcpAgent, mod }',
        'export type { T }',
      ].join('\n'),
      'apps/daemon/lib/daemon/execution/index.mts': [
        "import { listPiModels } from '@wrenyard/client-pi'",
        "import { AcpAgent } from '@wrenyard/client-acp'",
        'export { listPiModels, AcpAgent }',
      ].join('\n'),
      // Cross-driver leakage is also blocked.
      'apps/daemon/lib/daemon/execution/drivers/pi/cross.mts': "import { AcpAgent } from '@wrenyard/client-acp'\nexport { AcpAgent }",
      'apps/daemon/lib/daemon/execution/drivers/acp/cross.mts': "import { listPiModels } from '@wrenyard/client-pi'\nexport { listPiModels }",
      // Upper-layer CLI modules must also go through the execution facade, never @wrenyard/client-pi directly.
      'apps/cli/src/commands/bad-cli-pi.mts': "import { inspectPi, listPiModels } from '@wrenyard/client-pi'\nexport { inspectPi, listPiModels }",
      'apps/cli/src/bad-cli-service.mts': "import { resolveBundledPiExecutable } from '@wrenyard/client-pi'\nexport { resolveBundledPiExecutable }",
    })

    expect(errors.filter(e => e.includes('[client-isolation]'))).toHaveLength(13)
    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining('apps/daemon/lib/daemon/services/bad-pi.mts:1: execution boundary violation [client-isolation]'),
      expect.stringContaining('apps/daemon/lib/core/router/bad-acp.mts:1: execution boundary violation [client-isolation]'),
      expect.stringContaining('apps/daemon/lib/daemon/execution/index.mts:1: execution boundary violation [client-isolation]'),
      expect.stringContaining('apps/daemon/lib/daemon/execution/index.mts:2: execution boundary violation [client-isolation]'),
      expect.stringContaining('apps/daemon/lib/daemon/execution/drivers/pi/cross.mts:1: execution boundary violation [client-isolation]'),
      expect.stringContaining('apps/daemon/lib/daemon/execution/drivers/acp/cross.mts:1: execution boundary violation [client-isolation]'),
      expect.stringContaining('apps/cli/src/commands/bad-cli-pi.mts:1: execution boundary violation [client-isolation]'),
      expect.stringContaining('apps/cli/src/bad-cli-service.mts:1: execution boundary violation [client-isolation]'),
    ]))
  })

  it('Rule 2: blocks direct imports of execution/drivers/* from upper layers and non-facade modules', () => {
    const errors = checkFiles({
      'apps/daemon/lib/daemon/services/direct-driver.mts': [
        "import { PiDriver } from '../execution/drivers/pi/index.mts'",
        "import type { AcpRun } from '../execution/drivers/acp/acp-run.mts'",
        "export { buildPiArgs } from '../execution/drivers/pi/pi-args.mts'",
        "export const dyn = () => import('../execution/drivers/acp/index.mts')",
        "const req = require('../execution/drivers/pi/session-repair.mts')",
        'export { PiDriver, req }',
        'export type { AcpRun }',
      ].join('\n'),
      'apps/daemon/lib/daemon/execution/live-turn.mts': "import { PiDriver } from './drivers/pi/index.mts'\nexport { PiDriver }",
      'apps/daemon/lib/daemon/execution/drivers/pi/leak.mts': "import { AcpDriver } from '../acp/index.mts'\nexport { AcpDriver }",
    })

    expect(errors.filter(e => e.includes('[driver-direct-import]'))).toHaveLength(7)
    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining('apps/daemon/lib/daemon/services/direct-driver.mts:1: execution boundary violation [driver-direct-import]'),
      expect.stringContaining('apps/daemon/lib/daemon/services/direct-driver.mts:2: execution boundary violation [driver-direct-import]'),
      expect.stringContaining('apps/daemon/lib/daemon/services/direct-driver.mts:3: execution boundary violation [driver-direct-import]'),
      expect.stringContaining('apps/daemon/lib/daemon/services/direct-driver.mts:4: execution boundary violation [driver-direct-import]'),
      expect.stringContaining('apps/daemon/lib/daemon/services/direct-driver.mts:5: execution boundary violation [driver-direct-import]'),
      expect.stringContaining('apps/daemon/lib/daemon/execution/live-turn.mts:1: execution boundary violation [driver-direct-import]'),
      expect.stringContaining('apps/daemon/lib/daemon/execution/drivers/pi/leak.mts:1: execution boundary violation [driver-direct-import]'),
    ]))
  })

  it('Rule 3: blocks upper layers bypassing execution/index.mts and execution/contract.mts', () => {
    const errors = checkFiles({
      'apps/daemon/lib/daemon/services/facade-bypass.mts': [
        "import { LiveTurns } from '../execution/live-turn.mts'",
        "import { readCanonicalEvents } from '../execution/canonical-log.mts'",
        "import type { RunRecord } from '../execution/run-registry.mts'",
        "export { ifSessionFile } from '../execution/session-io.mts'",
        "export const loadPause = () => import('../execution/upstream-pause.mts')",
        "const red = require('../execution/redaction.mts')",
        "type Eff = import('../execution/tool-effects.mts').ToolEffects",
        'export { LiveTurns, readCanonicalEvents, red }',
        'export type { RunRecord, Eff }',
      ].join('\n'),
    })

    expect(errors.filter(e => e.includes('[facade-bypass]'))).toHaveLength(7)
    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining('apps/daemon/lib/daemon/services/facade-bypass.mts:1: execution boundary violation [facade-bypass]'),
      expect.stringContaining('apps/daemon/lib/daemon/services/facade-bypass.mts:2: execution boundary violation [facade-bypass]'),
      expect.stringContaining('apps/daemon/lib/daemon/services/facade-bypass.mts:3: execution boundary violation [facade-bypass]'),
      expect.stringContaining('apps/daemon/lib/daemon/services/facade-bypass.mts:4: execution boundary violation [facade-bypass]'),
      expect.stringContaining('apps/daemon/lib/daemon/services/facade-bypass.mts:5: execution boundary violation [facade-bypass]'),
      expect.stringContaining('apps/daemon/lib/daemon/services/facade-bypass.mts:6: execution boundary violation [facade-bypass]'),
      expect.stringContaining('apps/daemon/lib/daemon/services/facade-bypass.mts:7: execution boundary violation [facade-bypass]'),
    ]))
  })

  it('Rule 4: blocks ModelRoleSlot, resolveRoleLaunch*, roleAllowsAcp, and business-role branches inside apps/daemon/lib/daemon/execution/**', () => {
    const errors = checkFiles({
      'apps/daemon/lib/daemon/execution/bad-slot.mts': [
        "import type { ModelRoleSlot } from '../../config/endpoint.mts'",
        'export function route(slot: ModelRoleSlot) { return slot }',
      ].join('\n'),
      'apps/daemon/lib/daemon/execution/bad-role-helpers.mts': [
        "import { resolveRoleLaunchModel, resolveRoleLaunchChain, roleAllowsAcp } from '../../config/endpoint.mts'",
        "import * as endpoint from '../../config/endpoint.mts'",
        'export function pick(cfg: unknown) {',
        '  const primary = resolveRoleLaunchModel(cfg as never, "default")',
        '  const chain = resolveRoleLaunchChain(cfg as never, "default")',
        '  const ok = roleAllowsAcp("default")',
        '  const custom = endpoint.resolveRoleLaunchCustom?.(cfg)',
        "  const indexed = endpoint['roleAllowsAcp']",
        '  return { primary, chain, ok, custom, indexed }',
        '}',
      ].join('\n'),
      'apps/daemon/lib/daemon/execution/bad-branches.mts': [
        'export function handle(role: string, owner: { kind: string }) {',
        "  if (role === 'worker') return 1",
        "  if ('reviewer' !== role) return 2",
        '  switch (role) {',
        "    case 'planner': return 3",
        "    case 'ticket-bot': return 4",
        '  }',
        "  if (['worker', 'reviewer'].includes(role)) return 5",
        "  const set = new Set(['planner', 'ticket-bot'])",
        '  if (set.has(role)) return 6',
        "  if (owner.kind === 'custom') return 7",
        '  switch (owner.kind) { default: return 8 }',
        '}',
      ].join('\n'),
      'apps/daemon/lib/daemon/execution/drivers/pi/bad-table.mts': [
        'export const TABLE = {',
        '  worker: () => 1,',
        "  'ticket-bot': () => 2,",
        '}',
        "export const MAP = new Map([['reviewer', 1], ['planner', 2]])",
      ].join('\n'),
    })

    expect(errors.filter(e => e.includes('[role-coupling]'))).toEqual(expect.arrayContaining([
      expect.stringContaining('bad-slot.mts:1: execution boundary violation [role-coupling]: execution layer must not import or reference ModelRoleSlot'),
      expect.stringContaining('bad-role-helpers.mts:1: execution boundary violation [role-coupling]: execution layer must not import or reference resolveRoleLaunchModel'),
      expect.stringContaining('bad-role-helpers.mts:1: execution boundary violation [role-coupling]: execution layer must not import or reference resolveRoleLaunchChain'),
      expect.stringContaining('bad-role-helpers.mts:1: execution boundary violation [role-coupling]: execution layer must not import or reference roleAllowsAcp'),
      expect.stringContaining('bad-role-helpers.mts:4: execution boundary violation [role-coupling]: execution layer must not import or reference resolveRoleLaunchModel'),
      expect.stringContaining('bad-role-helpers.mts:5: execution boundary violation [role-coupling]: execution layer must not import or reference resolveRoleLaunchChain'),
      expect.stringContaining('bad-role-helpers.mts:6: execution boundary violation [role-coupling]: execution layer must not import or reference roleAllowsAcp'),
      expect.stringContaining('bad-role-helpers.mts:7: execution boundary violation [role-coupling]: execution layer must not import or reference resolveRoleLaunchCustom'),
      expect.stringContaining('bad-role-helpers.mts:8: execution boundary violation [role-coupling]: execution layer must not import or reference roleAllowsAcp'),
      expect.stringContaining('bad-branches.mts:2: execution boundary violation [role-coupling]: execution layer must not branch on business role "worker"'),
      expect.stringContaining('bad-branches.mts:3: execution boundary violation [role-coupling]: execution layer must not branch on business role "reviewer"'),
      expect.stringContaining('bad-branches.mts:5: execution boundary violation [role-coupling]: execution layer must not branch on business role case "planner"'),
      expect.stringContaining('bad-branches.mts:6: execution boundary violation [role-coupling]: execution layer must not branch on business role case "ticket-bot"'),
      expect.stringContaining('bad-branches.mts:8: execution boundary violation [role-coupling]: execution layer must not branch on business roles (worker, reviewer)'),
      expect.stringContaining('bad-branches.mts:9: execution boundary violation [role-coupling]: execution layer must not enumerate business roles (planner, ticket-bot)'),
      expect.stringContaining('bad-branches.mts:11: execution boundary violation [role-coupling]: execution layer must not branch on owner.kind'),
      expect.stringContaining('bad-branches.mts:12: execution boundary violation [role-coupling]: execution layer must not switch on owner.kind'),
      expect.stringContaining('bad-table.mts:2: execution boundary violation [role-coupling]: execution layer must not dispatch by business role key "worker"'),
      expect.stringContaining('bad-table.mts:3: execution boundary violation [role-coupling]: execution layer must not dispatch by business role key "ticket-bot"'),
      expect.stringContaining('bad-table.mts:5: execution boundary violation [role-coupling]: execution layer must not dispatch by business role key "reviewer"'),
      expect.stringContaining('bad-table.mts:5: execution boundary violation [role-coupling]: execution layer must not dispatch by business role key "planner"'),
    ]))
  })
})
