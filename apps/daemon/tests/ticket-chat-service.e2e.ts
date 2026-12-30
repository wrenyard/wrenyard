import { execFileSync } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TicketChatListResult } from '@wrenyard/protocol/workspace'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { AgentExecutor } from "../lib/daemon/execution/index.mts"
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

let root: string, workspace: string, checkout: string, rpc: RpcRouter, sha: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim()

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ticket-chat-service-'))
  workspace = join(root, 'workspace')
  checkout = join(root, 'checkout')
  vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
  git('init', '-qb', 'main', checkout)
  git('-C', checkout, '-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'Add the caption')
  sha = git('-C', checkout, 'rev-parse', 'HEAD')
  const project = join(workspace, 'projects', 'sample')
  await mkdir(project, { recursive: true })
  await writeFile(join(project, 'sample.wyproj'), JSON.stringify({ name: 'sample', description: 'Ticket chat fixture',
    hosts: { [hostname()]: checkout }, git: { default_branch: 'main' } }))
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: workspace })
  const runtime = new AgentExecutor({ readConfig })
  const service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
  rpc = new RpcRouter()
  registerTicketHandlers(rpc, service, runtime, readConfig)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function withHandoff(commit: string) {
  const { key } = await rpc.invoke('ticket.create', { project: 'sample', title: 'Export the caption' }) as { key: string }
  TicketBoard.run(workspace, false, board => board.recordCiRun(key, {
    seq: 1, phase: 'handoff', commit, started_at: new Date().toISOString(),
    items: [{ source: 'ticket', command: 'git status', status: 'passed', exit: 0, duration_ms: 10, log_uri: 'state://evidence/ci.jsonl' }],
  }))
  return key
}

async function thread(key: string) {
  const { messages } = await rpc.invoke('ticket.chat.list', { key }) as TicketChatListResult
  return messages
}

describe('ticket chat commit events', () => {
  // WIN-HIDE-1: a polled ticket thread reads Git subjects without opening a Windows console.
  it('shows the commit subject and hides the Git console during the lookup', async () => {
    const key = await withHandoff(sha)
    const spawnStart = channel('tracing:child_process.spawn:start')
    const launches: { args: string[]; windowsHide?: boolean }[] = []
    const observe = (message: unknown) => {
      const { args, windowsHide } = (message as { options: (typeof launches)[number] }).options
      launches.push({ args, windowsHide })
    }
    spawnStart.subscribe(observe)
    try {
      expect(await thread(key)).toContainEqual(expect.objectContaining({ event: { kind: 'commit', sha, subject: 'Add the caption' } }))
      expect(launches).toContainEqual(expect.objectContaining({
        args: ['git', '-c', 'checkout.workers=1', 'log', '-1', '--format=%s', sha],
        windowsHide: true,
      }))
    } finally { spawnStart.unsubscribe(observe) }
  })

  // WIN-HIDE-1: a commit that Git cannot read still appears in the thread by hash.
  it('shows the hash when Git cannot find the commit', async () => {
    const missing = '0'.repeat(40)
    expect(await thread(await withHandoff(missing))).toContainEqual(expect.objectContaining({
      event: { kind: 'commit', sha: missing, subject: '' },
    }))
  })
})
