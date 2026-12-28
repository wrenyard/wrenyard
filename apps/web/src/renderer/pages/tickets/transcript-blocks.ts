import { isPlanToolName } from '@wrenyard/protocol/common';
import type { TraceStep, TranscriptMessage, TranscriptThought } from './transcript-model';

export interface WorkUnit {
  key: string;
  thought?: TranscriptThought & {
    index: number;
    clipped?: { offset: number; index: number; start: number; end: number }[];
  };
  steps: TraceStep[];
}

export interface ToolRun {
  kind: 'tools';
  key: string;
  timestamp?: number;
  endTimestamp?: number;
  answered: boolean;
  units: WorkUnit[];
  errors: { key: number; error: string }[];
}

export interface InterruptionBlock {
  kind: 'interrupted';
  key: string;
  timestamp?: number;
  resumed: boolean;
}

export type TranscriptBlock = ToolRun | InterruptionBlock | {
  kind: 'message'; key: number; timestamp?: number; message: TranscriptMessage;
};

export function workLabel(run: ToolRun, running: boolean): string {
  if (running) return '正在工作…';
  if (run.timestamp === undefined || run.endTimestamp === undefined) return '工作记录';
  const seconds = Math.max(0, Math.floor((run.endTimestamp - run.timestamp) / 1000));
  return seconds < 60 ? `已工作 ${seconds} 秒` : `已工作 ${Math.floor(seconds / 60)} 分钟`;
}

const toolActions = new Map([
  ['read', '查看'], ['write', '新建'], ['edit', '编辑'], ['bash', '运行'],
  ['grep', '搜索'], ['find', '查找'], ['ls', '列出'], ['evidence_view', '查看证据'],
]);

export function toolTitle({ name, summary }: TraceStep): string {
  if (name === 'bash' && summary) return summary;
  return `${toolActions.get(name) ?? name} ${summary || (name === 'ls' ? '.' : '')}`.trim();
}

export function unitTitle(steps: TraceStep[]): string {
  const counts = new Map<string, number>();
  for (const { name } of steps) counts.set(name, (counts.get(name) ?? 0) + 1);
  return Array.from(counts, ([name, count]) => {
    const action = toolActions.get(name);
    if (!action) return `调用 ${name} ${count} 次`;
    const unit = name === 'bash' ? '条命令' : ['read', 'edit', 'write'].includes(name) ? '个文件' : '次';
    return `${action} ${count} ${unit}`;
  }).join('、') || '思考';
}

