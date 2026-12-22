import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { TicketError } from '../lib/core/ticket/types.mts'

let root: string

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'story-supersedes-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const write = <T,>(action: (board: TicketBoard) => T, isRegisteredBot?: (id: string) => boolean) =>
  TicketBoard.run(root, false, action, undefined, isRegisteredBot)
const read = <T,>(action: (board: TicketBoard) => T) => TicketBoard.run(root, true, action)

function errorOf(action: () => unknown): TicketError {
  try { action() } catch (error) { return error as TicketError }
  throw new Error('Expected the action to fail')
}

function story(title: string, project?: string): TicketView {
  return write(board => board.create({ title, type: 'story', ...(project === undefined ? {} : { project }) }))
}

describe('Story supersedes relations', () => {
  it('cancels an unfinished Story and its todo execution tickets while preserving active work', () => {
    const old = story('旧 Story')
    const todo = write(board => board.create({ title: '排队任务', type: 'task', parent: old.key }))
    const active = write(board => board.create({ title: '执行中的任务', type: 'task', parent: old.key }))
    write(board => board.move(old.key, 'in_progress', 'local'))
    write(board => board.move(active.key, 'in_progress', 'local'))

    const replacement = story('新 Story')
    write(board => board.update(replacement.key, { supersedes: old.key }, 'human'))

    const oldView = read(board => board.view(old.key))
    expect(oldView).toMatchObject({ status: 'cancelled', cancelled_reason: `已被 ${replacement.key} 取代`, superseded_by: [replacement.key] })
    expect(read(board => board.view(todo.key))).toMatchObject({ status: 'cancelled', cancelled_reason: `父 Story 已被 ${replacement.key} 取代` })
    expect(read(board => board.view(active.key).status)).toBe('in_progress')
  })

  it('keeps a completed Story unchanged and records the relation on the new Story', () => {
    const old = story('已完成 Story')
    write(board => board.move(old.key, 'done', 'human'))
    const before = read(board => board.view(old.key))
    const replacement = story('新 Story')
    const updated = write(board => board.update(replacement.key, { supersedes: old.key }, 'human'))

    const after = read(board => board.view(old.key))
    expect(after.status).toBe('done')
    expect(after.resolution).toBe('done')
    expect(after.history).toHaveLength(before.history.length)
    expect(updated.history.at(-1)).toMatchObject({ field: 'supersedes', to: old.key })
  })

  it('rejects invalid relations without changing the referenced tickets', () => {
    const first = story('第一张 Story')
    const second = story('第二张 Story')
    const task = write(board => board.create({ title: '任务', type: 'task' }))
    const foreign = story('另一根项目 Story', 'other/root')
    const before = read(board => ({ first: board.view(first.key), second: board.view(second.key) }))

    const cases: [string, () => unknown][] = [
      ['self', () => write(board => board.update(first.key, { supersedes: first.key }, 'human'))],
      ['task', () => write(board => board.update(first.key, { supersedes: task.key }, 'human'))],
      ['missing', () => write(board => board.update(first.key, { supersedes: 'WY-9999' }, 'human'))],
      ['foreign project', () => write(board => board.update(first.key, { supersedes: foreign.key }, 'human'))],
    ]
    expect(errorOf(cases[0][1])).toMatchObject({ code: 'invalid_argument', message: 'Story 不能取代自身。' })
    expect(errorOf(cases[1][1])).toMatchObject({ code: 'invalid_argument', message: `${task.key} 不是 Story，只能取代 Story。` })
    expect(errorOf(cases[2][1])).toMatchObject({ code: 'invalid_argument', message: '找不到被取代的单据 WY-9999。' })
    expect(errorOf(cases[3][1])).toMatchObject({ code: 'invalid_argument', message: '只能取代同一根项目下的 Story。' })

    write(board => board.update(first.key, { supersedes: second.key }, 'human'))
    const cycle = errorOf(() => write(board => board.update(second.key, { supersedes: first.key }, 'human')))
    expect(cycle.code).toBe('story_immutable')
    expect(cycle.message).toContain('进行中或已关闭的 Story 不可修改内容')
    const unchanged = read(board => ({ first: board.view(first.key), second: board.view(second.key) }))
    expect(unchanged.first.supersedes).toBe(second.key)
    expect(unchanged.second).not.toHaveProperty('supersedes')
    expect(unchanged.second.status).toBe('cancelled')
    expect(before.first.history).toHaveLength(read(board => board.view(first.key)).history.length - 1)
  })

  it('allows only a human to set the relation and rejects non-Story records', () => {
    const old = story('旧 Story')
    const replacement = story('新 Story')
    const denied = errorOf(() => write(board => board.update(replacement.key, { supersedes: old.key }, 'registered-bot'), id => id === 'registered-bot'))
    expect(denied).toMatchObject({ code: 'forbidden_actor', message: '仅允许人工设置取代关系。' })
    expect(read(board => board.view(old.key).status)).toBe('backlog')
    const invalid = errorOf(() => write(board => board.create({ title: '任务', type: 'task', supersedes: old.key })))
    expect(invalid).toMatchObject({ code: 'invalid_argument', message: '只有 Story 可以设置取代关系。' })
  })

  it('clears a relation without reopening the cancelled Story and reads legacy null values', () => {
    const old = story('旧 Story')
    const replacement = story('新 Story')
    write(board => board.update(replacement.key, { supersedes: old.key }, 'human'))
    write(board => board.update(replacement.key, { supersedes: null }, 'human'))
    expect(read(board => board.view(replacement.key))).not.toHaveProperty('supersedes')
    expect(read(board => board.view(old.key))).toMatchObject({ status: 'cancelled' })
    expect(read(board => board.view(old.key))).not.toHaveProperty('superseded_by')

    const path = join(root, 'tickets', `${replacement.key}.json`)
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...stored, supersedes: null }, null, 2))
    const before = readFileSync(path, 'utf8')
    expect(read(board => board.view(replacement.key))).not.toHaveProperty('supersedes')
    expect(readFileSync(path, 'utf8')).toBe(before)
  })
})
