import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useDefaultLayout, usePanelRef } from 'react-resizable-panels';
import type { ShellPage } from '../../shell-contract';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../components/ui/resizable';
import { primaryPage } from './nav';

const DIRECTORY_MIN = 220;
const DIRECTORY_MAX = 400;
const CHANNEL_DIRECTORY_WIDTH = 'wrenyard.channel-directory-width';
const WORK_QUEUE_WIDTH = 'wrenyard.work-queue-width';
const LEGACY_DIRECTORY_WIDTH = 'wrenyard.directory-width';
const DETAIL_PANEL_IDS = ['main', 'detail'];
const DEFAULT_SPLIT = { main: 56, detail: 44 };
const MIN_SPLIT_WIDTH = 860;
// A portrait display needs more width before two wide columns read comfortably side by side.
const MIN_PORTRAIT_SPLIT_WIDTH = 1200;
const MIN_PANE_WIDTH = 420;
// Beside the directory, both panes still fit within MIN_SPLIT_WIDTH at the narrowest directory.
const MIN_DIRECTORY_PANE_WIDTH = (MIN_SPLIT_WIDTH - DIRECTORY_MIN) / 2;

type ShellSpace = 'narrow' | 'portrait' | 'wide';

function shellSpace(width: number, height: number): ShellSpace {
  if (width < MIN_SPLIT_WIDTH) return 'narrow';
  return height > width && width < MIN_PORTRAIT_SPLIT_WIDTH ? 'portrait' : 'wide';
}

/** The channel directory column: it stays beside the conversation, also while a thread is open. */
function directoryColumn(page: ShellPage, directoryOpen: boolean) {
  return directoryOpen && primaryPage(page) === 'channel';
}

function shellColumns(page: ShellPage, open: boolean, fullscreen: boolean, narrow: boolean, directoryOpen: boolean) {
  if (open && (fullscreen || narrow || !primaryPage(page))) return { left: false, main: false, detail: true };
  if (page === 'work') return { left: directoryOpen, main: !open, detail: open };
  // Only the user collapses the directory; opening a thread never folds it.
  return { left: directoryColumn(page, directoryOpen), main: true, detail: open };
}

type DirectoryWidthKind = 'channel' | 'work';

function directoryWidthKey(kind: DirectoryWidthKind) {
  return kind === 'work' ? WORK_QUEUE_WIDTH : CHANNEL_DIRECTORY_WIDTH;
}

function readDirectoryWidth(kind: DirectoryWidthKind) {
  try {
    const saved = localStorage.getItem(directoryWidthKey(kind)) ??
      (kind === 'channel' ? localStorage.getItem(LEGACY_DIRECTORY_WIDTH) : null);
    const width = Number(saved);
    if (width >= DIRECTORY_MIN && width <= DIRECTORY_MAX) return width;
  } catch { /* Use the default when storage is unavailable. */ }
  return 260;
}

export function ShellColumns({ page, open, fullscreen, directoryOpen, directory, main, detail, workEmpty, parkedPage }: {
  page: ShellPage; open: boolean; fullscreen: boolean; directoryOpen: boolean;
  directory: ReactNode; main: ReactNode; detail: (full: boolean, narrow: boolean) => ReactNode; workEmpty: ReactNode; parkedPage: ReactNode;
}) {
  const group = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState<ShellSpace>('wide');
  const leftPanel = usePanelRef();
  const layout = useDefaultLayout({ id: 'wrenyard.detail-layout', panelIds: DETAIL_PANEL_IDS, onlySaveAfterUserInteractions: true });
  useLayoutEffect(() => {
    const element = group.current;
    if (!element) return;
    function measure(width: number, height: number) {
      if (width > 0) setSpace(shellSpace(width, height));
    }
    measure(element.clientWidth, element.clientHeight);
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width, entry.contentRect.height));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const work = page === 'work';
  const widthKind: DirectoryWidthKind = work ? 'work' : 'channel';
  const [directoryWidths, setDirectoryWidths] = useState(() => ({
    channel: readDirectoryWidth('channel'),
    work: readDirectoryWidth('work'),
  }));
  const directoryWidth = directoryWidths[widthKind];
  // The work page pairs a slim queue with the detail, so a portrait display still fits both.
  const narrow = space === 'narrow' || (space === 'portrait' && !work);
  const columns = shellColumns(page, open, fullscreen, narrow, directoryOpen);
  const split = !work && columns.main && columns.detail;
  const paneMin = split ? (columns.left ? MIN_DIRECTORY_PANE_WIDTH : MIN_PANE_WIDTH) : undefined;
  const fullDetail = columns.detail && !columns.main && !columns.left && (narrow || fullscreen || !work);
  // Columns never scroll as a whole: `clip` keeps scrollIntoView() and focus() inside a column's own
  // scroller instead of letting them scroll a panel wrapper and shift its content out of place. The
  // group writes an inline `overflow: hidden`, which only an inline style can override.
  return <>
    {!(work ? columns.left : columns.main) && parkedPage}
    <ResizablePanelGroup key={`directory-layout-${widthKind}`} id={`wrenyard.directory-layout:${widthKind}`} elementRef={group} orientation="horizontal" style={{ overflow: 'clip' }}
      className="min-h-0 min-w-0 flex-1 rounded-lg border border-border"
      defaultLayout={split ? layout.defaultLayout ?? DEFAULT_SPLIT : undefined}
      onLayoutChanged={(sizes, meta) => {
        if (split) layout.onLayoutChanged(sizes, meta);
        const pixels = leftPanel.current?.getSize().inPixels;
        if (meta.isUserInteraction && pixels && pixels >= DIRECTORY_MIN && pixels <= DIRECTORY_MAX) {
          const width = Math.round(pixels);
          setDirectoryWidths(widths => widths[widthKind] === width ? widths : { ...widths, [widthKind]: width });
          try { localStorage.setItem(directoryWidthKey(widthKind), String(width)); } catch { /* Keep the current session width. */ }
        }
      }}>
      {columns.left && <ResizablePanel key={`directory-${widthKind}`} id="directory" panelRef={leftPanel} defaultSize={`${directoryWidth}px`} minSize={DIRECTORY_MIN} maxSize={DIRECTORY_MAX}
        groupResizeBehavior="preserve-pixel-size" data-shell-column={work ? 'queue' : 'channel-directory'}
        className="flex h-full min-w-0 flex-col bg-surface-shell" style={{ overflow: 'clip' }}>
        {directory}
      </ResizablePanel>}
      {columns.left && <ResizableHandle id="directory-divider" aria-label="调整左栏宽度" />}
      {(columns.main || (work && columns.detail)) && <ResizablePanel id="main" minSize={paneMin}
        data-shell-column={work ? (columns.detail ? 'detail' : 'work-canvas') : primaryPage(page) === 'channel' ? 'conversation' : page}
        className="flex h-full min-w-0 flex-col bg-surface-canvas" style={{ overflow: 'clip' }}>
        {work ? (columns.detail ? detail(fullDetail, narrow) : workEmpty) : main}
      </ResizablePanel>}
      {split && <ResizableHandle id="detail-divider" aria-label="调整详情宽度" />}
      {!work && columns.detail && <ResizablePanel id="detail" minSize={paneMin} data-shell-column="detail"
        className="h-full min-w-0 bg-surface-canvas" style={{ overflow: 'clip' }}>
        {detail(fullDetail, narrow)}
      </ResizablePanel>}
    </ResizablePanelGroup>
  </>;
}
