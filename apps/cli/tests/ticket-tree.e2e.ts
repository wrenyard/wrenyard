import { expect, it } from 'vitest'
import { createTicketDaemon, runCli } from './ticket-daemon.ts'
import type { TicketResults } from '@wrenyard/daemon/protocol/methods/ticket'

it('ITS_1g renders the project tree, orphan stories and linked defects over daemon IPC', async () => {
  const { start, config } = createTicketDaemon()
  await start()
  async function ticket(...args: string[]) {
    const result = await runCli(['ticket', ...args, '--config', config])
    expect(result.code, result.stderr).toBe(0)
    return result
  }
  async function create(type: string, title: string, ...args: string[]) {
    const epicFields = type === 'epic' ? ['--background', '报表需求', '--goals', '完成报表', '--in-scope', '报表导出', '--out-of-scope', '其他功能', '--milestones', '完成导出'] : []
    return (await ticket('create', '--type', type, '--title', title, '--project', 'reports', '--json', ...epicFields, ...args)).json<{ key: string }>().key
  }
  const epic = await create('epic', 'Reporting')
  const story = await create('story', 'Export report', '--parent', epic, '--spec-test', 'Export::Format::CSV')
  const task = await create('subtask', 'Encode CSV', '--parent', story)
  const nested = await create('story', 'CSV format', '--parent', story)
  const nestedTask = await create('task', 'Quote fields', '--parent', nested)
  const orphan = await create('story', 'Archive reports')
  const bug = await create('bug', 'Missing totals', '--blocks', story)
  await ticket('create', '--type', 'story', '--title', 'Unbound story')
  const tree = (await ticket('tree', '--project', 'reports', '--json')).json<TicketResults['ticket.tree']>()
  expect(tree.roots).toMatchObject([{ key: epic, children: [{ key: story, children: [{ key: task }, { key: nested, children: [{ key: nestedTask }] }] }] }, { key: orphan }])
  expect(tree.bugs).toMatchObject([{ key: bug, affects: [story] }])
  const { stdout } = await ticket('tree', '--project', 'reports')
  const [nodes, bugs] = stdout.split('\n缺陷偏差\n')
  expect(nodes).toContain(`epic ${epic} Reporting [backlog] [0/2]\n  story ${story} Export report [backlog] [0/2]\n    subtask ${task}`)
  expect(nodes).toContain(`\n    story ${nested} CSV format [backlog] [0/1]\n      task ${nestedTask} Quote fields`)
  expect(nodes).not.toContain(bug)
  expect(bugs).toContain(`${bug} Missing totals [todo] → ${story}`)
  expect((await ticket('tree', '--project', 'none')).stdout).toContain('Unbound story')
})

// Source: Story four-state lifecycle specification, section 3.1.
it('archives, filters and refuses to reopen a Story through the CLI', async () => {
  const daemon = createTicketDaemon()
  await daemon.start()
  async function ticket(...args: string[]) {
    const result = await runCli(['ticket', ...args, '--config', daemon.config])
    expect(result.code, result.stderr).toBe(0)
    return result
  }
  const epic = (await ticket('create', '--type', 'epic', '--title', 'Reporting', '--background', '报表需求', '--goals', '完成报表', '--in-scope', '报表导出', '--out-of-scope', '其他功能', '--milestones', '完成导出', '--json')).json<TicketResults['ticket.create']>()
  const { key } = (await ticket('create', '--type', 'story', '--title', 'Export CSV', '--parent', epic.key, '--json'))
    .json<TicketResults['ticket.create']>()
  const active = (await ticket('tree')).stdout
  expect(active).toContain(`epic ${epic.key} Reporting [backlog] [0/0]`)
  expect(active).toContain(`story ${key} Export CSV [backlog] [0/0]`)
  await ticket('transition', key, 'cancelled', '--reason', '范围调整')
  expect((await ticket('show', key)).stdout).toContain('Cancelled reason: 范围调整')
  expect((await ticket('tree')).stdout).not.toContain('Export CSV')
  expect((await ticket('tree', '--include-archived')).stdout).toContain(`story ${key} Export CSV [cancelled: 范围调整]`)
  expect((await ticket('list', '--type', 'story', '--no-include-archived', '--json')).json()).toMatchObject({ total: 0 })
  expect((await ticket('list', '--type', 'story', '--include-archived', '--json')).json()).toMatchObject({ total: 1, tickets: [{ key }] })
  const reopen = await runCli(['ticket', 'reopen', key, '--json', '--config', daemon.config])
  expect(reopen.code).toBe(1)
  expect(reopen.stderr).toContain('已关闭的 Story 不可重新打开')
  expect((await ticket('show', key)).stdout).toContain('Cancelled reason: 范围调整')
  expect((await ticket('tree')).stdout).not.toContain(`story ${key} Export CSV [in_progress]`)
})
