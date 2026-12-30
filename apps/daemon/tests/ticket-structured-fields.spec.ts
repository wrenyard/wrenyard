import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkTicketDescription } from '../lib/core/ticket/authoring.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketError } from '../lib/core/ticket/types.mts'

let root: string
const epicFields = {
  background: '当前报表流程缺少统一入口。',
  goals: '报表导出成功率达到目标。',
  in_scope: '覆盖报表导出主流程。',
  out_of_scope: '暂不覆盖历史数据迁移。',
  milestones: '完成导出流程与验收。',
}
const storyCriteria = [
  { given: '用户已打开报表页', when: '用户点击导出', then: '系统生成报表文件' },
  { given: '用户选择了日期范围', when: '用户确认筛选', then: '系统只导出范围内的数据' },
]

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ticket-structured-fields-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const write = <T,>(action: (board: TicketBoard) => T, isRegisteredBot?: (id: string) => boolean) =>
  TicketBoard.run(root, false, action, undefined, isRegisteredBot)
const read = <T,>(action: (board: TicketBoard) => T) => TicketBoard.run(root, true, action)
const error = (action: () => unknown) => {
  try { action() } catch (value) { return value as TicketError }
  throw new Error('Expected the action to fail.')
}

describe('structured Epic and Story fields', () => {
  it('ST-1 validates all Epic fields and projects sections in order', () => {
    const missing = error(() => write(board => board.create({ type: 'epic', title: '报表计划', epic_fields: { ...epicFields, goals: '  ' } })))
    expect(missing.code).toBe('invalid_argument')
    expect(missing.message).toContain('目标与成功指标')

    const ticket = write(board => board.create({ type: 'epic', title: '报表计划', epic_fields: epicFields }))
    const headings = ticket.description.match(/^## .*$/gm)
    expect(headings).toEqual(['## 背景与问题', '## 目标与成功指标', '## 包含范围', '## 暂不包含', '## 拆解里程碑'])
  })

  it('ST-2 validates Story value and Given/When/Then AC numbering', () => {
    const emptyValue = error(() => write(board => board.create({ type: 'story', title: '导出报表', story_fields: { user_value: ' ', acceptance_criteria: storyCriteria } })))
    expect(emptyValue.message).toContain('用户价值描述')
    const missingWhen = error(() => write(board => board.create({ type: 'story', title: '导出报表', story_fields: {
      user_value: '用户可以导出报表', acceptance_criteria: [storyCriteria[0], { ...storyCriteria[1], when: ' ' }],
    } })))
    expect(missingWhen.message).toContain('第 2 条')
    expect(missingWhen.message).toContain('When')

    const ticket = write(board => board.create({ type: 'story', title: '导出报表', story_fields: { user_value: '用户可以导出报表', acceptance_criteria: storyCriteria } }))
    expect(ticket.story_fields?.acceptance_criteria.map(item => [item.id, item.status])).toEqual([['ac1', 'pending'], ['ac2', 'pending']])
    expect(ticket.description).toContain('**AC1**：Given 用户已打开报表页，When 用户点击导出，Then 系统生成报表文件')
  })

  it('ST-3 keeps Story projections deterministic and omits empty notes', () => {
    for (const fields of [
      { user_value: '用户可以导出报表', acceptance_criteria: [storyCriteria[0]] },
      { user_value: '用户可以筛选报表', acceptance_criteria: storyCriteria, notes: '仅说明边界。' },
    ]) {
      const first = write(board => board.create({ type: 'story', title: '报表故事', story_fields: fields }))
      const second = write(board => board.update(first.key, { story_fields: fields }, 'local'))
      expect(second.description).toBe(first.description)
      checkTicketDescription(first.description, 'story')
    }
    const withoutNotes = write(board => board.create({ type: 'story', title: '无补充说明', story_fields: { user_value: '用户可以导出报表', acceptance_criteria: storyCriteria, notes: '  ' } }))
    expect(withoutNotes.description).not.toContain('补充说明 / 边界')
  })

  it('ST-4 merges Epic fields and preserves unchanged Story AC status', () => {
    const epic = write(board => board.create({ type: 'epic', title: '报表计划', epic_fields: epicFields }))
    const changedEpic = write(board => board.update(epic.key, { epic_fields: { milestones: '完成第二阶段验收。' } }, 'local'))
    expect(changedEpic.epic_fields).toEqual({ ...epicFields, milestones: '完成第二阶段验收。' })
    expect(changedEpic.description).toContain('## 拆解里程碑\n完成第二阶段验收。')

    const story = write(board => board.create({ type: 'story', title: '导出报表', story_fields: { user_value: '用户可以导出报表', acceptance_criteria: storyCriteria } }))
    const path = join(root, 'tickets', `${story.key}.json`)
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    stored.story_fields.acceptance_criteria[0].status = 'passed'
    writeFileSync(path, `${JSON.stringify(stored, null, 2)}\n`)
    const replacement = storyCriteria.map(item => ({ ...item }))
    replacement[1] = { ...replacement[1], then: '系统导出筛选后的数据' }
    const updated = write(board => board.update(story.key, { story_fields: { acceptance_criteria: replacement } }, 'local'))
    expect(updated.story_fields?.acceptance_criteria.map(item => [item.id, item.status])).toEqual([['ac1', 'passed'], ['ac2', 'pending']])
  })

  it('ST-5 freezes non-backlog Story requirements while allowing internal acceptance updates', () => {
    const story = write(board => board.create({ type: 'story', title: '冻结需求', story_fields: { user_value: '用户可以导出报表', acceptance_criteria: storyCriteria }, spec_tests: [
      { feature: '导出', rule: '生成文件', example: '导出成功', kind: 'example', status: 'pending', command: 'verify' },
    ] }))
    write(board => board.move(story.key, 'in_progress', 'local'))
    for (const input of [
      { title: '修改标题' },
      { description: '修改描述' },
      { priority: 'high' as const },
      { story_fields: { user_value: '修改用户价值' } },
      { addLabels: ['修改标签'] },
      { addPaths: ['修改规格路径'] },
    ]) {
      expect(() => write(board => board.update(story.key, input, 'local'))).toThrow(expect.objectContaining({ code: 'story_immutable' }))
    }
    const spec = story.spec_tests![0]
    expect(write(board => board.recordSpecResults(story.key, [{ id: spec.id!, status: 'passed', evidence: '已验证' }]))).toMatchObject({
      spec_tests: [{ id: spec.id, status: 'passed', evidence: '已验证' }],
    })
    expect(error(() => write(board => board.markAc(story.key, 'ac1', 'passed', '人工验收通过', 'local'))).code).toBe('forbidden_actor')
  })

  it('ST-6 restricts Epic creation and does not create enrichment metadata', () => {
    const denied = error(() => write(board => board.create({ type: 'epic', title: 'Bot 计划', reporter: 'registered-bot', epic_fields: epicFields }), id => id === 'registered-bot'))
    expect(denied.code).toBe('forbidden_actor')
    const humanInput = error(() => write(board => board.create({ type: 'epic', title: '人工计划', human_input: '请补全这个计划', epic_fields: epicFields })))
    expect(humanInput.code).toBe('invalid_argument')
    const ticket = write(board => board.create({ type: 'epic', title: '人工计划', epic_fields: epicFields }))
    expect(ticket.meta?.enrichment).toBeUndefined()
  })

  it('ST-7 reads legacy records without rewriting them and keeps programmatic Epic creation compatible', () => {
    const epic = write(board => board.create({ type: 'epic', title: '旧史诗' }))
    const story = write(board => board.create({ type: 'story', title: '旧故事' }))
    const epicPath = join(root, 'tickets', `${epic.key}.json`)
    const storyPath = join(root, 'tickets', `${story.key}.json`)
    const before = [readFileSync(epicPath, 'utf8'), readFileSync(storyPath, 'utf8')]
    expect(read(board => [board.view(epic.key), board.view(story.key)].map(ticket => ticket.key))).toEqual([epic.key, story.key])
    expect(readFileSync(epicPath, 'utf8')).toBe(before[0])
    expect(readFileSync(storyPath, 'utf8')).toBe(before[1])
    expect(epic.epic_fields).toBeUndefined()
    expect(story.story_fields).toBeUndefined()
  })

  it('persists structured fields when the ticket is read again', () => {
    const epic = write(board => board.create({ type: 'epic', title: '可持久化史诗', epic_fields: epicFields }))
    const story = write(board => board.create({ type: 'story', title: '可持久化故事', story_fields: { user_value: '用户可以导出报表', acceptance_criteria: storyCriteria } }))
    const storedEpic = JSON.parse(readFileSync(join(root, 'tickets', `${epic.key}.json`), 'utf8'))
    const storedStory = JSON.parse(readFileSync(join(root, 'tickets', `${story.key}.json`), 'utf8'))
    expect(storedEpic.epic_fields).toEqual(epicFields)
    expect(storedStory.story_fields).toEqual(story.story_fields)
    expect(read(board => board.view(epic.key).epic_fields)).toEqual(epicFields)
    expect(read(board => board.view(story.key).story_fields)).toEqual(story.story_fields)
  })

  it('validates and updates story_ac_ids on execution tickets under a structured Story', () => {
    const story = write(board => board.create({ type: 'story', title: '结构化故事', story_fields: { user_value: '用户可以导出报表', acceptance_criteria: storyCriteria } }))
    const task = write(board => board.create({ type: 'task', title: '实现导出', parent: story.key }))
    expect(task.story_ac_ids).toBeUndefined()

    const linked = write(board => board.update(task.key, { story_ac_ids: ['ac2', 'ac1', 'ac2'] }, 'local'))
    expect(linked.story_ac_ids).toEqual(['ac1', 'ac2'])
    expect(read(board => board.view(task.key).story_ac_ids)).toEqual(['ac1', 'ac2'])

    const cleared = write(board => board.update(task.key, { story_ac_ids: [] }, 'local'))
    expect(cleared.story_ac_ids).toBeUndefined()

    expect(error(() => write(board => board.update(task.key, { story_ac_ids: ['ac99'] }, 'local'))).code).toBe('invalid_argument')
    const standalone = write(board => board.create({ type: 'task', title: '独立任务' }))
    expect(error(() => write(board => board.update(standalone.key, { story_ac_ids: ['ac1'] }, 'local'))).code).toBe('invalid_argument')
    expect(error(() => write(board => board.update(story.key, { story_ac_ids: ['ac1'] }, 'local'))).code).toBe('invalid_argument')
  })
})
