type Event = Record<string, unknown>;

export interface TraceStep {
  id: string;
  offset: number;
  name: string;
  input: string;
  fileArgs?: Event;
  thoughtIndex?: number;
  patch?: string;
  summary: string;
  output: string;
  startedAt?: number;
  endedAt?: number;
  status: 'running' | 'done' | 'error';
}

export interface TranscriptThought {
  text: string;
  offset: number;
  startedAt?: number;
  endedAt?: number;
  thinking?: boolean;
}

export interface TranscriptMessage {
  key: number;
  role: 'user' | 'assistant';
  timestamp?: number;
  text: string;
  thoughts: TranscriptThought[];
  error: string;
  steps: TraceStep[];
}

function record(value: unknown): Event | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Event;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function blocks(value: unknown): Event[] {
  return Array.isArray(value) ? value.map(record).filter((block): block is Event => !!block) : [];
}

function content(value: unknown): string {
  if (!Array.isArray(value)) return text(value);
  return blocks(value).map(block => block.type === 'image' ? '[图片]' : text(block.text)).filter(Boolean).join('\n');
}

export function firstUserMessage(events: readonly Event[]) {
  for (const event of events) {
    const message = record(event.message);
    if (message?.role === 'user' && event.type !== 'message_start') return content(message.content);
  }
}

export function originalThought(event: Event, index: number) {
  const message = record(event.message) ?? record(record(event.assistantMessageEvent)?.partial);
  const thoughts = blocks(message?.content).filter(part => part.type === 'thinking');
  return text(thoughts[index]?.thinking);
}

function finalContent(data: Event): string {
  return JSON.stringify([data.role, data.content, data.errorMessage]);
}

function timestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(new Date(value).getTime())) return value;
}

function hasArguments(args: unknown): boolean {
  return typeof args === 'string' ? !!args.trim() : Object.keys(record(args) ?? {}).length > 0;
}

