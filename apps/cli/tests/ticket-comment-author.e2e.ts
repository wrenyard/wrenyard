import { expect, it, vi } from 'vitest'
import { createTicketDaemon, runCli } from './ticket-daemon.ts'

// Source: V2 comment wake, worker context and commit hygiene spec, CMW_1e.
it('CMW_1e records the CLI agent identity and defaults to local outside an agent session', async () => {
  const { start } = createTicketDaemon()
  await start()
  const created = await runCli(['ticket', 'create', '--title', 'Review the export preview', '--json'])
  expect(created.code, created.stderr).toBe(0)
  const { key } = created.json<{ key: string }>()

  vi.stubEnv('WRENYARD_AGENT_ACTOR', 'worker:abc')
  vi.stubEnv('WRENYARD_SCOPE', 'ticket')
  vi.stubEnv('WRENYARD_TICKET_KEY', key)
  const worker = await runCli(['ticket', 'comment', key.toLowerCase(), '--body', 'Updated the review evidence.'])
  expect(worker.code, worker.stderr).toBe(0)
  const unrelated = await runCli(['ticket', 'comment', `${key}0`, '--body', 'Unrelated note.'])
  expect(unrelated.code).not.toBe(0)
  expect(unrelated.stderr).toContain('Ticket-scoped agents')

  vi.stubEnv('WRENYARD_SCOPE', undefined)
  vi.stubEnv('WRENYARD_AGENT_ACTOR', undefined)
  const human = await runCli(['ticket', 'comment', key, '--body', 'Review the new preview.'])
  expect(human.code, human.stderr).toBe(0)

  const shown = await runCli(['ticket', 'show', key, '--json'])
  expect(shown.code, shown.stderr).toBe(0)
  expect(shown.json()).toMatchObject({ comments: [
    { id: 'c1', author: 'worker:abc', body: 'Updated the review evidence.' },
    { id: 'c2', author: 'local', body: 'Review the new preview.' },
  ] })
})
