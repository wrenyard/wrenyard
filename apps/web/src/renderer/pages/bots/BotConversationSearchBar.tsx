import { ChevronDown, ChevronUp, List, Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from 'cn';
import { useShellLayout } from '@/renderer/lib/layout';
import type { AgentSearchMessageMatch } from '@/shell-contract';
import { useSearchAgentMessagesQuery } from '../agents/queries';

const SEARCH_DEBOUNCE_MS = 200;
const matchClock = new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function formatMatchTime(at: string): string {
  const time = Date.parse(at);
  return Number.isFinite(time) ? matchClock.format(time) : '';
}

function HighlightedSnippet({ snippet, query }: { snippet: string; query: string }) {
  const needle = query.trim();
  if (!needle) return <>{snippet}</>;
  const lowerSnippet = snippet.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const index = lowerSnippet.indexOf(lowerNeedle);
  if (index < 0) return <>{snippet}</>;
  return (
    <>
      {snippet.slice(0, index)}
      <mark className="rounded-xs bg-primary/20 px-0.5 text-foreground">{snippet.slice(index, index + needle.length)}</mark>
      {snippet.slice(index + needle.length)}
    </>
  );
}

export interface BotConversationSearchBarProps {
  botId: string;
  botName: string;
  open: boolean;
  /** Incrementing token to re-focus and select the input when re-triggered via Cmd/Ctrl+F. */
  focusToken?: number;
  onClose: () => void;
  onSelectMatch: (match: AgentSearchMessageMatch) => void;
}

/**
 * Embedded chat history search bar for a bot's private conversation. Debounces
 * input by 200ms before calling `agent.searchMessages`, displays `m / n` or
 * `无匹配`, cycles matches with Up/Down or Enter/Shift+Enter, shows a compact
 * snippet preview, and closes via Esc or × without moving the reading position.
 */
export function BotConversationSearchBar({
  botId,
  botName,
  open,
  focusToken = 0,
  onClose,
  onSelectMatch,
}: BotConversationSearchBarProps) {
  const compact = useShellLayout() === 'compact';
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [showList, setShowList] = useState(false);
  const onSelectMatchRef = useRef(onSelectMatch);
  onSelectMatchRef.current = onSelectMatch;

  // Reset search input when switching bots.
  useEffect(() => {
    setQuery('');
    setDebouncedQuery('');
    setActiveIndex(0);
    setShowList(false);
  }, [botId]);

  // Focus and select input whenever opened or re-triggered.
  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, focusToken]);

  // 200ms debounce before hitting agent.searchMessages.
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === '') {
      setDebouncedQuery('');
      setActiveIndex(0);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
      setActiveIndex(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const searchQuery = useSearchAgentMessagesQuery(open ? botId : null, open ? debouncedQuery : '');
  const matches = useMemo(() => searchQuery.data?.matches ?? [], [searchQuery.data]);
  const total = searchQuery.data?.total ?? 0;
  const trimmedInput = query.trim();
  const debouncing = trimmedInput !== '' && trimmedInput !== debouncedQuery;
  const loading = debouncing || (debouncedQuery !== '' && searchQuery.isPending);

  // Jump automatically to the first match whenever fresh results arrive for a new query.
  const lastAutoSelectedRef = useRef('');
  useEffect(() => {
    if (!open || !debouncedQuery || matches.length === 0) {
      if (!debouncedQuery) lastAutoSelectedRef.current = '';
      return;
    }
    const signature = `${botId}\u0000${debouncedQuery}\u0000${matches[0]!.messageId}`;
    if (lastAutoSelectedRef.current === signature) return;
    lastAutoSelectedRef.current = signature;
    setActiveIndex(0);
    onSelectMatchRef.current(matches[0]!);
  }, [open, botId, debouncedQuery, matches]);

  if (!open) return null;

  const safeIndex = matches.length > 0 ? Math.min(activeIndex, matches.length - 1) : 0;
  const activeMatch = matches[safeIndex];

  const selectAt = (nextIndex: number) => {
    if (matches.length === 0) return;
    const normalized = ((nextIndex % matches.length) + matches.length) % matches.length;
    setActiveIndex(normalized);
    onSelectMatchRef.current(matches[normalized]!);
  };

  const countLabel = trimmedInput === ''
    ? ''
    : loading
      ? '搜索中…'
      : searchQuery.isError
        ? '搜索失败'
        : matches.length === 0
          ? '无匹配'
          : `${safeIndex + 1} / ${matches.length}`;

  const iconButtonClass = cn(
    'inline-flex shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-container hover:text-foreground disabled:opacity-40',
    compact ? 'size-10' : 'size-7',
  );

  return (
    <div
      data-bot-search-bar=""
      role="search"
      aria-label="搜索聊天记录"
      className="shrink-0 border-b border-border/70 bg-surface-container-low/75 px-3 py-2 transition-all"
    >
      <div className="flex items-center gap-1.5">
        <div className="relative flex min-w-0 flex-1 items-center rounded-md border border-border/80 bg-surface-canvas px-2.5 focus-within:border-primary/50">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            aria-label="搜索聊天记录"
            placeholder="搜索聊天记录…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
                return;
              }
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                if (matches.length > 0) {
                  event.preventDefault();
                  selectAt(safeIndex + (event.shiftKey ? -1 : 1));
                }
              }
            }}
            className={cn(
              'min-w-0 flex-1 bg-transparent px-2 outline-none placeholder:text-muted-foreground/75 [&::-webkit-search-cancel-button]:hidden',
              compact ? 'h-9 text-base' : 'h-7 text-sm',
            )}
          />
          {countLabel && (
            <span
              data-search-count=""
              aria-live="polite"
              title={total > matches.length ? `共 ${total} 条匹配` : undefined}
              className={cn(
                'shrink-0 text-xs tabular-nums',
                searchQuery.isError ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {countLabel}
            </span>
          )}
        </div>

        <button
          type="button"
          aria-label="上一条匹配"
          title="上一条匹配 (Shift+Enter)"
          disabled={matches.length <= 1}
          className={iconButtonClass}
          onClick={() => selectAt(safeIndex - 1)}
        >
          <ChevronUp className="size-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="下一条匹配"
          title="下一条匹配 (Enter)"
          disabled={matches.length <= 1}
          className={iconButtonClass}
          onClick={() => selectAt(safeIndex + 1)}
        >
          <ChevronDown className="size-4" aria-hidden="true" />
        </button>
        {matches.length > 1 && (
          <button
            type="button"
            aria-label={showList ? '收起匹配列表' : '展开匹配列表'}
            title={showList ? '收起匹配列表' : '展开匹配列表'}
            aria-expanded={showList}
            className={cn(iconButtonClass, showList && 'bg-surface-container text-foreground')}
            onClick={() => setShowList((previous) => !previous)}
          >
            <List className="size-3.5" aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          aria-label="关闭搜索"
          title="关闭搜索 (Esc)"
          className={iconButtonClass}
          onClick={onClose}
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>

      {activeMatch && !showList && (
        <button
          type="button"
          data-search-preview=""
          onClick={() => onSelectMatchRef.current(activeMatch)}
          className="mt-1.5 flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-surface-container/70"
        >
          <span className="shrink-0 font-medium text-foreground/80">
            {activeMatch.author === 'user' ? '你' : botName}
          </span>
          <span className="min-w-0 flex-1 truncate">
            <HighlightedSnippet snippet={activeMatch.snippet} query={debouncedQuery} />
          </span>
          <span className="shrink-0 tabular-nums text-[11px]">{formatMatchTime(activeMatch.at)}</span>
        </button>
      )}

      {matches.length > 0 && showList && (
        <ul
          data-search-results=""
          aria-label="匹配结果预览"
          className="mt-1.5 max-h-44 space-y-0.5 overflow-y-auto rounded-md border border-border/60 bg-surface-canvas p-1"
        >
          {matches.map((match, index) => (
            <li key={match.messageId}>
              <button
                type="button"
                aria-current={index === safeIndex ? 'true' : undefined}
                onClick={() => selectAt(index)}
                className={cn(
                  'flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-surface-container/70',
                  index === safeIndex && 'bg-secondary-container text-on-secondary-container',
                )}
              >
                <span className="shrink-0 font-medium">
                  {match.author === 'user' ? '你' : botName}
                </span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  <HighlightedSnippet snippet={match.snippet} query={debouncedQuery} />
                </span>
                <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                  {formatMatchTime(match.at)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
