import { useQuery } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';
import { cn } from 'cn';
import { DIALOG_CONFIRM_CLASS } from '@/renderer/components/dialog-size';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/renderer/components/ui/alert-dialog';
import { Button } from '@/renderer/components/ui/button';
import { useShellLayout } from '@/renderer/lib/layout';
import { preferencesQuery } from '@/renderer/lib/queries';
import type { AgentBot } from '@/shell-contract';
import { useWakeMutation } from '../agents/queries';
import { composerEnterAction } from '../channels/ChannelComposer';
import { ComposerPicker, ComposerShell } from '../channels/ComposerShell';
import { BotAvatar } from '@/renderer/components/bot-avatar';

const MAX_DM_LENGTH = 20_000;

/* ------------------------------------------------------------------ */
/* External draft prefill store (used by routine edit jumps, etc.)     */
/* ------------------------------------------------------------------ */

export type BotDraftPrefillConflict = 'replace' | 'confirm';

export interface BotDraftPrefillOptions {
  /**
   * Controls behavior when the composer already holds non-empty unsent text:
   * - `'replace'` (default): overwrite directly
   * - `'confirm'`: open a lightweight confirmation dialog to append, overwrite, or cancel
   */
  conflict?: BotDraftPrefillConflict;
}

interface PendingBotDraftPrefill {
  text: string;
  token: number;
  conflict: BotDraftPrefillConflict;
}

const pendingPrefills = new Map<string, PendingBotDraftPrefill>();
const prefillListeners = new Set<(botId: string) => void>();
let prefillCounter = 0;

/**
 * Queue a draft prefill for a specific bot DM. If the bot's composer is
 * currently mounted, it applies immediately and focuses the cursor at the end;
 * otherwise it is consumed as soon as the bot's conversation mounts.
 */
export function prefillBotDraft(botId: string, text: string, options?: BotDraftPrefillOptions): void {
  pendingPrefills.set(botId, {
    text,
    token: ++prefillCounter,
    conflict: options?.conflict ?? 'replace',
  });
  for (const listener of prefillListeners) listener(botId);
}

function consumeBotDraftPrefill(botId: string): PendingBotDraftPrefill | undefined {
  const entry = pendingPrefills.get(botId);
  if (entry !== undefined) pendingPrefills.delete(botId);
  return entry;
}

function subscribeBotDraftPrefill(listener: (botId: string) => void): () => void {
  prefillListeners.add(listener);
  return () => { prefillListeners.delete(listener); };
}

/* ------------------------------------------------------------------ */
/* Private DM cross-bot @ mention helpers                              */
/* ------------------------------------------------------------------ */

export interface DmMentionRange {
  start: number;
  end: number;
  query: string;
}

/**
 * Returns the active `@query` token at `caret` when `@` sits at the start of
 * the draft or immediately after whitespace, and contains no whitespace before
 * the caret.
 */
export function dmMentionAt(text: string, caret: number): DmMentionRange | null {
  if (caret < 0 || caret > text.length) return null;
  const at = text.lastIndexOf('@', caret - 1);
  if (at < 0) return null;
  const before = at === 0 ? '' : text[at - 1]!;
  if (before !== '' && !/\s/u.test(before)) return null;
  const query = text.slice(at + 1, caret);
  if (/\s/u.test(query)) return null;
  return { start: at, end: caret, query };
}

/**
 * Other enabled bots filtered strictly by display name (never raw ID),
 * ordered with prefix matches first, then primary, then display name.
 */
