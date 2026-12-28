// L3 half of ticket-store.spec.ts: these tests start real child processes (node). The in-process cases stay in
// ticket-store.spec.ts. docs/development.md describes the test tiers.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createTicketDaemon, runCli } from './ticket-daemon.ts'

// Additional cases for the ticket CLI contract covering archive edits, queries and persistence.
describe('Ticket board over IPC', () => {
  let root: string
  beforeEach(async () => {
    const daemon = createTicketDaemon()
    root = daemon.workspace
    await daemon.start()
  })

  async function run(...args: string[]) {
    const { code, stdout, stderr } = await runCli(['ticket', ...args, '--workspace', root, '--json'])
    return { code, stderr, value: stdout ? JSON.parse(stdout) : undefined }
  }

  it('finds unassigned root tickets by description and combined priority and label filters', async () => {
    const file = join(root, 'body.txt')
    writeFileSync(file, 'Validate calendar exports.')
    expect((await run('add', '--title', 'Export', '--description-file', file, '--label', 'io,calendar', '--priority', 'P1')).code).toBe(0)
    expect((await run('add', '--title', 'Export child', '--description-file', file, '--parent', 'tkt-1', '--assignee', 'reviewer')).code).toBe(0)
    expect((await run('list', '--parent', 'none', '--assignee', 'unassigned', '--search', 'CALENDAR', '--priority', 'highest,HIGH', '--label', 'io', '--label', 'calendar')).value)
      .toMatchObject({ total: 1, tickets: [{ key: 'TKT-1', priority: 'high' }] })
    expect((await run('board', '--label', 'io,missing')).value.total).toBe(0)
  })

  it('validates authored fields through create and edit without consuming keys or partially saving', async () => {
    for (const [title, hint] of [['调整 apps/ui/export.tsx', '文件路径'], ['实现 TAS_1a..1c', '编号']]) {
      expect((await run('create', '--title', title)).stderr).toContain(hint)
    }
    expect((await run('create', '--title', '导出', '--description', '按规格 `docs/export.md` 实现 1a/1b/1c')).stderr).toContain('用户问题')
    for (const body of ['需要导出', '## 验收标准\n\n## 范围边界\n稍后补充']) {
      expect((await run('create', '--type', 'story', '--title', '导出', '--description', body)).stderr).toContain('验收标准')
    }
    const title = 'CI/CD 审阅者可以比较两次导出的结果，查看审核通过和需要人工复核的记录'
    const body = '审核时需要看到两次导出的差异。\n\n**验收标准**：报告列出两次导出的总数。'
    const created = await run('create', '--title', title, '--type', 'story', '--description', body)
    expect(created.value).toMatchObject({ key: 'TKT-1', title, description: body })
    expect((await run('edit', 'TKT-1', '--title', '新标题', '--description', '稍后补充')).stderr).toContain('验收标准')
    expect((await run('show', 'TKT-1')).value).toMatchObject({ title, description: body })
    expect((await run('edit', 'TKT-1', '--title', 'Edit src/report.ts')).stderr).toContain('文件路径')
    const task = await run('create', '--title', '导入', '--description', '保留原始数据')
    expect((await run('edit', task.value.key, '--type', 'story')).stderr).toContain('验收标准')
    expect((await run('edit', task.value.key, '--type', 'story', '--description', '')).code).toBe(0)
  })

  it('reserves explicit IDs during flat checklist replacement and records skipped evidence', async () => {
    const file = join(root, 'suite.json')
    writeFileSync(file, JSON.stringify([{ feature: 'Export', rule: 'Format', example: 'Quotes fields' },
      { id: 'ST-1', feature: 'Export', rule: 'Format', example: 'Preserves headers' }]))
    expect((await run('create', '--title', 'Export', '--spec-test', 'Old::Rule::Example')).code).toBe(0)
    expect((await run('edit', 'TKT-1', '--replace-spec-tests', '--spec-tests-file', file)).value.spec_tests)
      .toMatchObject([{ id: 'ST-2', example: 'Quotes fields' }, { id: 'ST-1', example: 'Preserves headers' }])
    expect((await run('spec', 'TKT-1', 'skip', 'ST-2', '--evidence', 'Deferred')).value.spec_summary.skipped).toBe(1)
    expect((await run('update', 'TKT-1', '--spec-tests-file', file)).code).toBe(1)
    expect((await run('spec', 'TKT-1', 'list')).value.spec_tests).toMatchObject([{ status: 'skipped', evidence: 'Deferred' }, { status: 'pending' }])
  })

  it('preserves the ticket and sequence when a multi-link request introduces a cycle', async () => {
    expect((await run('create', '--title', 'Base')).code).toBe(0)
    expect((await run('create', '--title', 'Cycle', '--blocks', 'TKT-1', '--blocked-by', 'TKT-1')).stderr).toContain('link_cycle')
    expect((await run('show', 'TKT-1')).value).toMatchObject({ blocks: [], blocked_by: [] })
    expect((await run('create', '--title', 'Next')).value.key).toBe('TKT-2')
  })

  it('finishes an interrupted dependency update before serving the next reader', async () => {
    const source = (await run('create', '--title', 'Source')).value
    const target = (await run('create', '--title', 'Target')).value
    const dir = join(root, 'tickets')
    const read = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8'))
    const first = { ...read(`${source.key}.json`), blocks: [target.key] }
    const second = { ...read(`${target.key}.json`), blocked_by: [source.key] }
    writeFileSync(join(dir, '.transaction.json'), JSON.stringify({ [`${source.key}.json`]: first, [`${target.key}.json`]: second }))
    writeFileSync(join(dir, `${source.key}.json`), JSON.stringify(first))
    mkdirSync(join(dir, '.lock'))
    const owner = spawnSync(process.execPath, ['-e', ''])
    expect(owner.status).toBe(0)
    writeFileSync(join(dir, '.lock', `owner.${owner.pid}.json`), JSON.stringify({ pid: owner.pid }))
    expect((await run('show', target.key)).value.blocked_by).toEqual([source.key])
    expect(existsSync(join(dir, '.lock'))).toBe(false)
    expect(read(`${target.key}.json`).blocked_by).toEqual([source.key])
  })

  it('rejects retired acceptance on input and normalizes legacy records on read', async () => {
    expect((await run('create', '--title', 'Invalid', '--acceptance-mode', 'manual')).code).toBe(1)
    const { key } = (await run('create', '--title', 'Research')).value
    expect((await run('update', key, '--acceptance-mode', 'manual')).code).toBe(1)
    const path = join(root, 'tickets', `${key}.json`)
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...stored, acceptance: { mode: 'manual', command: 'old instructions' } }))
    await expect.poll(async () => (await run('show', key)).value.acceptance).toEqual({ mode: 'cli-render', expect_output: [] })
  })

  it('ignores a leftover board metadata file: keys derive from ticket files and the file is never rewritten', async () => {
    // The board metadata file is retired (workspace decision 2026-12-08); an old workspace may still carry one.
    const dir = join(root, 'tickets')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, '_board.json')
    const legacy = JSON.stringify({ version: 1, sequences: { TKT: 41 }, project_prefixes: {} })
    writeFileSync(path, legacy)
    expect((await run('create', '--title', 'Report')).value).toMatchObject({ key: 'TKT-1' })
    expect(readFileSync(path, 'utf8')).toBe(legacy)
    expect((await run('list')).value.total).toBe(1)
  })
})
