import { describe, expect, it } from 'vitest';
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
