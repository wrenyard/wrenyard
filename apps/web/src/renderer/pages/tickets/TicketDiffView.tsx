import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, RefreshCw } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { usePanelRef } from 'react-resizable-panels';
import { cn } from 'cn';
import type { TicketDiffOmission } from '@wrenyard/protocol/workspace';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { TranscriptCopy } from '../../components/ai-elements/transcript';
import { DiffLines, DiffStat } from '../../components/diff-lines';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../../components/ui/resizable';
import { Button } from '../../components/ui/button';
import { NativeSelect } from '../../components/ui/native-select';
import { useShellLayout } from '../../lib/layout';
import { fileHeaderNotices, parseUnifiedDiff, patchLines, splitFilePatches, type DiffLine } from '../../lib/unified-diff';
import { useTicketOffline } from '../../lib/queries';
import { pushSidePanel } from '../../lib/side-panel';
import { ticketDetailQuery } from '../../lib/ticket-queries';
import { OfflineOwnerNotice } from './OfflineOwnerNotice';
import { buildDiffTree, diffTreeRows } from './diff-tree';
import { canShowDiff, changeSourceNotice, ReadError, useTicketChanges, type DiffSelection } from './TicketChangesSection';
import { ticketDiffState } from './workbench-state';

type DiffFile = WorkspaceResult<'ticket.diff'>['files'][number];

/** A diff gets the directory tree beside it once its container is this wide; 16px of hysteresis keeps a dragged split from flapping. */
const wideWidth = 760;
/** A file opens by default with at most this many changed lines, and only while the files opened before it have fewer in total. */
const openFileLines = 400;
const openTotalLines = 3000;
/** The directory tree opens this wide, and a reader drags it between these widths; the canvas keeps the rest. */
const treeDefault = 300;
const treeMin = 200;
const treeMax = 560;
const canvasMin = 320;
const treeWidthKey = 'wrenyard.diff-tree-width';

const omissions: Record<TicketDiffOmission, { tag: string; text: string }> = {
  binary: { tag: '二进制', text: '二进制文件，不显示内容' },
  too_large: { tag: '过大', text: '文件过大，不显示内容' },
  submodule: { tag: '子模块', text: '子模块变更，不显示内容' },
  // Left out of one read by the patch budget; it is read when the reader expands the file.
  budget: { tag: '未读取', text: '超出单次读取总量' },
};

/** The letter of a file's change in the status column and its color: a new file is green, a deleted one red, an edit amber. */
const marks: Record<DiffFile['status'], { mark: string; tone: string; label: string }> = {
  added: { mark: 'A', tone: 'text-success', label: '新增' },
  untracked: { mark: 'U', tone: 'text-success', label: '未跟踪' },
  copied: { mark: 'C', tone: 'text-success', label: '复制' },
  modified: { mark: 'M', tone: 'text-warning', label: '修改' },
  type_changed: { mark: 'T', tone: 'text-warning', label: '类型变更' },
  deleted: { mark: 'D', tone: 'text-destructive', label: '删除' },
  renamed: { mark: 'R', tone: 'text-muted-foreground', label: '重命名' },
};

function readTreeWidth() {
  try {
    const saved = Number(localStorage.getItem(treeWidthKey));
    if (saved >= treeMin && saved <= treeMax) return saved;
  } catch { /* Use the default when storage is unavailable. */ }
  return treeDefault;
}

