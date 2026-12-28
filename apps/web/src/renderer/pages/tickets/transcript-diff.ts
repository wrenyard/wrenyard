import type { TraceStep } from './transcript-model';
import { parseUnifiedDiff, patchLines, type DiffLine } from '../../lib/unified-diff';

interface FileChangePreview {
  lines: DiffLine[];
  copy: string;
  truncation: string[];
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function fileDetail(step: TraceStep) {
  if (step.name === 'read') {
    const args = step.fileArgs ?? {};
    const offset = positiveNumber(args.offset) ?? positiveNumber(args.StartLine) ?? positiveNumber(args.startLine) ?? positiveNumber(args.start_line);
    const limit = positiveNumber(args.limit) ?? positiveNumber(args.Limit);
    const endLine = positiveNumber(args.EndLine) ?? positiveNumber(args.endLine) ?? positiveNumber(args.end_line);
    const start = offset ?? 1;
    if (limit) return `#L${start}-${start + limit - 1}`;
    if (endLine && endLine >= start) return `#L${start}-${endLine}`;
    return offset ? `#L${start}` : '';
  }
  const preview = fileChangePreview(step);
  if (!preview || preview.truncation.length) return '';
  let added = 0, removed = 0;
  for (const line of preview.lines) {
    if (line.kind === 'added') added++;
    if (line.kind === 'removed') removed++;
  }
  return { added, removed };
}

function splitText(value: string) {
  const marker = /(?:^|\r?\n)(…\[已截断 \d+ KiB\])$/.exec(value);
  const body = marker ? value.slice(0, marker.index) : value;
  return { lines: patchLines(body), truncation: marker?.[1] };
}

function patchPreview(patch: string): FileChangePreview | undefined {
  const source = splitText(patch);
  // A patch the backend clipped can end inside a line; only that unfinished last line is forgiven.
  let lines = parseUnifiedDiff(source.lines);
  if (!lines && source.truncation) lines = parseUnifiedDiff(source.lines.slice(0, -1));
  if (!lines || !lines.some(line => line.kind === 'added' || line.kind === 'removed')) return;
  return { lines, copy: patch, truncation: source.truncation ? [source.truncation] : [] };
}

function appendText(preview: FileChangePreview, text: string, kind: 'added' | 'removed', numbered = false) {
  const source = splitText(text);
  for (const [index, line] of source.lines.entries()) {
    preview.lines.push({ kind, text: line, number: numbered ? index + 1 : undefined });
  }
  if (source.truncation) preview.truncation.push(source.truncation);
}

export function fileChangePreview(step: TraceStep): FileChangePreview | undefined {
  const args = step.fileArgs;
  if (step.name === 'write') {
    const written = typeof args?.content === 'string' ? args.content
      : typeof args?.Content === 'string' ? args.Content
        : typeof args?.CodeContent === 'string' ? args.CodeContent : undefined;
    if (written !== undefined) {
      const preview: FileChangePreview = { lines: [], copy: written, truncation: [] };
      appendText(preview, written, 'added', true);
      return preview;
    }
  }
  if (step.name !== 'edit') return;
  const fromPatch = (step.patch && patchPreview(step.patch)) || (typeof args?.patch === 'string' && patchPreview(args.patch));
  if (fromPatch) return fromPatch;
  if (!args) return;

  const edits: unknown[] = Array.isArray(args.edits) ? args.edits
    : Array.isArray(args.Edits) ? args.Edits
      : Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [args];
  const preview: FileChangePreview = { lines: [], copy: step.input, truncation: [] };
  for (const [index, edit] of edits.entries()) {
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) return;
    const fields = edit as Record<string, unknown>;
    const oldText = fields.oldText ?? fields.old_string ?? fields.Target ?? fields.TargetContent;
    const newText = fields.newText ?? fields.new_string ?? fields.Replacement ?? fields.ReplacementContent;
    if (typeof oldText !== 'string' || typeof newText !== 'string') return;
    if (index > 0) preview.lines.push({ kind: 'gap' });
    appendText(preview, oldText, 'removed');
    appendText(preview, newText, 'added');
  }
  if (edits.length > 0) return preview;
}
