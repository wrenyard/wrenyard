import { describe, expect, it } from 'vitest';
import { SessionUpdateNormalizer } from '../../../packages/agent/client-acp/src/normalize';
import { sessionTitle } from '../src/renderer/pages/tickets/session-title';
import { toolTitle, transcriptBlocks, unitTitle, workLabel } from '../src/renderer/pages/tickets/transcript-blocks';
import { fileDetail } from '../src/renderer/pages/tickets/transcript-diff';
import { firstUserMessage, normalizeTranscript } from '../src/renderer/pages/tickets/transcript-model';

const call = (name: string, args: object) => ({ type: 'tool_execution_start', toolName: name, args });
const message = (role: string, content: unknown, timestamp = 0) => ({ type: 'message_end', message: { role, content, timestamp } });

describe('Transcript summaries', () => {
  it('keeps a whole round across tool turns and starts another at the next prompt', () => {
    const blocks = transcriptBlocks(normalizeTranscript([
      message('user', 'First'), message('assistant', [{ type: 'thinking', thinking: 'Inspect' }], 2000),
      call('read', { path: 'src/ui/a.ts', limit: 120 }), { type: 'turn_end' }, { type: 'turn_start' },
      call('read', { path: 'src\\ui\\b.ts', offset: 12, limit: 4 }), call('bash', { command: 'git status' }),
      call('edit', { path: 'src/ui/a.ts', oldText: 'old', newText: 'a\nb\n' }), message('assistant', 'Done', 38900),
      message('user', 'Second', 50000), call('write', { path: 'logs/report.txt', content: 'a\r\nb\r\n' }),
      message('assistant', 'Finished', 110000),
    ]));
    expect(blocks.map(block => block.kind)).toEqual(['message', 'tools', 'message', 'message', 'tools', 'message']);
    const [first, second] = blocks.filter(block => block.kind === 'tools');
    expect(workLabel(first, false)).toBe('已工作 38 秒');
    expect(workLabel(second, false)).toBe('已工作 1 分钟');
    expect(workLabel(second, true)).toBe('正在工作…');
    expect(first.units).toHaveLength(1);
    const { steps } = first.units[0];
    expect(unitTitle(steps)).toBe('查看 2 个文件、运行 1 条命令、编辑 1 个文件');
    expect(steps.map(step => [toolTitle(step), fileDetail(step)])).toEqual([
      ['查看 a.ts', '#L1-120'], ['查看 b.ts', '#L12-15'], ['查看 git 状态', ''], ['编辑 a.ts', { added: 2, removed: 1 }],
    ]);
    expect(unitTitle(second.units[0].steps)).toBe('新建 1 个文件');
    expect(fileDetail(second.units[0].steps[0])).toEqual({ added: 2, removed: 0 });
  });

  it('uses search targets and the returned evidence filename for a short id', () => {
    const uri = 'state://evidence/TKT-1/run/sample.png';
    const [message] = normalizeTranscript([
      call('grep', { pattern: 'title', path: 'src' }), call('find', { pattern: '*.ts', path: 'src' }), call('ls', { path: 'src' }),
      { ...call('evidence_view', { id: 'ev:12345678' }), toolCallId: 'preview' },
      { type: 'tool_execution_end', toolCallId: 'preview', result: { content: [{ type: 'text', text: JSON.stringify({ id: uri }) }, { type: 'image' }] } },
    ]);
    expect(message.steps.map(toolTitle)).toEqual(['搜索 title', '查找 *.ts', '列出 src', '查看证据 sample.png']);
    expect(message.steps.at(-1)).toMatchObject({ resultOffset: 4, hasImage: true, mediaRefs: [uri] });
  });

  it.each([
    ['git status', '  核对分支  ', '核对分支'],
    ['cd "demo app" && rg -n "render rows" src', '', '搜索 render rows'],
    ['cd demo && pnpm --filter web run build', undefined, '运行构建'],
    ['cd demo; npm test', ' ', '运行测试'],
    ['cd demo && git status --short', undefined, '查看 git 状态'],
    ['cd demo && node inspect.mjs', undefined, '运行 node inspect.mjs'],
  ])('summarizes %s without losing the original command', (command, summary, expected) => {
    const [step] = normalizeTranscript([call('bash', { command, summary })])[0].steps;
    expect(toolTitle(step)).toBe(expected);
    expect(JSON.parse(step.input).command).toBe(command);
  });

  it('projects normalized ACP streams identically to built-in Pi sessions', () => {
    const events: Record<string, unknown>[] = [];
    let clock = 10_000;
    const normalizer = new SessionUpdateNormalizer(record => { events.push(record); }, { now: () => (clock += 500) });
    normalizer.beginTurn();
    normalizer.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspect files ' } });
    normalizer.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'before editing.' } });
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先检查相关代码。' } });
    normalizer.update({ sessionUpdate: 'tool_call', toolCallId: 'r1', name: 'read_file', kind: 'read', title: 'read_file', status: 'pending', rawInput: { Path: '/repo/src/a.ts', StartLine: 1, EndLine: 40 } });
    normalizer.update({ sessionUpdate: 'tool_call', toolCallId: 'r2', name: 'view_file', kind: 'read', title: 'view_file', status: 'pending', rawInput: { FilePath: '/repo/src/b.ts' } });
    normalizer.update({ sessionUpdate: 'tool_call', toolCallId: 'b1', name: 'run_command', kind: 'execute', title: 'run_command', status: 'pending', rawInput: { CommandLine: 'git status' } });
    normalizer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'a' } }] });
    normalizer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'r2', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'b' } }] });
    normalizer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'b1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'clean' } }] });
    normalizer.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', name: 'edit_file', kind: 'edit', title: 'edit_file', status: 'pending', rawInput: { Path: '/repo/src/a.ts', Target: 'old', Replacement: 'new1\nnew2' } });
    normalizer.update({ sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' });
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成修改，' } });
    normalizer.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } });
    normalizer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '测试通过。' } });
    normalizer.endTurn('end_turn');

    const blocks = transcriptBlocks(normalizeTranscript(events));
    expect(blocks.map(block => block.kind)).toEqual(['message', 'tools', 'message']);
    expect(blocks[0]).toMatchObject({ kind: 'message', message: { text: '先检查相关代码。' } });
    const run = blocks[1];
    if (run.kind !== 'tools') throw new Error('expected tools block');
    expect(run.answered).toBe(true);
    expect(run.units).toHaveLength(1);
    expect(run.units[0].thought?.text).toBe('Inspect files before editing.');
    expect(run.units[0].steps.map(step => step.name)).toEqual(['read', 'read', 'bash', 'edit']);
    expect(unitTitle(run.units[0].steps)).toBe('查看 2 个文件、运行 1 条命令、编辑 1 个文件');
    expect(run.units[0].steps.map(step => [toolTitle(step), fileDetail(step)])).toEqual([
      ['查看 a.ts', '#L1-40'],
      ['查看 b.ts', ''],
      ['查看 git 状态', ''],
      ['编辑 a.ts', { added: 2, removed: 1 }],
    ]);
    expect(blocks[2]).toMatchObject({ kind: 'message', message: { text: '已完成修改，测试通过。' } });
  });

  it('normalizes legacy raw ACP client tool names and PascalCase parameters in transcript-model', () => {
    const [msg] = normalizeTranscript([
      call('read_file', { Path: '/repo/src/a.ts', StartLine: 10, EndLine: 25 }),
      call('run_command', { CommandLine: 'pnpm test' }),
      call('edit_file', { Path: '/repo/src/a.ts', Target: 'old', Replacement: 'new1\nnew2' }),
      call('write_file', { Path: '/repo/src/new.ts', Content: 'line1\nline2\n' }),
      call('grep_search', { Query: 'normalize' }),
      call('find_by_name', { Pattern: '*.ts' }),
      call('list_dir', { DirectoryPath: 'src' }),
    ]);
    expect(msg.steps.map(step => step.name)).toEqual(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']);
    expect(unitTitle(msg.steps)).toBe('查看 1 个文件、运行 1 条命令、编辑 1 个文件、新建 1 个文件、搜索 1 次、查找 1 次、列出 1 次');
    expect(msg.steps.map(step => [toolTitle(step), fileDetail(step)])).toEqual([
      ['查看 a.ts', '#L10-25'],
      ['运行测试', ''],
      ['编辑 a.ts', { added: 2, removed: 1 }],
      ['新建 new.ts', { added: 2, removed: 0 }],
      ['搜索 normalize', ''],
      ['查找 *.ts', ''],
      ['列出 src', ''],
    ]);
  });

  it('separates neutral interruptions from real errors and marks whether execution resumed', () => {
    const events = [
      message('user', 'Run checks', 1000),
      call('read', { path: 'src/a.ts' }),
      { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'aborted', timestamp: 2000 } },
      { type: 'agent_end', aborted: true },
      { type: 'agent_start' },
      message('assistant', 'Partial progress', 3000),
      { type: 'agent_end', aborted: true },
      { type: 'agent_start' },
      { type: 'agent_end', aborted: true },
      { type: 'agent_start' },
      call('bash', { command: 'git status' }),
      message('assistant', 'Resumed and finished', 4000),
      { type: 'agent_end', aborted: true },
    ];
    const normalized = normalizeTranscript(events);
    expect(normalized.every(item => item.error === '')).toBe(true);
    expect(normalized.filter(item => item.interrupted)).toHaveLength(4);

    const blocks = transcriptBlocks(normalized);
    expect(blocks.map(block => block.kind === 'interrupted' ? `${block.kind}:${block.resumed}` : block.kind)).toEqual([
      'message',
      'tools',
      'interrupted:true',
      'message',
      'interrupted:true',
      'tools',
      'message',
      'interrupted:false',
    ]);
  });

  it('keeps real errors on message error instead of downgrading them to neutral interruptions', () => {
    const normalized = normalizeTranscript([
      { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Upstream timeout' } },
      { type: 'agent_end', aborted: true },
      { type: 'agent_start' },
      { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error' } },
      { type: 'agent_end', aborted: true },
      { type: 'agent_start' },
      { type: 'error', errorMessage: 'Rate limited' },
    ]);
    expect(normalized).toMatchObject([
      { error: 'Upstream timeout' },
      { error: '会话出错' },
      { error: 'Rate limited' },
    ]);
    expect(normalized.every(item => !item.interrupted)).toBe(true);
    const blocks = transcriptBlocks(normalized);
    expect(blocks.some(block => block.kind === 'interrupted')).toBe(false);
    expect(blocks).toMatchObject([
      { kind: 'message', message: { error: 'Upstream timeout' } },
      { kind: 'message', message: { error: '会话出错' } },
      { kind: 'message', message: { error: 'Rate limited' } },
    ]);
  });
});

