// L3 half of workspace-root-docs.spec.ts: these tests start real child processes (git, sh, ps). The in-process cases stay in
// workspace-root-docs.spec.ts. docs/development.md describes the test tiers.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { startWorker } from '../lib/core/router/worker-runner.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { TicketSessionService } from '../lib/daemon/services/ticket-session-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import { workspaceSnapshot } from '../lib/daemon/services/workspace-snapshot.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Source: Workspace 2.0 spec, sections C1–C4. Documents live in the root
// library docs/<kind>/<date>/<slug>.md with the owning projects in their
// frontmatter; projects/<project>/docs stays readable during the migration.
let root: string, stateRoot: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-root-docs-')))
  stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  for (const project of ['wrenyard', 'gol']) {
    write(`projects/${project}/${project}.fmproj`, JSON.stringify({ name: project, description: `Sample ${project}`, hosts: { [hostname()]: root } }))
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function write(path: string, text: string): string {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

function localDate(daysAgo = 0): string {
  const date = new Date(Date.now() - daysAgo * 86400000)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function workspaceDocuments() {
  const persistence = createJsonlPersistence({ workspaceRoot: root, stateRoot })
  return new WorkspaceDocService(root, createDocumentAuthority({ workspaceRoot: root, stateRoot, persistence }))
}

function ticket(specPaths: string[]): TicketView {
  return TicketBoard.run(root, false, board => board.create({ title: 'Read the moved specification', project: 'wrenyard', spec_paths: specPaths }))
}

describe('Ticket spec paths', () => {
  const legacySpec = 'projects/wrenyard/docs/specs/2026-12-07-foo.md'
  const relocatedSpec = 'docs/specs/2026-12-07/foo.md'
  const body = '# Foo\n\nThe specification body.\n'

  it('lists the resolved path in the worker, coding and review prompts and reads it through spec_read', async () => {
    write(relocatedSpec, body)
    const view = ticket([legacySpec])
    const worktree = join(root, 'worktree')
    execFileSync('git', ['init', '-q', '-b', 'main', worktree])
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'init'], { cwd: worktree })
    const files = workerFiles(view.key, '0a1b2c3d', 1)
    mkdirSync(dirname(files.result_file), { recursive: true })
    const todo = { id: '0a1b2c3d', ticket_key: view.key, project: 'wrenyard', status: 'in_progress', attempt: 1, worktree_id: '0a1b2c3d', worktree_path: worktree,
      branch: 'wrenyard/0a1b2c3d', base_sha: '', candidate_commit: null, verified_commit: null, merged_commit: null,
      worker: { client: 'pi', model: 'ok/research', reasoning_effort: 'low', ...files } } as unknown as RuntimeTodoRecord
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root }, models: {
      default: { model: 'ok/research', reasoningEffort: 'low' }, worker: { model: 'ok/research', reasoningEffort: 'low' } } }, { configDir: root })
    // The scripted pi stands in for the model only: the ticket Bot turn calls the real spec_read tool bridge, every other run answers and exits.
    const pi = join(root, 'pi')
    writeFileSync(pi, `#!${process.execPath}\n${[
      "const { appendFileSync } = require('node:fs')",
      "const argv = process.argv.slice(2)",
      "if (process.env.FAKE_PI_ARGV_LOG) appendFileSync(process.env.FAKE_PI_ARGV_LOG, JSON.stringify(argv) + '\\n')",
      "const emit = record => process.stdout.write(JSON.stringify(record) + '\\n')",
      "const id = 'pi-root-docs'",
      "emit({ type: 'session', id, version: 3, cwd: process.cwd() })",
      "emit({ type: 'agent_start' })",
      "const answer = text => { emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } }); emit({ type: 'agent_end', messages: [] }) }",
      "if (process.env.WRENYARD_BOT_TOOL_URL) {",
      "  fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST', headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN },",
      "    body: JSON.stringify({ id: 'spec-read-1', name: 'spec_read', arguments: JSON.stringify({ path: process.env.WY_SPEC_PATH }) }) })",
      "    .then(async response => { answer(response.status + ' ' + await response.text()); process.exit(0) })",
      "} else { answer('hello from pi'); process.exit(0) }",
    ].join('\n')}\n`, { mode: 0o755 })
    const budget = await fixedBudget()
    const runtime = new PiRuntimeService({ readConfig, budget, resolveExecutable: async () => pi,
      env: { ...process.env, FAKE_PI_ARGV_LOG: join(root, 'argv.jsonl'), WY_SPEC_PATH: legacySpec } })
    const router = new TicketRouterService(root, readConfig, budget, runtime)
    const rpc = new RpcRouter()
    registerTicketHandlers(rpc, router, runtime, readConfig)
    const argv = (): string[][] => readFileSync(join(root, 'argv.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
    try {
      const launch = vi.spyOn(runtime, 'launch').mockResolvedValueOnce({ pid: 0 } as never)
      await startWorker(root, view, todo, runtime)
      launch.mockRestore()
      expect(readFileSync(join(dirname(files.result_file), 'worker-prompt.md'), 'utf8')).toContain(`\n\n## Spec paths\n${relocatedSpec}`)

      const { key } = await rpc.invoke('ticket.create', { title: 'Read the moved specification', spec_paths: [legacySpec] }) as { key: string }
      const reply = await rpc.invoke('ticket.chat.send', { key, message: 'Read the specification' }) as { text: string }
      // The bridge returns the spec_read result verbatim, so the Bot answer carries the relocated body.
      expect(reply.text).toBe(`200 ${body.trimEnd()}`)

      await rpc.invoke('ticket.transition', { key, to: 'in_progress' })
      const sessions = new TicketSessionService(root, router.engine.projects, runtime, readConfig)
      const settled = async (sessionId: string) => {
        await expect.poll(async () => (await sessions.list(key)).find(ref => ref.sessionId === sessionId)?.status, { timeout: 10_000 }).toBe('completed')
        return argv().at(-1)!
      }
      const coding = await sessions.start(key, { message: 'Discuss the specification' })
      const codingArgs = await settled(coding.sessionId)
      expect(codingArgs[codingArgs.indexOf('--append-system-prompt') + 1]).toContain(`Spec paths:\n${join(root, relocatedSpec)}`)
      const review = await sessions.start(key, { role: 'reviewer', focus: 'code', message: 'Check the implementation' })
      expect((await settled(review.sessionId)).at(-1)).toContain(`Spec paths:\n${join(root, relocatedSpec)}\n`)
    } finally {
      await router.stop()
      await runtime.shutdown()
    }
  })
})

describe('Session snapshot', () => {
  it('takes recent documents from the document service paths and dates them by their logical name', async () => {
    const [recent, stale] = [localDate(3), localDate(10)]
    write(`docs/specs/${recent}/fresh.md`, '---\nprojects: [wrenyard]\n---\n# Fresh\n')
    write(`docs/specs/${stale}/old.md`, '---\nprojects: [wrenyard]\n---\n# Old\n')
    write(`projects/gol/docs/reports/${localDate(1)}-legacy-report.md`, '# Legacy\n')
    const snapshot = await workspaceSnapshot(root, workspaceDocuments())
    expect(snapshot.projects.find(project => project.id === 'wrenyard')?.recentDocs).toEqual([{ path: `docs/specs/${recent}/fresh.md`, title: 'Fresh' }])
    expect(snapshot.projects.find(project => project.id === 'gol')?.recentDocs).toEqual([{ path: `projects/gol/docs/reports/${localDate(1)}-legacy-report.md`, title: 'Legacy' }])
  })
})
