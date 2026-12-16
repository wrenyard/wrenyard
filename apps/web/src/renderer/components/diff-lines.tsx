import { useMemo, type ComponentProps, type CSSProperties, type ReactNode } from 'react';
import { cn } from 'cn';
import type { DiffLine } from '../lib/unified-diff';

const chunkLines = 200;
/** Code point ranges whose glyphs fill two cells of a monospace grid: the wide and fullwidth forms of East Asian scripts and emoji. */
const wideRanges: readonly [from: number, to: number][] = [
  [0x1100, 0x115f], [0x2e80, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe4f], [0xff00, 0xff60], [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd],
];
const wide = (point: number) => wideRanges.some(([from, to]) => point >= from && point <= to);

/** A change count of a diff: `+N` in green and `−M` in red, each shown only when it is not zero. */
export function DiffStat({ additions = 0, deletions = 0, className }: { additions?: number; deletions?: number; className?: string }) {
  return <span className={cn('inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums', className)}>
    {additions > 0 && <span className="text-success">+{additions}</span>}
    {deletions > 0 && <span className="text-destructive">−{deletions}</span>}
  </span>;
}

type Code = Extract<DiffLine, { kind: 'added' | 'removed' | 'context' }>;
const oldNumber = (line: Code) => line.kind === 'removed' ? line.number : line.kind === 'context' ? line.oldNumber : undefined;
const newNumber = (line: Code) => line.kind === 'added' || line.kind === 'context' ? line.number : undefined;

/** The cells a text fills in a monospace grid: a tab reaches the next stop of eight, a wide glyph takes two. */
function cells(text: string): number {
  let count = 0;
  for (const char of text) {
    const point = char.codePointAt(0)!;
    count += point < 0x1100 ? (char === '\t' ? 8 - (count % 8) : 1) : wide(point) ? 2 : 1;
  }
  return count;
}
/** The largest of the given numbers; a missing one counts as zero. */
function largest(values: readonly (number | undefined)[]): number {
  let max = 0;
  for (const value of values) max = Math.max(max, value ?? 0);
  return max;
}

const addedTint = 'bg-success/9 text-foreground dark:bg-success/13';
const removedTint = 'bg-destructive/9 text-foreground dark:bg-destructive/13';

/**
 * The fixed part of an editor row: the line's number in the old and in the new file, then its sign. It stays
 * in view while the code scrolls sideways beneath it.
 */
function Gutter({ old, new: updated, sign }: { old?: number; new?: number; sign?: ReactNode }) {
  return <span data-diff-gutter="" className="sticky left-0 z-[1] grid grid-cols-[var(--diff-old-width)_var(--diff-new-width)_1ch] gap-x-2 border-r border-border-soft bg-background px-2">
    <span data-diff-number="old" className="select-none text-right tabular-nums text-muted-foreground">{old}</span>
    <span data-diff-number="new" className="select-none text-right tabular-nums text-muted-foreground">{updated}</span>
    <span className="select-none">{sign}</span>
  </span>;
}

/**
 * The lines of a parsed unified diff, for the transcript preview and the ticket diff view alike: line numbers,
 * the sign and the text.
 *
 * The preview form has one number column (a removed line keeps its old number) and wraps a long line.
 * The `editor` form of the diff view shows two number columns, the old and the new file's, and gives every row
 * the width of the longest line, so the code scrolls sideways under a gutter that stays in place.
 *
 * With `hunkHeaders` each `@@` line is a band above its hunk, naming the function Git found for it; the
 * transcript gets a `gap` between two hunks instead.
 *
 * The one place diff colors live (approved exception to the monochrome palette): an added line has a very light
 * green tint and a green `+`, a removed line a very light red tint and a red `−`; both keep the primary text color,
 * and context lines read as secondary text. The tints stay equally low in dark mode.
 *
 * Every 200 lines form a block the browser may skip while it is off screen, so a long diff stays cheap.
 */
