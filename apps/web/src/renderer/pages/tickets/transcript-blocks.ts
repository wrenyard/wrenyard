import type { TraceStep, TranscriptMessage, TranscriptThought } from './transcript-model';

export interface WorkUnit {
  key: string;
  thought?: TranscriptThought & { index: number };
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

export type TranscriptBlock = ToolRun | {
  kind: 'message'; key: number; timestamp?: number; message: TranscriptMessage;
};

export function workLabel(run: ToolRun, running: boolean): string {
  if (running) return '正在工作…';
  if (run.timestamp === undefined || run.endTimestamp === undefined) return '工作记录';
  const seconds = Math.max(0, Math.floor((run.endTimestamp - run.timestamp) / 1000));
  return seconds < 60 ? `已工作 ${seconds} 秒` : `已工作 ${Math.floor(seconds / 60)} 分钟`;
}

export const toolActions = new Map([
  ['read', '查阅'], ['write', '新建'], ['edit', '编辑'], ['bash', '执行'],
]);

export function unitTitle(steps: TraceStep[]): string {
  const counts = new Map<string, number>();
  for (const { name } of steps) counts.set(name, (counts.get(name) ?? 0) + 1);
  return Array.from(counts, ([name, count]) => {
    const action = toolActions.get(name);
    if (!action) return `调用 ${name} ${count} 次`;
    return `${action} ${count} ${name === 'bash' ? '条命令' : '个文件'}`;
  }).join('、') || '思考';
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
    const { key, timestamp, thoughts, steps, error } = message;
    if (message.role === 'user') {
      finish(false);
      start = timestamp;
      blocks.push({ kind: 'message', key, timestamp, message });
      continue;
    }
    const body = !!message.text.trim();
    // A text preamble with tool calls is progress, not the final reply.
    if (thoughts.length || steps.length) {
      run ??= { kind: 'tools', key: `run:${key}`, timestamp: start, answered: false, units: [], errors: [] };
      const units = run.units;
      let nextThought = 0;
      function addThoughts(through: number) {
        while (nextThought <= through && nextThought < thoughts.length) {
          const index = nextThought++;
          const thought = thoughts[index];
          if (thought.text.trim() || thought.thinking) units.push({ key: `thought:${key}:${index}`, thought: { ...thought, index }, steps: [] });
        }
      }
      for (const step of steps) {
        addThoughts(step.thoughtIndex ?? thoughts.length - 1);
        if (!units.length) units.push({ key: `tool:${step.id}`, steps: [] });
        units.at(-1)!.steps.push(step);
      }
      addThoughts(thoughts.length - 1);
    }
    if (run) {
      const times = [timestamp, ...thoughts.flatMap(t => [t.startedAt, t.endedAt]), ...steps.flatMap(s => [s.startedAt, s.endedAt])];
      for (const time of times) {
        if (time === undefined) continue;
        run.timestamp = Math.min(run.timestamp ?? time, time);
        run.endTimestamp = Math.max(run.endTimestamp ?? time, time);
      }
      if (!body && error) run.errors.push({ key, error });
    }
    if (body && !steps.length) finish(true);
    if (body || (!run && error)) blocks.push({ kind: 'message', key, timestamp, message: { ...message, thoughts: [], steps: [] } });
  }
  finish(false);
  return blocks;
}

function contentEntries(blocks: TranscriptBlock[]) {
  return blocks.flatMap(block => {
    if (block.kind === 'message') return [{ key: `message:${block.key}`, offset: block.key }];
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