/** Whether an animation is skipped: the reader asked for less motion in the app or in the system. */
function reducedMotion() {
  return document.documentElement.dataset.motion === 'reduce' || matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** One diff read: a scope of a ticket, or the single file of a scope that a `paths` request reads again. */
export function ticketDiffQuery(api: WorkspaceBridge['ticket'], generation: number, ticketKey: string, selection: DiffSelection, paths?: string[]) {
  return {
    queryKey: ['workspace', generation, 'ticket', ticketKey, 'diff', selection.scope, selection.commit, paths] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.diff({ key: ticketKey, scope: selection.scope,
      ...(selection.commit && { commit: selection.commit }), ...(paths && { paths }) }, signal),
    retry: false, staleTime: 30_000, gcTime: 60_000, refetchOnWindowFocus: false, refetchOnReconnect: false,
  };
}

function splitPath(path: string): [name: string, directory: string] {
  const cut = path.lastIndexOf('/');
  return [path.slice(cut + 1), path.slice(0, Math.max(cut, 0))];
}

/** The lines and header notices of one file's patch; undefined when the patch is not a unified diff. */
function readPatch(patch: string): { lines: DiffLine[]; notices: string[] } | undefined {
  const lines: DiffLine[] = [];
  // An untracked file arrives as one hunk that adds every line, without a `diff --git` header.
  const sections = splitFilePatches(patch);
  for (const section of sections.length ? sections : [patch]) {
    const parsed = parseUnifiedDiff(patchLines(section), { hunkHeaders: true });
    if (!parsed) return undefined;
    lines.push(...parsed);
  }
  return { lines, notices: fileHeaderNotices(patch) };
}

/** The files that open by default: none that is oversized or unread, and only while fewer than `openTotalLines` are open. */
function defaultOpenFiles(files: readonly DiffFile[]): Set<string> {
  const open = new Set<string>();
  let lines = 0;
  for (const file of files) {
    const count = (file.additions ?? 0) + (file.deletions ?? 0);
    if (file.omitted || count > openFileLines || lines > openTotalLines) continue;
    open.add(file.path);
    lines += count;
  }
  return open;
}

function StatusMark({ status }: { status: DiffFile['status'] }) {
  const { mark, tone, label } = marks[status];
  return <span data-diff-status={status} title={label}
    className={cn('w-3 shrink-0 text-center font-mono text-[11px] font-semibold', tone)}>{mark}</span>;
}

function FileBody({ file, editor }: { file: DiffFile; editor: boolean }) {
  const parsed = useMemo(() => file.patch === undefined ? undefined : readPatch(file.patch), [file.patch]);
  if (file.omitted) {
    const lines = (file.additions ?? 0) + (file.deletions ?? 0);
    return <p className="px-1 text-xs text-muted-foreground">
      {file.omitted === 'too_large' && lines > 0 ? `文件过大（${lines} 行），不显示内容` : omissions[file.omitted].text}
    </p>;
  }
  if (!parsed) return <p role="alert" className="px-1 text-xs text-destructive">无法显示此文件的改动。</p>;
  if (parsed.lines.length === 0) return <p className="px-1 text-xs text-muted-foreground">{parsed.notices.join(' · ') || '没有文本内容变更'}</p>;
  return <>
    <div className="overflow-clip rounded-lg border border-border bg-background">
      <DiffLines role="region" aria-label="文件 Diff" lines={parsed.lines} hunkHeaders editor={editor} className="py-1" />
    </div>
    {parsed.notices.length > 0 && <p className="px-1 pt-1 text-[11px] text-muted-foreground">{parsed.notices.join(' · ')}</p>}
  </>;
}

/**
 * One file of the diff: a collapsible block whose header stays on top while the canvas scrolls. The header
 * names the file in bold above its folder, as an editor's excerpt header does.
 */
function FileSection({ file, open, editor, selection, api, generation, ticketKey, onToggle }: {
  file: DiffFile; open: boolean; editor: boolean; selection: DiffSelection; onToggle: (open: boolean) => void;
  api: WorkspaceBridge; generation: number; ticketKey: string;
}) {
  const [name, directory] = splitPath(file.path);
  const [oldName, oldDirectory] = file.oldPath ? splitPath(file.oldPath) : [];
  const path = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
  // A renamed file is bold as `old → new`; one that only moved names both folders on the line below.
  const heading = oldName !== undefined && oldName !== name ? `${oldName} → ${name}` : name;
  const folder = oldDirectory !== undefined && oldDirectory !== directory ? `${oldDirectory || '/'} → ${directory || '/'}` : directory;
  // A file left out by the patch budget is read on its own once the reader expands it.
  const again = useQuery({ ...ticketDiffQuery(api.ticket, generation, ticketKey, selection, [file.path]), enabled: open && file.omitted === 'budget' });
  const reread = again.data?.files.find(item => item.path === file.path);
  const shown = reread ?? file;
  const waiting = file.omitted === 'budget' && !reread;
  return <details data-diff-file={file.path} open={open} className="group/file"
    onToggle={event => { if (event.currentTarget.open !== open) onToggle(event.currentTarget.open); }}>
    <summary title={path} onClick={event => { event.preventDefault(); onToggle(!open); }}
      className="sticky top-0 z-[1] flex min-h-9 cursor-pointer list-none items-center gap-2 border-b border-border-soft bg-surface-canvas px-4 py-1.5 marker:hidden hover:bg-surface-container-low/60">
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground group-open/file:rotate-90" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <StatusMark status={file.status} />
          <span data-diff-file-name="" className="truncate text-xs font-semibold text-foreground">{heading}</span>
          {shown.omitted && <span className="shrink-0 rounded-sm bg-surface-container px-1 text-[10px] text-muted-foreground">{omissions[shown.omitted].tag}</span>}
        </span>
        {folder && <span data-diff-file-dir="" className="block truncate pl-[22px] font-mono text-[11px] text-faint-foreground">{folder}</span>}
      </span>
      <DiffStat additions={file.additions} deletions={file.deletions} />
      <span onClick={event => event.stopPropagation()} className="flex shrink-0"><TranscriptCopy value={file.path} label="复制路径" /></span>
    </summary>
    {open && waiting && (again.isPending
      ? <p role="status" className="px-5 py-2 text-xs text-muted-foreground">正在读取此文件…</p>
      : <div className="px-5 py-2"><ReadError error={again.error} fallback="无法读取此文件：" onRetry={() => void again.refetch()} /></div>)}
    {/* The body is a layer of its own, so the fixed line numbers of the code stay beneath the file headers that float above. */}
    {open && !waiting && <div className="isolate min-w-0 space-y-1.5 px-4 pb-4 pt-3"><FileBody file={shown} editor={editor} /></div>}
  </details>;
}

/**
 * The directory tree of a wide diff view, as an editor's project panel lists the changed files: folders first,
 * a file by its name with its change and line counts. A click on a file scrolls the canvas to it; the file the
 * canvas is on stays highlighted and in view.
 */
function FileTree({ files, active, folded, onFold, onJump }: {
  files: DiffFile[]; active: number; folded: ReadonlySet<string>; onFold: (path: string) => void; onJump: (index: number) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const tree = useMemo(() => buildDiffTree(files), [files]);
  const rows = diffTreeRows(tree, folded);
  // The panel follows the canvas: the file it is on is brought into view, unless the reader folded its folder.
  useLayoutEffect(() => {
    const list = scroller.current;
    const row = list?.querySelector<HTMLElement>('[data-kind="file"][aria-current="true"]');
    if (!list || !row) return;
    const frame = list.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    if (box.top < frame.top) list.scrollTop += box.top - frame.top;
    else if (box.bottom > frame.bottom) list.scrollTop += box.bottom - frame.bottom;
  }, [active, rows]);
  return <nav aria-label="变更文件" data-diff-file-list="" className="flex h-full min-h-0 min-w-0 flex-col">
    <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border-soft pl-3 pr-2.5">
      <span className="text-xs font-medium text-foreground">变更</span>
      <span className="ml-auto font-mono text-[11px] tabular-nums text-faint-foreground">{files.length}</span>
    </div>
    <div ref={scroller} data-tree-scroll="" className="min-h-0 flex-1 overflow-y-auto py-1">
      <ul className="min-w-0">
        {rows.map(node => {
          const style = { paddingLeft: 6 + node.depth * 12 } as CSSProperties;
          if (node.kind === 'dir') {
            const shut = folded.has(node.path);
            return <li key={node.path}>
              <button type="button" data-tree-row={node.path} data-kind="dir" data-depth={node.depth} aria-expanded={!shut} title={node.path}
                style={style} onClick={() => onFold(node.path)}
                className="flex h-7 w-full min-w-0 items-center gap-1 pr-2 text-left text-xs text-foreground hover:bg-surface-container-low">
                {shut ? <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  : <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                <span className="min-w-0 truncate">{node.name}</span>
                <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-faint-foreground">{node.files}</span>
              </button>
            </li>;
          }
          const current = active === node.index;
          return <li key={node.path}>
            <button type="button" data-tree-row={node.path} data-kind="file" data-depth={node.depth} data-diff-target={node.path}
              aria-current={current ? 'true' : undefined} title={node.file.oldPath ? `${node.file.oldPath} → ${node.file.path}` : node.file.path}
              style={style} onClick={() => onJump(node.index)}
              className={cn('flex h-7 w-full min-w-0 items-center gap-1.5 pr-2 text-left text-xs hover:bg-surface-container-low',
                current ? 'bg-surface-container-low font-medium text-foreground' : 'text-foreground/85')}>
              <StatusMark status={node.file.status} />
              <span className="min-w-0 flex-1 truncate">{node.name}</span>
              <DiffStat additions={node.file.additions} deletions={node.file.deletions} />
            </button>
          </li>;
        })}
      </ul>
    </div>
  </nav>;
}

/**
 * The diff of a ticket's changes, the next object above its ticket, laid out as an editor: a toolbar, a
 * directory tree beside a canvas of collapsible file blocks, and a canvas alone on a narrow container. The
 * scope switches between all changes, the uncommitted changes and single commits. New changes in the
 * worktree are announced, never swapped in while the reader is looking.
 */
export function TicketDiffView({ api, generation, ticketKey, scope, commit, file, target }: {
  api: WorkspaceBridge; generation: number; ticketKey: string; scope?: DiffSelection['scope']; commit?: string; file?: string; target?: object;
}) {
  const compact = useShellLayout() === 'compact';
  const saved = ticketDiffState(target, { scope, commit });
  const [selection, select] = useState(saved.selection);
  const [, revised] = useState(0);
  const offline = useTicketOffline(ticketKey);
  const detail = useQuery({ ...ticketDetailQuery(api.ticket, generation, ticketKey), enabled: !offline });
  const changes = useTicketChanges(api, generation, detail.data, !offline);
  const data = changes.data;
  const uncommitted = !!data?.worktree && data.worktree.uncommitted + data.worktree.untracked > 0;
  // A scope the ticket no longer has (its uncommitted changes were committed, a commit was rebased away) shows all changes instead.
  const current: DiffSelection = selection.scope === 'uncommitted' && !uncommitted ? { scope: 'all' }
    : selection.scope === 'commit' && !data?.commits.some(item => item.sha === selection.commit) ? { scope: 'all' } : selection;
  const diff = useQuery({ ...ticketDiffQuery(api.ticket, generation, ticketKey, current), enabled: !offline && canShowDiff(data) });
  const files = diff.data?.files ?? [];
  const defaults = useMemo(() => defaultOpenFiles(diff.data?.files ?? []), [diff.data]);
  // The summary follows the worktree; the open diff stays as read until the reader refreshes it.
  const stale = canShowDiff(data) && !!diff.data && data.fingerprint !== diff.data.fingerprint;

  const article = useRef<HTMLElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const initialFile = useRef(file);
  const pending = useRef<number | undefined>(undefined);
  const frame = useRef(0);
  // The file chosen in the tree, whose scroll the view starts itself: the canvas is not following a reader until it rests.
  const chosen = useRef<number | undefined>(undefined);
  const rest = useRef(0);
  const tree = usePanelRef();
  const [treePx, setTreePx] = useState(readTreeWidth);
  // Counts the layouts a reader changed with the divider; the width is read once that layout is on screen.
  const [resized, setResized] = useState(0);
  const [expanded, setExpanded] = useState(() => typeof window === 'undefined');
  const [active, setActive] = useState(0);
  // A phone keeps the stacked file blocks: the tree and the canvas do not share its width.
  const wide = expanded && !compact;
  useEffect(() => {
    if (!resized) return;
    const pixels = tree.current?.getSize().inPixels;
    if (!pixels || pixels < treeMin || pixels > treeMax) return;
    setTreePx(Math.round(pixels));
    try { localStorage.setItem(treeWidthKey, String(Math.round(pixels))); } catch { /* Keep the width for this session. */ }
  }, [resized, tree]);
  useLayoutEffect(() => {
    const element = article.current;
    if (!element) return;
    function resize(width: number) {
      if (width > 0) setExpanded(previous => width >= (previous ? wideWidth - 16 : wideWidth));
    }
    resize(element.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => resize(entries[0]?.contentRect.width ?? element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => () => {
    cancelAnimationFrame(frame.current);
    window.clearTimeout(rest.current);
  }, []);
  // The last file whose header passed the top edge of the scrolling canvas is the one the tree highlights.
  function track() {
    const element = area.current;
    if (!element) return;
    const edge = element.scrollTop + 24;
    let index = 0;
    element.querySelectorAll<HTMLElement>('[data-diff-file]').forEach((section, at) => { if (section.offsetTop <= edge) index = at; });
    setActive(index);
  }
  function release() {
    window.clearTimeout(rest.current);
    chosen.current = undefined;
  }
  function scrolled() {
    if (chosen.current !== undefined) {
      // The canvas is moving towards the chosen file: the highlight stays on it until that movement rests.
      window.clearTimeout(rest.current);
      rest.current = window.setTimeout(release, 160);
      return;
    }
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => { frame.current = 0; track(); });
  }
  function keyOf(path: string) { return `${current.scope}:${current.commit ?? ''}:${path}`; }
  function isOpen(file: DiffFile) { return saved.open.get(keyOf(file.path)) ?? defaults.has(file.path); }
  function setOpen(path: string, open: boolean) {
    saved.open.set(keyOf(path), open);
    revised(value => value + 1);
  }
  function fold(path: string) {
    if (!saved.folded.delete(path)) saved.folded.add(path);
    revised(value => value + 1);
  }
  /** Opens a file and scrolls to it. The tree keeps naming it until the reader scrolls on by themselves. */
  function jump(index: number) {
    if (!files[index]) return;
    setOpen(files[index].path, true);
    pending.current = index;
    chosen.current = index;
    setActive(index);
  }
  useLayoutEffect(() => {
    if (pending.current === undefined) return;
    const index = pending.current;
    pending.current = undefined;
    area.current?.querySelectorAll<HTMLElement>('[data-diff-file]')[index]?.scrollIntoView?.({ block: 'start', behavior: reducedMotion() ? 'instant' : 'smooth' });
    setActive(index);
  });
  // Consume the entry path once, after its scope loads. Refreshes must leave the reader in place.
  useLayoutEffect(() => {
    if (!initialFile.current || !area.current || !diff.isSuccess) return;
    const index = files.findIndex(item => item.path === initialFile.current);
    initialFile.current = undefined;
    if (index >= 0) jump(index);
  });
  function choose(next: string) {
    initialFile.current = undefined;
    const picked = next.startsWith('commit:') ? { scope: 'commit' as const, commit: next.slice(7) } : { scope: next as DiffSelection['scope'] };
    saved.selection = picked;
    setActive(0);
    select(picked);
  }
  function refresh() {
    if (!offline) void changes.refetch();
    if (canShowDiff(data)) void diff.refetch();
  }
  function showAll(open: boolean) {
    for (const file of files) saved.open.set(keyOf(file.path), open);
    revised(value => value + 1);
  }

  const touch = compact ? 'pointer-coarse:min-h-11 pointer-coarse:min-w-11' : undefined;
  const unavailable = !!data && (data.source === 'none' || !canShowDiff(data));
  const notice = data && (changeSourceNotice(data) ?? (unavailable ? '没有可显示的变更。' : undefined));
  const tool = cn('text-muted-foreground', touch);
  const canvas = <>
    {diff.isPending ? <p role="status" className="px-4 py-4 text-sm text-muted-foreground">正在读取 Diff…</p>
      : diff.isError ? <div className="px-4 py-4"><ReadError error={diff.error} fallback="无法读取 Diff：" onRetry={() => void diff.refetch()} /></div>
      : files.length === 0 ? <p role="status" className="px-4 py-4 text-sm text-muted-foreground">没有可显示的变更。</p>
      : files.map(file => <FileSection key={file.path} file={file} open={isOpen(file)} editor={wide} onToggle={open => setOpen(file.path, open)}
        selection={current} api={api} generation={generation} ticketKey={ticketKey} />)}
    {current.scope === 'all' && (data?.filesTruncated ?? 0) > 0 && <p className="px-4 py-3 text-xs text-muted-foreground">另有 {data?.filesTruncated} 个文件未列出</p>}
  </>;
  // A reader's own scroll, by wheel, touch, pointer or key, hands the highlight back to the canvas at once.
  const canvasArea = () => <div ref={area} data-diff-scroll="" onScroll={scrolled} onWheel={release} onTouchStart={release} onPointerDown={release} onKeyDown={release}
    className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">{canvas}</div>;
  return <article ref={article} data-ticket-diff=""
    className={cn('@container/diff flex h-full min-h-0 w-full min-w-0 flex-col bg-surface-canvas text-sm', compact && '[&_button]:min-h-11 [&_button]:min-w-11 [&_summary]:min-h-11')}>
    {offline ? <div className="px-4 py-4"><OfflineOwnerNotice owner={offline} /></div>
      : changes.isError ? <div className="px-4 py-4"><ReadError error={changes.error} fallback="无法读取变更：" onRetry={() => void changes.refetch()} /></div>
      : !data ? <p role="status" className="px-4 py-4 text-sm text-muted-foreground">正在读取变更…</p>
      : notice ? <div className="space-y-2 px-4 py-4 text-sm text-muted-foreground">
        <p role="status">{notice}</p>
        {data.source === 'follows_parent' && detail.data?.story_key && <button type="button" className="min-h-11 text-primary hover:underline"
          onClick={() => pushSidePanel({ view: 'ticket', ticketKey: detail.data.story_key!, generation })}>打开执行父单 {detail.data.story_key}</button>}
      </div>
      : <>
        <header data-diff-toolbar="" className="flex h-11 shrink-0 items-center gap-3 border-b border-border-soft px-3">
          {/* The scope names can be long commit subjects: the select gives up width first, and ellipsizes. */}
          <NativeSelect aria-label="Diff 范围" wrapperClassName="min-w-0 max-w-[55%]" className={cn('h-7 rounded-md text-xs text-foreground hover:bg-surface-container', touch)}
            value={current.scope === 'commit' ? `commit:${current.commit}` : current.scope} onChange={event => choose(event.target.value)}>
            <option value="all">全部变更</option>
            {uncommitted && <option value="uncommitted">未提交</option>}
            {data.commits.map(item => <option key={item.sha} value={`commit:${item.sha}`}>{item.sha.slice(0, 7)} {item.subject}</option>)}
          </NativeSelect>
          <p data-diff-summary="" className="min-w-0 shrink-0 truncate font-mono text-[11px] text-muted-foreground">{files.length} 文件
            <DiffStat className="ml-2" additions={files.reduce((sum, file) => sum + (file.additions ?? 0), 0)} deletions={files.reduce((sum, file) => sum + (file.deletions ?? 0), 0)} />
          </p>
          {stale && <p role="status" data-diff-stale="" className="text-xs text-muted-foreground">有新的改动 ·
            {' '}<button type="button" className="text-primary hover:underline" onClick={refresh}>刷新</button></p>}
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <Button variant="ghost" size="icon-sm" aria-label="全部展开" title="全部展开" disabled={!files.some(file => !isOpen(file))} className={tool} onClick={() => showAll(true)}><ChevronsUpDown /></Button>
            <Button variant="ghost" size="icon-sm" aria-label="全部收起" title="全部收起" disabled={!files.some(isOpen)} className={tool} onClick={() => showAll(false)}><ChevronsDownUp /></Button>
            <Button variant="ghost" size="icon-sm" aria-label="刷新 Diff" title="刷新" disabled={diff.isFetching} className={tool} onClick={refresh}><RefreshCw /></Button>
          </div>
        </header>
        {wide
          // The tree keeps its pixel width while the panel is resized; the width a reader drags it to is kept for the next diff.
          ? <ResizablePanelGroup orientation="horizontal" style={{ overflow: 'clip' }} className="min-h-0 min-w-0 flex-1"
            onLayoutChanged={(_layout, meta) => { if (meta.isUserInteraction) setResized(value => value + 1); }}>
            <ResizablePanel id="diff-tree" panelRef={tree} defaultSize={treePx} minSize={treeMin} maxSize={treeMax} groupResizeBehavior="preserve-pixel-size"
              className="h-full min-w-0 overflow-clip">
              <FileTree files={files} active={active} folded={saved.folded} onFold={fold} onJump={jump} />
            </ResizablePanel>
            <ResizableHandle id="diff-tree-divider" aria-label="调整目录树宽度" />
            <ResizablePanel id="diff-canvas" minSize={canvasMin} className="flex h-full min-w-0 flex-col overflow-clip">
              {canvasArea()}
            </ResizablePanel>
          </ResizablePanelGroup>
          : canvasArea()}
      </>}
  </article>;
}