function thinkingSummary(text: string): string {
  const headings = Array.from(text.matchAll(/\*\*([^*\r\n]+)\*\*/g), match => match[1].trim());
  const summary = headings.findLast(Boolean) || text.split('\n')
    .map(line => line.replace(/^[\s#>*_`~+•-]+/, '').replace(/^\d+[.)]\s+/, '').trim())
    .findLast(line => line && !/^…\[已截断 \d+ KiB\]$/.test(line));
  if (!summary) return '正在思考…';
  const chars = Array.from(summary);
  return chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : summary;
}

export function liveStatusTitle(run: ToolRun): string {
  const unit = run.units.at(-1);
  if (!unit) return '正在工作…';
  if (unit.thought?.thinking && !unit.steps.some(step => step.status === 'running')) {
    return thinkingSummary(unit.thought.text);
  }
  const step = unit.steps.at(-1);
  if (!step) return unitTitle(unit.steps);
  return toolTitle(step);
}

export function transcriptBlocks(messages: readonly TranscriptMessage[]): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  let start: number | undefined;
  let run: ToolRun | undefined;

  function finish(answered: boolean) {
    if (run && (run.units.length || run.errors.length)) {
      run.answered = answered;
      blocks.push(run);
    }
    run = undefined;
    start = undefined;
  }

  for (const message of messages) {
    const { key, timestamp, thoughts, steps, error, interrupted } = message;
    if (message.role === 'user') {
      finish(false);
      start = timestamp;
      blocks.push({ kind: 'message', key, timestamp, message });
      continue;
    }
    const visibleSteps = steps.filter(step => !isPlanToolName(step.name));
    const body = !!message.text.trim();
    // Close the previous run before collecting this progress message's thoughts and tools.
    if (body && visibleSteps.length && run) finish(false);
    if (thoughts.length || visibleSteps.length) {
      run ??= { kind: 'tools', key: `run:${key}`, timestamp: start, answered: false, units: [], errors: [] };
      const units = run.units;
      let nextThought = 0;
      function addThoughts(through: number) {
        while (nextThought <= through && nextThought < thoughts.length) {
          const index = nextThought++;
          const thought = thoughts[index];
          if (!thought.text.trim() && !thought.thinking) continue;
          const last = units.at(-1);
          let merged = !thought.afterText && last?.steps.length === 0 ? last.thought : undefined;
          if (merged) {
            merged.text += `\n\n${thought.text}`;
            merged.offset = Math.min(merged.offset, thought.offset);
            if (thought.startedAt !== undefined) merged.startedAt = Math.min(merged.startedAt ?? thought.startedAt, thought.startedAt);
            if (thought.endedAt !== undefined) merged.endedAt = Math.max(merged.endedAt ?? thought.endedAt, thought.endedAt);
            merged.thinking ||= thought.thinking;
          } else {
            merged = { ...thought, index };
            units.push({ key: `thought:${key}:${index}`, thought: merged, steps: [] });
          }
          if (/…\[已截断 \d+ KiB\]$/.test(thought.text)) {
            const end = merged.text.length;
            (merged.clipped ??= []).push({ offset: thought.offset, index, start: end - thought.text.length, end });
          }
        }
      }
      for (const step of visibleSteps) {
        addThoughts(step.thoughtIndex ?? thoughts.length - 1);
        if (!units.length) units.push({ key: `tool:${step.id}`, steps: [] });
        units.at(-1)!.steps.push(step);
      }
      addThoughts(thoughts.length - 1);
    }
    if (run) {
      const times = [timestamp, ...thoughts.flatMap(t => [t.startedAt, t.endedAt]), ...visibleSteps.flatMap(s => [s.startedAt, s.endedAt])];
      for (const time of times) {
        if (time === undefined) continue;
        run.timestamp = Math.min(run.timestamp ?? time, time);
        run.endTimestamp = Math.max(run.endTimestamp ?? time, time);
      }
      if (!body && error) run.errors.push({ key, error });
    }
    if (body && !visibleSteps.length) finish(true);
    if (body || (!run && error)) blocks.push({ kind: 'message', key, timestamp, message: { ...message, thoughts: [], steps: [] } });
    if (interrupted) {
      finish(false);
      if (blocks.at(-1)?.kind !== 'interrupted') {
        blocks.push({ kind: 'interrupted', key: `interrupted:${key}`, timestamp, resumed: false });
      }
    }
  }
  finish(false);
  let hasSubsequent = false;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.kind === 'interrupted') block.resumed = hasSubsequent;
    else hasSubsequent = true;
  }
  return blocks;
}

function contentEntries(blocks: TranscriptBlock[]) {
  return blocks.flatMap(block => {
    if (block.kind === 'message') return [{ key: `message:${block.key}`, offset: block.key }];
    if (block.kind === 'interrupted') return [];
    return block.units.flatMap(unit => [
      ...(unit.thought ? [{ key: unit.key, offset: unit.thought.offset }] : []),
      ...unit.steps.map(step => ({ key: `tool:${step.id}`, offset: step.offset })),
    ]);
  });
}

export function countNewContent(previous: TranscriptBlock[], current: TranscriptBlock[], cursor: number) {
  const known = new Set(contentEntries(previous).map(entry => entry.key));
  return contentEntries(current).filter(entry => entry.offset >= cursor && !known.has(entry.key)).length;
}
