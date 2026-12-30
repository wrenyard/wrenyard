import { describe, expect, it } from 'vitest'
import { BOT_ACTIVITY_STATUSES, botActivityLabel, type BotActivity } from '../src/common/bot-activity.ts'

describe('bot activity protocol contract', () => {
  it('prefers detail over the typing fallback when not failed', () => {
    const activity: BotActivity = {
      botId: 'ticket-bot',
      status: 'typing',
      detail: '正在查看单据…',
      startedAt: '2026-12-28T09:00:00.000Z',
      updatedAt: '2026-12-28T09:00:01.000Z',
    }
    expect(BOT_ACTIVITY_STATUSES).toEqual(['typing', 'failed'])
    expect(botActivityLabel(activity)).toBe('正在查看单据…')
    expect(botActivityLabel({ status: 'typing', detail: '  正在阅读\n  文档…  ' })).toBe('正在阅读 文档…')
  })

  it('falls back to typing when detail is omitted or blank and stays compatible with legacy statuses', () => {
    expect(botActivityLabel({ status: 'typing' })).toBe('正在输入…')
    expect(botActivityLabel({ status: 'typing', detail: '' })).toBe('正在输入…')
    expect(botActivityLabel({ status: 'typing', detail: '   \t\n ' })).toBe('正在输入…')
    expect(botActivityLabel({ status: 'queued' })).toBe('正在输入…')
    expect(botActivityLabel({ status: 'tool' })).toBe('正在输入…')
    expect(botActivityLabel({ status: 'thinking', detail: '正在检索代码…' })).toBe('正在检索代码…')
  })

  it('always renders the failure message when status is failed even if detail is set', () => {
    expect(botActivityLabel({ status: 'failed', detail: '正在查看单据…', error: '模型超时' })).toBe('回复失败：模型超时')
    expect(botActivityLabel({ status: 'failed', detail: '正在查看单据…' })).toBe('回复失败：未知错误')
  })
})
