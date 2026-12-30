import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))

import { handleTicket } from '../src/commands/ticket.mts'

const result = { key: 'TKT-1', title: '结构化单据', status: 'backlog', resolution: null }
let ticketRequest: ReturnType<typeof vi.fn>

beforeEach(() => {
  ticketRequest = vi.fn().mockResolvedValue(result)
  connect.mockResolvedValue({ ticketRequest, close: vi.fn() })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  connect.mockReset()
})

async function expectRejected(args: string[]) {
  expect(await handleTicket([...args, '--config', 'test-config.json'])).toBe(1)
  expect(connect).not.toHaveBeenCalled()
  expect(ticketRequest).not.toHaveBeenCalled()
}

it('ST-7 rejects incomplete Epic creation before the request', async () => {
  await expectRejected(['create', '--type', 'epic', '--title', '结构化史诗'])
})

it('ST-7 rejects human input on Epic creation before the request', async () => {
  await expectRejected(['create', '--type', 'epic', '--title', '结构化史诗', '--human-input', '原话'])
})

it('ST-7 rejects an AC with fewer than three segments before the request', async () => {
  await expectRejected(['create', '--type', 'story', '--user-value', '用户价值', '--ac', 'a::b'])
})

it('ST-7 sends Story structured fields in the create request', async () => {
  expect(await handleTicket(['create', '--type', 'story', '--title', '结构化故事', '--user-value', '用户价值', '--ac', 'g::w::t', '--config', 'test-config.json'])).toBe(0)
  expect(ticketRequest).toHaveBeenCalledWith('ticket.create', expect.objectContaining({
    type: 'story',
    story_fields: { user_value: '用户价值', acceptance_criteria: [{ given: 'g', when: 'w', then: 't' }] },
  }))
})

it('ST-7 sends only the Epic field supplied by a partial update', async () => {
  expect(await handleTicket(['update', 'TKT-1', '--milestones', '新里程碑', '--config', 'test-config.json'])).toBe(0)
  const [, params] = ticketRequest.mock.calls[0]
  expect(params).toEqual(expect.objectContaining({ key: 'TKT-1', epic_fields: { milestones: '新里程碑' } }))
  expect(params.epic_fields).not.toHaveProperty('background')
  expect(params.epic_fields).not.toHaveProperty('goals')
  expect(params.epic_fields).not.toHaveProperty('in_scope')
  expect(params.epic_fields).not.toHaveProperty('out_of_scope')
})

it('sends execution AC items via --ac for Task/Bug create and update', async () => {
  expect(await handleTicket(['create', '--title', '视觉校验', '--ac', '标题可读::文案无截断', '--ac', '次要视图', '--config', 'test-config.json'])).toBe(0)
  expect(ticketRequest).toHaveBeenLastCalledWith('ticket.create', expect.objectContaining({
    type: 'task',
    ac: [{ title: '标题可读', description: '文案无截断' }, { title: '次要视图' }],
  }))
  expect(ticketRequest.mock.calls.at(-1)?.[1]).not.toHaveProperty('story_fields')

  ticketRequest.mockImplementation((method: string) => Promise.resolve(method === 'ticket.get' ? { ...result, type: 'task' } : result))
  expect(await handleTicket(['update', 'TKT-1', '--ac', '移动端布局::无裁切', '--config', 'test-config.json'])).toBe(0)
  expect(ticketRequest).toHaveBeenLastCalledWith('ticket.update', expect.objectContaining({
    key: 'TKT-1',
    ac: [{ title: '移动端布局', description: '无裁切' }],
  }))
})

it('routes --ac to story_fields.acceptance_criteria when updating a Story without --type', async () => {
  ticketRequest.mockImplementation((method: string) => Promise.resolve(method === 'ticket.get' ? { ...result, type: 'story' } : result))
  expect(await handleTicket(['update', 'TKT-1', '--ac', '前置::动作::结果', '--config', 'test-config.json'])).toBe(0)
  expect(ticketRequest).toHaveBeenLastCalledWith('ticket.update', expect.objectContaining({
    key: 'TKT-1',
    story_fields: { acceptance_criteria: [{ given: '前置', when: '动作', then: '结果' }] },
  }))
  expect(ticketRequest.mock.calls.at(-1)?.[1].ac).toBeUndefined()
})

it('sends repeatable --story-ac-id flags on ticket create and update', async () => {
  expect(await handleTicket([
    'create', '--title', '实现导出', '--parent', 'TKT-1', '--story-ac-id', 'ac1', '--story-ac-id', 'ac2', '--config', 'test-config.json',
  ])).toBe(0)
  expect(ticketRequest).toHaveBeenLastCalledWith('ticket.create', expect.objectContaining({
    type: 'task',
    parent: 'TKT-1',
    story_ac_ids: ['ac1', 'ac2'],
  }))

  expect(await handleTicket([
    'update', 'TKT-2', '--story-ac-id', 'ac2', '--story-ac-id', 'ac3', '--config', 'test-config.json',
  ])).toBe(0)
  expect(ticketRequest).toHaveBeenLastCalledWith('ticket.update', expect.objectContaining({
    key: 'TKT-2',
    story_ac_ids: ['ac2', 'ac3'],
  }))

  expect(await handleTicket(['create', '--title', '无绑定任务', '--config', 'test-config.json'])).toBe(0)
  expect(ticketRequest.mock.calls.at(-1)?.[1].story_ac_ids).toBeUndefined()
})

it('rejects empty --story-ac-id values before sending the request', async () => {
  await expectRejected(['create', '--title', '实现导出', '--story-ac-id', ' '])
  await expectRejected(['update', 'TKT-2', '--story-ac-id', ''])
})