export function DiffLines({ lines, hunkHeaders = false, editor = false, gap, className, style, ...region }: {
  lines: DiffLine[];
  /** Show each `@@` line with its function name, as the diff view does. */
  hunkHeaders?: boolean;
  /** The diff view's form on a wide container: two number columns and code that scrolls sideways instead of wrapping. */
  editor?: boolean;
  /** What separates two hunks when their headers are not shown; the transcript shows `⋯`. */
  gap?: ReactNode;
} & ComponentProps<'div'>) {
  const widths = useMemo(() => {
    const code = lines.filter((line): line is Code => line.kind !== 'hunk' && line.kind !== 'gap' && line.kind !== 'notice');
    const shape = { number: `${largest(code.map(line => line.number)).toString().length}ch`, old: '', new: '', columns: 0 };
    if (!editor) return shape;
    // Two number columns stay apart even where a file has a single line.
    return { ...shape, old: `${largest(code.map(oldNumber)).toString().length}ch`,
      new: `${Math.max(1, largest(code.map(newNumber))).toString().length}ch`, columns: Math.max(0, ...code.map(line => cells(line.text))) };
  }, [lines, editor]);
  const gridStyle = {
    '--diff-number-width': widths.number, '--diff-old-width': widths.old || undefined, '--diff-new-width': widths.new || undefined,
    '--diff-columns': editor ? widths.columns : undefined, ...style,
  } as CSSProperties;
  const body = Array.from({ length: Math.ceil(lines.length / chunkLines) }, (_, chunk) => {
    const start = chunk * chunkLines;
    const rows = lines.slice(start, Math.min(start + chunkLines, lines.length));
    return <div key={start} className={chunk > 0 ? '[content-visibility:auto]' : undefined}
      style={chunk > 0 ? { containIntrinsicBlockSize: `auto ${rows.length * 1.25}rem` } : undefined}>
      {rows.map((line, index) => {
        if (line.kind === 'gap') return <div key={index} className="contents">{gap}</div>;
        if (line.kind === 'hunk') return hunkHeaders
          ? <div key={index} data-diff-hunk="" className="flex min-w-0 items-baseline gap-2 border-b border-border-soft bg-surface-container px-2 py-1">
            <span className="shrink-0 text-faint-foreground">@@ {line.old} {line.new} @@</span>
            {line.heading && <span className="min-w-0 truncate text-muted-foreground"> {line.heading}</span>}
          </div>
          : <div key={index} className="contents">{gap}</div>;
        const sign = line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : '';
        const tone = line.kind === 'added' ? 'text-success' : line.kind === 'removed' ? 'text-destructive' : undefined;
        const tint = line.kind === 'added' ? addedTint : line.kind === 'removed' ? removedTint : undefined;
        if (line.kind === 'notice') return editor
          ? <div key={index} className="grid grid-cols-[auto_minmax(0,1fr)]"><Gutter /><code className="px-2">{line.text}</code></div>
          : <div key={index} className="px-2">{line.text}</div>;
        return editor
          ? <div key={index} data-diff-line={line.kind} className="grid grid-cols-[auto_minmax(0,1fr)]">
            <Gutter old={oldNumber(line)} new={newNumber(line)} sign={<span className={cn(tone)}>{sign}</span>} />
            <code className={cn('whitespace-pre px-2', tint)}>{line.text}</code>
          </div>
          : <div key={index} data-diff-line={line.kind} className={cn('grid grid-cols-[var(--diff-number-width)_1ch_minmax(0,1fr)] gap-x-2 px-2', tint)}>
            <span className="select-none text-right tabular-nums text-muted-foreground">{line.number}</span>
            <span className={cn('select-none', tone)}>{sign}</span>
            <code className="whitespace-pre-wrap wrap-anywhere">{line.text}</code>
          </div>;
      })}
    </div>;
  });
  return <div tabIndex={editor ? 0 : undefined} {...region} style={gridStyle}
    className={cn('font-mono text-[11px] leading-5 text-muted-foreground', editor && 'overflow-x-auto', className)}>
    {editor
      // Rows as wide as the longest line keep the tint of a short line reaching the right edge while the code scrolls.
      ? <div className="min-w-full" style={{ minWidth: 'calc(var(--diff-columns) * 1ch + var(--diff-old-width) + var(--diff-new-width) + 3rem + 1px)' }}>{body}</div>
      : body}
  </div>;
}