function commandSummary(command: string): string {
  const clean = command.trim().replace(/^(?:cd[ \t]+(?:"[^"]*"|'[^']*'|[^;&\n"']+?)[ \t]*(?:&&|;|\n)\s*)+/, '');
  if (/^git\s+status\b/.test(clean)) return '查看 git 状态';
  if (/^git\s+diff\b/.test(clean)) return '查看 git 变更';
  const script = /^(?:pnpm|npm|yarn|bun)\s+(?:--filter\s+\S+\s+)?(?:(?:run|exec)\s+)?([\w-]+)/.exec(clean)?.[1];
  if (script === 'test' || script === 'vitest' || /^(?:vitest|pytest|cargo test|go test)\b/.test(clean)) return '运行测试';
  if (script === 'build' || /^(?:cargo build|go build)\b/.test(clean)) return '运行构建';
  const search = /^(?:rg|grep)\s+(?:-\S+\s+)*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(clean);
  const intent = search ? `搜索 ${search[1] ?? search[2] ?? search[3]}` : clean.split(/\n|&&|;/)[0];
  return intent.trim().slice(0, 80);
}

function summarize(name: string, args: unknown, input: string): string {
  const fields = record(args);
  if (name === 'bash') return text(fields?.summary).trim() || commandSummary(text(fields?.command) || input);
  if (name === 'read' || name === 'edit' || name === 'write') {
    return text(fields?.path ?? fields?.file_path).split(/[\\/]/).at(-1) ?? '';
  }
  for (const key of ['command', 'path', 'pattern', 'url', 'query']) {
    const value = fields?.[key];
    if (typeof value === 'string' && value) return value;
  }
  return input.replace(/\s+/g, ' ').slice(0, 80);
}

/** Project the whole retained window so tools and messages can span reads. */
export function normalizeTranscript(events: readonly Event[], offsets?: readonly number[]): TranscriptMessage[] {
  const messages: TranscriptMessage[] = [];
  const calls = new Map<string, { step: TraceStep; owner: TranscriptMessage }>();
  let settledBefore = 0;
  let active: TranscriptMessage | undefined;
  let assistant: TranscriptMessage | undefined;
  let lastFinal: string | undefined;

  function message(key: number, role: TranscriptMessage['role']) {
    const item: TranscriptMessage = { key, role, text: '', thoughts: [], error: '', steps: [] };
    messages.push(item);
    if (role === 'assistant') assistant = item;
    else assistant = undefined;
    return item;
  }

  function tool(key: number, data: Event, phase: 'call' | 'update' | 'result', declaration?: TranscriptMessage) {
    const id = text(data.toolCallId ?? data.id);
    const name = text(data.toolName ?? data.name);
    const result = data.result ?? data.partialResult;
    const resultFields = record(result);
    const output = content(resultFields?.content ?? result ?? data.content ?? data.output);
    const known = id ? calls.get(id) : undefined;
    let step = known?.step;
    if (known && declaration && known.owner !== declaration) {
      // An early result belongs under the assistant that declared the call, even across text blocks.
      known.owner.steps.splice(known.owner.steps.indexOf(known.step), 1);
      known.owner = declaration;
      known.step.offset = key;
      declaration.steps.push(known.step);
    }
    if (!id && phase !== 'call') {
      const sameTool = assistant?.steps.filter(item => item.name === name) ?? [];
      step = sameTool.find(item => item.status === 'running');
      if (!step && phase === 'result') step = sameTool.find(item => item.output === output);
    }
    if (!step) {
      step = { id: id || `offset:${key}`, offset: key, name: name || '工具', input: '', summary: '', output: '', status: 'running' };
      const owner = declaration ?? assistant ?? message(key, 'assistant');
      owner.steps.push(step);
      if (id) calls.set(id, { step, owner });
    }
    if (name) step.name = name;
    const args = data.args ?? data.arguments ?? data.input;
    if ((declaration || !step.input || (step.name === 'bash' && text(record(args)?.summary).trim())) && hasArguments(args)) {
      step.input = typeof args === 'string' ? args : JSON.stringify(args, null, 2);
      step.summary = summarize(step.name, args, step.input);
      if (step.name === 'read' || step.name === 'edit' || step.name === 'write') step.fileArgs = record(args);
    }
    if (phase === 'call') {
      step.startedAt ??= timestamp(data.timestamp);
      return step;
    }
    if (phase === 'update' && step.status !== 'running') return;
    if (output) step.output = output;
    if (phase === 'result') {
      step.endedAt ??= timestamp(data.timestamp);
      if (step.status !== 'error') step.status = data.isError === true || resultFields?.isError === true ? 'error' : 'done';
      if (step.name === 'edit') {
        const patch = text(record(resultFields?.details ?? data.details)?.patch);
        if (patch) step.patch = patch;
      }
    }
  }

  function applyMessage(key: number, data: Event, phase: 'start' | 'update' | 'end', event: Event, delta?: Event) {
    if (data.role === 'toolResult') {
      if (phase === 'end') tool(key, data, 'result');
      return;
    }
    const role = data.role ?? (delta && 'assistant');
    if (role !== 'assistant' && role !== 'user') return;
    if (phase === 'start' || active?.role !== role) {
      active = message(typeof event.messageOffset === 'number' ? event.messageOffset : key, role);
    }
    const item = active;
    const parts = blocks(data.content);
    const body = content(data.content);
    if (body) item.text = body;
    else if (delta?.type === 'text_delta') item.text += text(delta.delta);
    item.timestamp = timestamp(data.timestamp) ?? timestamp(event.timestamp) ?? item.timestamp;
    const thoughts = parts.filter(part => part.type === 'thinking');
    if (thoughts.length) {
      item.thoughts = thoughts.map(part => ({ text: text(part.thinking), offset: key,
        startedAt: timestamp(part.startedAt), endedAt: timestamp(part.endedAt) }));
    } else if (delta?.type === 'thinking_delta') {
      if (!item.thoughts.length) item.thoughts.push({ text: '', offset: key });
      item.thoughts.at(-1)!.text += text(delta.delta);
    }
    const last = item.thoughts.at(-1);
    if (last) last.thinking = phase === 'update' && event.provisional === true &&
      (delta?.type === 'thinking_delta' || parts.at(-1)?.type === 'thinking');
    if (phase === 'end' || phase === 'update') {
      let thoughtIndex = thoughts.length ? -1 : item.thoughts.length - 1;
      for (const part of parts) {
        if (part.type === 'thinking') thoughtIndex++;
        if (part.type !== 'toolCall' && part.type !== 'tool_use') continue;
        if (phase === 'update' && (!part.id || !hasArguments(record(part.arguments)))) continue;
        const step = tool(key, part, 'call', item);
        if (step) step.thoughtIndex = thoughtIndex;
      }
      if (phase === 'end' || lastFinal || item.steps.length) settledBefore = messages.length - 1;
    }
    if (phase === 'end') {
      item.error = text(data.errorMessage) || (data.stopReason === 'aborted' ? '会话已中止' : data.stopReason === 'error' ? '会话出错' : '');
      active = undefined;
    }
  }

  for (const [index, event] of events.entries()) {
    const key = offsets?.[index] ?? index;
    const data = record(event.message);
    switch (event.type) {
      case 'agent_start':
      case 'turn_start':
        active = assistant = undefined;
        lastFinal = undefined;
        settledBefore = messages.length;
        if (event.type === 'agent_start') calls.clear();
        break;
      case 'thinking_delta':
      case 'text_delta':
        applyMessage(key, {}, 'update', event, event);
        break;
      case 'message_start':
      case 'message_update':
      case 'message_end': {
        const delta = record(event.assistantMessageEvent);
        const phase = event.type === 'message_end' ? 'end' : event.type === 'message_start' ? 'start' : 'update';
        applyMessage(key, data ?? record(delta?.partial) ?? {}, phase, event, delta);
        if (phase === 'end' && data?.role === 'assistant') lastFinal = finalContent(data);
        break;
      }
      case 'turn_end':
        if (data && finalContent(data) !== lastFinal) {
          // A page can start with results for the call echoed in this turn summary.
          if (!lastFinal && !active && data.role === 'assistant') active = assistant;
          applyMessage(key, data, 'end', event);
          lastFinal = finalContent(data);
        }
        for (const result of blocks(event.toolResults)) tool(key, result, 'result');
        settledBefore = messages.length;
        break;
      case 'tool_execution_start': tool(key, event, 'call'); break;
      case 'tool_execution_update': tool(key, event, 'update'); break;
      case 'tool_execution_end': tool(key, event, 'result'); break;
      case 'error':
        (assistant ?? message(key, 'assistant')).error = text(event.errorMessage) || text(event.message) || '会话出错';
        break;
      case 'agent_end':
      case 'agent_settled':
        settledBefore = messages.length;
        if (event.aborted === true) (assistant ?? message(key, 'assistant')).error ||= '会话已中止';
        break;
    }
  }
  // Pi waits for all parallel tools before the next reply. A sibling result alone is not a turn boundary.
  for (const [index, item] of messages.entries()) {
    // An update can lead its call across a poll. Wait for the arguments before showing an unnamed action.
    item.steps = item.steps.filter(step => step.input || step.status !== 'running' || (step.name !== 'bash' && step.name !== 'read'));
    if (index < settledBefore) {
      for (const step of item.steps) if (step.status === 'running') step.status = 'done';
    }
  }
  return messages.filter(item => item.text.trim() || item.thoughts.some(thought => thought.text.trim() || thought.thinking) || item.error || item.steps.length);
}