describe('Session titles', () => {
  const session = { sessionId: 'sample', model: 'example', status: 'completed' as const, createdAt: '', updatedAt: '' };
  it('keeps coding session titles stable across rework continuations', () => {
    const worker = { ...session, kind: 'router-worker' as const };
    const rework = { ...worker, continuations: [{ runId: 'one', createdAt: '' }, { runId: 'two', createdAt: '' }] };
    expect(sessionTitle(worker, 'Build')).toBe('编码 · Build');
    expect(sessionTitle(rework, 'Build')).toBe('编码 · Build');
    expect(sessionTitle(rework)).toBe('编码实施');
    expect(sessionTitle({ ...session, kind: 'worker' as const, sessionId: 'worker-r2' })).toBe('编码实施');
    expect(sessionTitle({ ...session, kind: 'reviewer', focus: 'code' }, 'Build')).toBe('评审 · 代码');
    expect(sessionTitle({ ...session, kind: 'reviewer', focus: 'security' }, 'Build')).toBe('评审 · 安全');
    expect(sessionTitle({ ...session, kind: 'reviewer', focus: 'privacy' }, 'Build')).toBe('评审 · 隐私');
    expect(sessionTitle({ ...session, kind: 'reviewer', focus: ['security', 'privacy'] }, 'Build')).toBe('评审 · 安全、隐私');
    expect(sessionTitle({ ...session, kind: 'reviewer', focus: ['security', 'privacy'] })).toBe('安全、隐私评审');
    expect(sessionTitle({ ...session, kind: 'reviewer' }, 'Build')).toBe('评审 · Build');
    expect(sessionTitle({ ...session, kind: 'planner' }, 'Build')).toBe('规划拆单 · Build');
  });

  it('uses the first user text for manual sessions, preserving whole characters', () => {
    const manual = { ...session, kind: 'manual' as const };
    const prefix = '示例'.repeat(14) + ' 📝';
    const prompt = firstUserMessage([message('assistant', 'Welcome'), message('user', [{ type: 'text', text: `  ${prefix}more` }]), message('user', 'Later')]);
    expect(sessionTitle(manual, 'Build', prompt)).toBe(`${prefix}…`);
    expect(sessionTitle(manual, 'Build', '  ')).toBe('手动会话');
  });
});