export function filterMentionableBots(
  bots: readonly AgentBot[],
  currentBotId: string,
  query: string,
): AgentBot[] {
  const needle = query.trim().toLowerCase();
  const candidates = bots.filter((bot) => {
    if (bot.id === currentBotId || !bot.enabled) return false;
    if (needle === '') return true;
    return bot.name.trim().toLowerCase().includes(needle);
  });
  return candidates.sort((left, right) => {
    if (needle !== '') {
      const leftPrefix = left.name.trim().toLowerCase().startsWith(needle);
      const rightPrefix = right.name.trim().toLowerCase().startsWith(needle);
      if (leftPrefix !== rightPrefix) return leftPrefix ? -1 : 1;
    }
    if (left.primary !== right.primary) return left.primary ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
}

/** Replace the active `@query` span with `@<displayName> ` and return the new draft and caret. */
export function insertDisplayMention(
  text: string,
  mention: Pick<DmMentionRange, 'start' | 'end'>,
  displayName: string,
): { text: string; caret: number } {
  const token = `@${displayName} `;
  const prefix = `${text.slice(0, mention.start)}${token}`;
  return { text: prefix + text.slice(mention.end), caret: prefix.length };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolve mentioned target bot IDs from the final DM text using the frontend
 * display-name-to-ID map (and enabled non-self bot display names), deduplicated
 * in order of appearance.
 */
export function extractMentionIds(
  text: string,
  bots: readonly AgentBot[],
  currentBotId: string,
  selectedNameToId: ReadonlyMap<string, string>,
): string[] {
  const enabledById = new Map<string, AgentBot>();
  for (const bot of bots) {
    if (bot.enabled && bot.id !== currentBotId) enabledById.set(bot.id, bot);
  }
  if (enabledById.size === 0) return [];

  // Prefer explicit popover selections when multiple bots share a display name.
  const nameToId = new Map<string, string>();
  for (const [name, id] of selectedNameToId) {
    if (name.trim() !== '' && enabledById.has(id)) nameToId.set(name.trim(), id);
  }
  for (const bot of enabledById.values()) {
    const trimmed = bot.name.trim();
    if (trimmed !== '' && !nameToId.has(trimmed)) nameToId.set(trimmed, bot.id);
  }

  // Match longer display names first so a shorter prefix cannot shadow a longer name.
  const candidates = [...nameToId.entries()].sort((a, b) => b[0].length - a[0].length);
  const hits: Array<{ index: number; id: string }> = [];
  for (const [name, id] of candidates) {
    const pattern = new RegExp(
      `(?:^|\\s)@${escapeRegExp(name)}(?=$|[\\s,，.。!！?？:：;；、)）\\]】])`,
      'gu',
    );
    const match = pattern.exec(text);
    if (match !== null) hits.push({ index: match.index, id });
  }
  hits.sort((a, b) => a.index - b.index);

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    ids.push(hit.id);
  }
  return ids;
}

/* ------------------------------------------------------------------ */
/* BotComposer component                                               */
/* ------------------------------------------------------------------ */

export interface BotComposerHandle {
  focus: () => void;
  prefill: (text: string, options?: BotDraftPrefillOptions) => void;
}

export interface BotComposerProps {
  botId: string;
  enabled: boolean;
  /** Full bot roster used to populate the private `@其他 BOT` mention picker. */
  bots?: readonly AgentBot[];
  draft: string;
  onDraftChange: (value: string) => void;
  onSent?: () => void;
  /** Optional external prefill payload (e.g. from routine edit route state). */
  prefill?: { text: string; key?: string | number; conflict?: BotDraftPrefillConflict };
  composerRef?: Ref<BotComposerHandle>;
}

/**
 * Unified DM composer built on `ComposerShell`: supports private `@其他 BOT`
 * cross-bot mention selection (avatar + display name only, never raw IDs),
 * `.txt`/`.md` text file import, and external draft prefill with auto-focus to
 * the end of the draft.
 */
export function BotComposer({
  botId,
  enabled,
  bots = [],
  draft,
  onDraftChange,
  onSent,
  prefill,
  composerRef,
}: BotComposerProps) {
  const layout = useShellLayout();
  const mobile = layout === 'compact';
  const wake = useWakeMutation();
  const preferences = useQuery(preferencesQuery);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listId = useId();

  const [caret, setCaret] = useState(draft.length);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState('');
  const [pendingConflictText, setPendingConflictText] = useState<string | null>(null);

  // Frontend display-name -> bot.id map populated when selecting candidates.
  const selectedMentionsRef = useRef(new Map<string, string>());
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;

  useEffect(() => {
    selectedMentionsRef.current.clear();
    setDismissed(false);
    setFileError('');
    setPendingConflictText(null);
  }, [botId]);

  const commitPrefillText = useCallback((text: string) => {
    setFileError('');
    setDismissed(true);
    setPendingConflictText(null);
    draftRef.current = text;
    onDraftChangeRef.current(text);
    setCaret(text.length);
    const focusEnd = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(text.length, text.length);
    };
    focusEnd();
    window.requestAnimationFrame(focusEnd);
  }, []);

  const applyPrefill = useCallback((text: string, options?: BotDraftPrefillOptions) => {
    const existing = draftRef.current;
    if (
      options?.conflict === 'confirm'
      && existing.trim() !== ''
      && existing.trim() !== text.trim()
    ) {
      setPendingConflictText(text);
      return;
    }
    commitPrefillText(text);
  }, [commitPrefillText]);

  useImperativeHandle(composerRef, () => ({
    focus: () => inputRef.current?.focus(),
    prefill: applyPrefill,
  }), [applyPrefill]);

  // Apply prop-based external prefill once per unique key/text signature.
  const lastPrefillSigRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (prefill === undefined) return;
    const signature = `${botId}\u0000${prefill.key ?? ''}\u0000${prefill.text}`;
    if (lastPrefillSigRef.current === signature) return;
    lastPrefillSigRef.current = signature;
    applyPrefill(prefill.text, { conflict: prefill.conflict ?? 'replace' });
  }, [botId, prefill, applyPrefill]);

  // Apply imperative module-level `prefillBotDraft(botId, text)` requests.
  useEffect(() => {
    const consume = () => {
      const pending = consumeBotDraftPrefill(botId);
      if (pending !== undefined) applyPrefill(pending.text, { conflict: pending.conflict });
    };
    consume();
    return subscribeBotDraftPrefill((targetId) => {
      if (targetId === botId) consume();
    });
  }, [botId, applyPrefill]);

  const mention = enabled && !dismissed ? dmMentionAt(draft, caret) : null;
  const matches = useMemo(
    () => (mention ? filterMentionableBots(bots, botId, mention.query) : []),
    [bots, botId, mention],
  );
  const selectedIndex = matches.length > 0 ? Math.min(active, matches.length - 1) : 0;

  const chooseCandidate = (candidate: AgentBot) => {
    if (!mention) return;
    const next = insertDisplayMention(draft, mention, candidate.name);
    selectedMentionsRef.current.set(candidate.name.trim(), candidate.id);
    setDismissed(true);
    setActive(0);
    onDraftChange(next.text);
    setCaret(next.caret);
    inputRef.current?.focus();
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  async function addText(file: File) {
    if (!/\.(txt|md|markdown)$/i.test(file.name)) {
      setFileError('请选择文本或 Markdown 文件。');
      return;
    }
    setReading(true);
    try {
      const text = [draft, file.name, await file.text()].filter(Boolean).join('\n');
      if (text.length > MAX_DM_LENGTH) {
        setFileError('私信和文件内容合计不能超过 20000 个字符。');
        return;
      }
      setFileError('');
      onDraftChange(text);
    } catch {
      setFileError('无法读取文件。');
    } finally {
      setReading(false);
    }
  }

  const send = (): void => {
    const text = draft.trim();
    if (text === '' || !enabled || wake.isPending) return;
    const mentions = extractMentionIds(text, bots, botId, selectedMentionsRef.current);
    wake.mutate(
      { id: botId, text, ...(mentions.length > 0 ? { mentions } : {}) },
      {
        onSuccess: () => {
          selectedMentionsRef.current.clear();
          onDraftChange('');
          setCaret(0);
          onSent?.();
        },
      },
    );
  };

  const sendKey = preferences.data?.session.sendKey ?? 'enter';

  return (
    <>
      <ComposerShell
        label="发送私信"
        placeholder={enabled ? '发送私信，输入 @ 可提及协作机器人…' : '机器人已停用，私聊历史仅可查看'}
        text={draft}
        onSubmit={send}
        sendKey={sendKey}
        disabled={!enabled}
        sending={wake.isPending || reading}
        field={{
          ref: inputRef,
          maxLength: MAX_DM_LENGTH,
          enterKeyHint: mobile ? 'enter' : undefined,
          readOnly: reading || wake.isPending,
          'aria-autocomplete': 'list',
          'aria-controls': matches.length > 0 ? listId : undefined,
          'aria-activedescendant': matches.length > 0 ? `${listId}-${selectedIndex}` : undefined,
          onChange: (event) => {
            setFileError('');
            onDraftChange(event.target.value);
            setCaret(event.target.selectionStart ?? event.target.value.length);
            setActive(0);
            setDismissed(false);
          },
          onSelect: (event) => {
            setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
          },
          onBlur: () => setDismissed(true),
          onKeyDown: (event) => {
            const isComposing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
            if (isComposing) return;
            if (matches.length > 0) {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                setActive((selectedIndex + matches.length + (event.key === 'ArrowDown' ? 1 : -1)) % matches.length);
                return;
              }
              const enter = composerEnterAction({ key: event.key, shiftKey: event.shiftKey, isComposing, layout });
              if (event.key === 'Tab' || enter === 'send') {
                event.preventDefault();
                chooseCandidate(matches[selectedIndex]!);
                return;
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setDismissed(true);
              }
            }
          },
        }}
        above={matches.length > 0 && (
          <div
            data-bot-mention-popover=""
            className="absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-lg border border-border/70 bg-popover shadow-(--shadow-popover)"
          >
            <p className="border-b border-border/50 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
              提及机器人{!mobile && ' · Tab / Enter 选择'}
            </p>
            <ul
              role="listbox"
              aria-label="可提及的机器人"
              id={listId}
              className={cn('overflow-auto p-1', mobile ? 'max-h-[40dvh] [&>li]:min-h-11' : 'max-h-52')}
            >
              {matches.map((candidate, index) => (
                <li
                  key={candidate.id}
                  role="option"
                  id={`${listId}-${index}`}
                  aria-selected={selectedIndex === index}
                  className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm aria-selected:bg-secondary-container aria-selected:text-on-secondary-container"
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => chooseCandidate(candidate)}
                >
                  <BotAvatar bot={candidate} size="sm" />
                  <span className="truncate font-medium">{candidate.name}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        picker={(
          <ComposerPicker
            label="添加文本文件内容"
            accept=".txt,.md,.markdown"
            multiple={false}
            disabled={!enabled || reading || wake.isPending}
            onChange={(files) => { if (files[0]) void addText(files[0]); }}
          />
        )}
        error={fileError || (wake.isError ? `发送失败：${String(wake.error)}（草稿已保留）` : '')}
      />

      <AlertDialog
        open={pendingConflictText !== null}
        onOpenChange={(open) => {
          if (!open) setPendingConflictText(null);
        }}
      >
        <AlertDialogContent data-draft-conflict-dialog="" className={DIALOG_CONFIRM_CLASS}>
          <AlertDialogHeader>
            <AlertDialogTitle>当前输入框已有未发送草稿</AlertDialogTitle>
            <AlertDialogDescription>
              继续填入例行任务指令可能会影响已有内容，请选择追加到草稿末尾或覆盖当前草稿。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setPendingConflictText(null)}>取消</AlertDialogCancel>
            <Button
              type="button"
              variant="secondary"
              data-draft-conflict-append=""
              onClick={() => {
                if (pendingConflictText === null) return;
                const existing = draftRef.current.trimEnd();
                commitPrefillText(existing ? `${existing}\n${pendingConflictText}` : pendingConflictText);
              }}
            >
              追加到末尾
            </Button>
            <AlertDialogAction
              data-draft-conflict-replace=""
              onClick={() => {
                if (pendingConflictText === null) return;
                commitPrefillText(pendingConflictText);
              }}
            >
              覆盖草稿
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
