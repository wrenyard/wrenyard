import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw, X } from 'lucide-react';
import { Page, PageHeader, PageTitle } from '@/renderer/components/page';
import { Button } from '@/renderer/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/renderer/components/ui/empty';
import { useNavLocation } from '@/renderer/lib/navigation';
import type { SettingsModalTarget } from '@/renderer/lib/settings-modal';
import { shell } from '@/renderer/lib/desktop';
import { KNOWN_SHORTCUTS, knownShortcutKeys } from '@/shell-contract';
import { BotSettings } from './components/BotSettings.js';
import { ModelSettings } from './components/ModelSettings.js';
import { SettingRow, type SettingBinding } from './components/SettingRow.js';
import { SettingsSearch } from './components/SettingsSearch.js';
import { SettingsToc, type TocCategory } from './components/SettingsToc.js';
import { ShortcutsTable } from './components/ShortcutsTable.js';
import { StorageUsage } from './components/StorageUsage.js';
import {
  PAGE_TITLE,
  REFRESH_LABEL,
  SEARCH_EMPTY_DESCRIPTION,
  SEARCH_EMPTY_TITLE,
  SEARCH_RESULT_SUFFIX,
} from './model/describe.js';
import {
  SETTINGS_CATEGORIES,
  normalizeSettingsCategoryId,
  settingsCategoryDescription,
  settingsCategoryLabel,
  type SettingsCategoryId,
} from './model/categories.js';
import {
  SETTINGS_REGISTRY,
  settingSearchFields,
  settingsForCategory,
  type SettingDefinition,
} from './model/registry.js';
import { parseSearchQuery, settingMatches, shortcutMatches, isEmptyQuery, highlightText } from './model/search.js';
import { registerPageCommands } from '@/renderer/lib/commands';
import { errorMessage, readPreference } from './model/settings.js';
import { SETTINGS_QUERY_KEYS, usePreferenceMutation, usePreferencesQuery } from './queries.js';
import { transport } from '@/renderer/lib/node-transport';

/** Focus a search result after its category renders and the result list unmounts. */
type PendingTarget = { id: string; focus?: boolean };

function HighlightedText({ text, terms }: { text: string; terms: readonly string[] }): ReactNode {
  return highlightText(text, terms).map((segment, index) =>
    segment.match
      ? <mark key={index} className="rounded-sm bg-primary/15 px-0.5 text-foreground">{segment.text}</mark>
      : <span key={index}>{segment.text}</span>,
  );
}

/** A deep link resolved against the category list and the registry: the page to open, the bot to select and the setting to jump to. */
interface SettingsTarget {
  category?: SettingsCategoryId;
  botFocusId?: string | null;
  pendingTarget?: PendingTarget | null;
}

function resolveSettingsTarget(request?: SettingsModalTarget): SettingsTarget | null {
  if (!request) return null;
  const name = request.category ?? request.target;
  if (name !== undefined) {
    const category = normalizeSettingsCategoryId(name);
    if (category !== null) {
      return { category, botFocusId: category === 'bot' ? (request.bot ?? null) : null, pendingTarget: null };
    }
  }
  const definition = SETTINGS_REGISTRY.find((candidate) => candidate.id === request.target);
  if (definition === undefined) return null;
  return { category: definition.category, botFocusId: null, pendingTarget: { id: definition.id } };
}

function SettingsPageNavSync({ activeCategory, onRestore }: {
  activeCategory: SettingsCategoryId;
  onRestore: (state: Record<string, string>) => boolean;
}) {
  const navState = useMemo(() => ({ category: activeCategory }), [activeCategory]);
  useNavLocation(navState, onRestore);
  return null;
}

export interface SettingsPageProps {
  /** `page` is the compact full-page view; `dialog` is the two-column body of the desktop floating window. */
  presentation?: 'page' | 'dialog';
  /** Category, bot or setting to open on; a later change re-targets the open dialog. */
  target?: SettingsModalTarget;
  /** Distinguishes two requests that carry the same target. */
  requestToken?: number;
  /** Closes the desktop floating window. */
  onClose?: () => void;
}

export function SettingsPage({
  presentation = 'page',
  target,
  requestToken = 0,
  onClose,
}: SettingsPageProps) {
  const dialog = presentation === 'dialog';
  const queryClient = useQueryClient();
  const platform = shell.platform;

  const [initialTarget] = useState(() => resolveSettingsTarget(target));
  const [searchInput, setSearchInput] = useState('');
  const [activeCategory, setActiveCategory] = useState<SettingsCategoryId>(initialTarget?.category ?? 'general');
  const [pendingTarget, setPendingTarget] = useState<PendingTarget | null>(initialTarget?.pendingTarget ?? null);
  const [botFocusId, setBotFocusId] = useState<string | null>(initialTarget?.botFocusId ?? null);
  const [flashId, setFlashId] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const appliedToken = useRef(requestToken);

  const restoreLocation = useCallback((state: Record<string, string>) => {
    const category = state.category;
    if (category !== undefined) {
      const normalized = normalizeSettingsCategoryId(category);
      if (normalized !== null) {
        setSearchInput('');
        setActiveCategory(normalized);
        if (normalized === 'bot') {
          setBotFocusId(state.bot ?? null);
        }
        return true;
      }
    }
    return false;
  }, []);

  useEffect(() => {
    if (!dialog || requestToken === appliedToken.current) return;
    appliedToken.current = requestToken;
    const resolved = resolveSettingsTarget(target);
    if (!resolved) return;
    setSearchInput('');
    if (resolved.category !== undefined) setActiveCategory(resolved.category);
    if (resolved.botFocusId !== undefined) setBotFocusId(resolved.botFocusId);
    setPendingTarget(resolved.pendingTarget ?? null);
  }, [dialog, requestToken, target]);

  const query = useMemo(() => parseSearchQuery(searchInput), [searchInput]);
  const searchActive = !isEmptyQuery(query);

  // What the scroll container currently shows: the search results, or the one
  // selected category page. A change of this value resets the scroll to the top
  // unless a pending target scrolls somewhere specific instead.
  const visiblePage = searchActive ? '__search__' : activeCategory;
  const visiblePageRef = useRef(visiblePage);

  const preferences = usePreferencesQuery();

  const savePreference = usePreferenceMutation();

  const preferenceBindings = useMemo(() => {
    const map = new Map<string, SettingBinding>();
    const data = preferences.data;
    if (data === undefined) return map;
    for (const definition of SETTINGS_REGISTRY) {
      if (definition.source.kind !== 'preference') continue;
      const id = definition.source.preference;
      const value = readPreference(data, id);
      // A numeric preference surfaced through an enum Select (zoom) arrives as a
      // string from the option value; coerce it back before validation.
      const coerce = (next: unknown): unknown =>
        typeof definition.default === 'number' && typeof next === 'string' ? Number(next) : next;
      map.set(definition.id, {
        value,
        modified: definition.default !== undefined && value !== definition.default,
        readonly: definition.readonly === true,
        pending: savePreference.isPending && savePreference.variables?.id === id,
        ...(savePreference.isError && savePreference.variables?.id === id
          ? { error: errorMessage(savePreference.error) }
          : {}),
        onChange: (next) => savePreference.mutate({ id, value: coerce(next) }),
        ...(definition.default !== undefined
          ? { onReset: () => savePreference.mutate({ id, value: definition.default }) }
          : {}),
      });
    }
    return map;
  }, [preferences.data, savePreference.isPending, savePreference.isError, savePreference.variables, savePreference.error, savePreference]);

  const matchingShortcuts = useMemo(() => {
    return KNOWN_SHORTCUTS.filter((shortcut) => {
      const keys = knownShortcutKeys(shortcut, platform);
      if (keys === null) return false;
      return shortcutMatches({ title: shortcut.title, category: shortcut.category, scope: shortcut.scope, keys }, query);
    });
  }, [platform, query]);
  const shortcutCount = matchingShortcuts.length;

  // Every registry setting that matches the active search, grouped by category.
  // An empty query matches everything, so this also backs the full category
  // counts shown in the directory.
  const categoryMatches = useMemo(() => {
    const map = new Map<SettingsCategoryId, SettingDefinition[]>();
    for (const category of SETTINGS_CATEGORIES) {
      const definitions = settingsForCategory(category.id)
        .filter((definition) => {
          const binding = preferenceBindings.get(definition.id);
          return settingMatches(
            {
              ...settingSearchFields(definition),
              categoryLabel: category.label,
              modified: binding?.modified === true,
            },
            query,
          );
        });
      map.set(category.id, definitions);
    }
    return map;
  }, [query, preferenceBindings]);

  const totalResults = useMemo(() => {
    let count = shortcutCount;
    for (const definitions of categoryMatches.values()) count += definitions.length;
    return count;
  }, [categoryMatches, shortcutCount]);
  const showEmpty = searchActive && totalResults === 0;

  const scrollTo = useCallback((selector: string, block: ScrollLogicalPosition) => {
    scrollRef.current?.querySelector<HTMLElement>(selector)?.scrollIntoView({ block });
  }, []);

  const focusSetting = useCallback((id: string) => {
    scrollRef.current?.querySelector<HTMLElement>(`#setting-${CSS.escape(id)}`)?.focus({ preventScroll: true });
  }, []);

  // Apply a queued deep-link / search jump once the owning page has rendered.
  // A pending target always wins over the page-change scroll reset, so it works
  // the same when the category changes (nav restore, `settings.open`, a search
  // result) and when it only scrolls within the current page. Otherwise, any
  // change of the visible page (category switch, entering or leaving search)
  // resets the scroll container to the top.
  useEffect(() => {
    const pageChanged = visiblePageRef.current !== visiblePage;
    visiblePageRef.current = visiblePage;
    if (pendingTarget === null) {
      if (pageChanged) scrollRef.current?.scrollTo({ top: 0 });
      return;
    }
    const request = pendingTarget;
    setPendingTarget(null);
    setFlashId(request.id);
    requestAnimationFrame(() => {
      scrollTo(`#setting-${CSS.escape(request.id)}`, 'center');
      if (request.focus === true) focusSetting(request.id);
    });
  }, [pendingTarget, visiblePage, scrollTo, focusSetting]);

  // Clear the deep-link flash after one pulse.
  useEffect(() => {
    if (flashId === null) return;
    const timer = window.setTimeout(() => setFlashId(null), 1_200);
    return () => window.clearTimeout(timer);
  }, [flashId]);

  // `settings.open` deep links land here after the command router navigates in full-page mode.
  useEffect(() => {
    if (dialog) return;
    return registerPageCommands('settings', [{
      id: 'settings.open',
      title: PAGE_TITLE,
      run: (args: unknown) => {
        const nextTarget = typeof args === 'string'
          ? args
          : args !== null && typeof args === 'object'
            ? (args as { target?: unknown; id?: unknown }).target ?? (args as { id?: unknown }).id
            : null;
        if (typeof nextTarget !== 'string') return;
        setSearchInput('');
        setPendingTarget(null);
        const category = normalizeSettingsCategoryId(nextTarget);
        if (category !== null) {
          setActiveCategory(category);
          return;
        }
        const definition = SETTINGS_REGISTRY.find((candidate) => candidate.id === nextTarget);
        if (definition !== undefined) {
          setActiveCategory(definition.category);
          setPendingTarget({ id: nextTarget });
        }
      },
    }]);
  }, [dialog]);

  const refresh = (): void => {
    for (const queryKey of SETTINGS_QUERY_KEYS) {
      void queryClient.invalidateQueries({ queryKey });
    }
    void transport.refresh();
  };

  // Sidebar category click: switch pages, leaving search and any stale target.
  const selectCategory = useCallback((id: SettingsCategoryId) => {
    setSearchInput('');
    setPendingTarget(null);
    setActiveCategory(id);
  }, []);

  // Search result activation: open the category page, then focus and flash the
  // setting. The focus lands after the result list unmounts, so it is not lost.
  const activateResult = useCallback((categoryId: SettingsCategoryId, settingId?: string) => {
    setSearchInput('');
    setActiveCategory(categoryId);
    setPendingTarget(settingId !== undefined ? { id: settingId, focus: true } : null);
  }, []);

  // The directory lists every registry category; counts reflect the search.
  const tocCategories = useMemo<TocCategory[]>(() => {
    return SETTINGS_CATEGORIES.map((category) => {
      const definitions = categoryMatches.get(category.id) ?? [];
      return {
        id: category.id,
        label: category.label,
        count: category.id === 'shortcuts' ? shortcutCount : definitions.length,
      };
    });
  }, [categoryMatches, shortcutCount]);

  function renderRow(definition: SettingDefinition): ReactNode {
    return (
      <SettingRow
        key={definition.id}
        definition={definition}
        binding={preferenceBindings.get(definition.id)}
        highlightTerms={query.terms}
        flashed={flashId === definition.id}
      />
    );
  }

  function renderCategoryBody(categoryId: SettingsCategoryId): ReactNode {
    if (categoryId === 'shortcuts') {
      return <ShortcutsTable platform={platform} query={query} />;
    }
    if (categoryId === 'bot') {
      return <BotSettings focusBotId={botFocusId} />;
    }
    if (categoryId === 'models') {
      return <ModelSettings active={!searchActive && activeCategory === 'models'} />;
    }
    if (categoryId === 'storage') {
      // Read-only usage page: it only queries (and the daemon only scans) while
      // this category is the visible page, so opening Settings scans nothing.
      return <StorageUsage active={!searchActive && activeCategory === 'storage'} />;
    }
    return (
      <div className="overflow-hidden rounded-lg border border-border/55 bg-surface-container-low/90">
        <div className="@container/field-group flex w-full flex-col divide-y divide-border-soft">
          {settingsForCategory(categoryId).map(renderRow)}
        </div>
      </div>
    );
  }

  const searchResults = searchActive && (
    showEmpty ? (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>{SEARCH_EMPTY_TITLE}</EmptyTitle>
          <EmptyDescription>{SEARCH_EMPTY_DESCRIPTION}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    ) : (
      <>
        {SETTINGS_CATEGORIES.map((category) => {
          const definitions = categoryMatches.get(category.id) ?? [];
          if (definitions.length === 0) return null;
          return (
            <section key={category.id} className="flex flex-col gap-1">
              <h3 className="px-3 text-xs font-medium tracking-wide text-muted-foreground">
                {category.label}
              </h3>
              {definitions.map((definition) => (
                <button
                  key={definition.id}
                  type="button"
                  onClick={() => activateResult(category.id, definition.id)}
                  className="flex flex-col items-start gap-0.5 rounded-lg px-3 py-2 text-left transition-colors hover:bg-surface-container focus-visible:bg-surface-container"
                >
                  <span className="text-sm font-medium">
                    <HighlightedText text={definition.title} terms={query.terms} />
                  </span>
                  {definition.description !== undefined && (
                    <span className="text-xs text-muted-foreground">
                      <HighlightedText text={definition.description} terms={query.terms} />
                    </span>
                  )}
                </button>
              ))}
            </section>
          );
        })}
        {shortcutCount > 0 && (
          <section className="flex flex-col gap-1">
            <h3 className="px-3 text-xs font-medium tracking-wide text-muted-foreground">
              {settingsCategoryLabel('shortcuts')}
            </h3>
            {matchingShortcuts.map((shortcut) => (
              <button
                key={`${shortcut.category}-${shortcut.title}`}
                type="button"
                onClick={() => activateResult('shortcuts')}
                className="flex flex-col items-start gap-0.5 rounded-lg px-3 py-2 text-left transition-colors hover:bg-surface-container focus-visible:bg-surface-container"
              >
                <span className="text-sm font-medium">
                  <HighlightedText text={shortcut.title} terms={query.terms} />
                </span>
                <span className="text-xs text-muted-foreground">{shortcut.scope}</span>
              </button>
            ))}
          </section>
        )}
      </>
    )
  );

  if (dialog) {
    return (
      <div data-page="settings" className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <aside className="flex w-[260px] shrink-0 flex-col border-r border-border bg-surface-shell">
          <div className="shrink-0 p-3 pb-2">
            <SettingsSearch value={searchInput} resultCount={totalResults} onChange={setSearchInput} compact />
          </div>
          <div className="px-4 pt-1 pb-1 text-xs font-medium text-muted-foreground">{PAGE_TITLE}</div>
          <nav aria-label="设置分类" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            <SettingsToc
              categories={tocCategories}
              activeCategory={searchActive ? null : activeCategory}
              onSelectCategory={selectCategory}
            />
          </nav>
        </aside>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-canvas">
          <header className="flex shrink-0 items-start justify-between gap-4 border-b border-border-soft px-6 pt-5 pb-4">
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold leading-tight">
                {searchActive ? '搜索结果' : settingsCategoryLabel(activeCategory)}
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {searchActive
                  ? (showEmpty ? SEARCH_EMPTY_TITLE : `找到 ${totalResults}${SEARCH_RESULT_SUFFIX}匹配`)
                  : settingsCategoryDescription(activeCategory)}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button variant="outline" size="sm" onClick={refresh}>
                <RefreshCw />
                {REFRESH_LABEL}
              </Button>
              {onClose && (
                <Button variant="ghost" size="icon-sm" aria-label="关闭设置" title="关闭" onClick={onClose}>
                  <X />
                </Button>
              )}
            </div>
          </header>
          <div ref={scrollRef} className="@container/main min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-6 py-5">
              {searchResults}
              {SETTINGS_CATEGORIES.map((category) => {
                const visible = !searchActive && category.id === activeCategory;
                return (
                  <section
                    key={category.id}
                    className={visible ? 'flex flex-col gap-6' : 'hidden'}
                  >
                    {renderCategoryBody(category.id)}
                  </section>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <Page data-page="settings">
      <SettingsPageNavSync activeCategory={activeCategory} onRestore={restoreLocation} />
      <PageHeader>
        <PageTitle>{settingsCategoryLabel(activeCategory)}</PageTitle>
      </PageHeader>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 px-4 py-3">
          <SettingsSearch value={searchInput} resultCount={totalResults} onChange={setSearchInput} />
        </div>
        <div ref={scrollRef} className="@container/main min-h-0 flex-1 overflow-auto">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 p-6">
            {searchResults}
            {SETTINGS_CATEGORIES.map((category) => {
              const visible = !searchActive && category.id === activeCategory;
              return (
                <section
                  key={category.id}
                  className={visible ? 'flex flex-col gap-6' : 'hidden'}
                >
                  <header className="flex flex-col gap-1">
                    <h1 className="flex items-center gap-3 text-xl font-semibold">
                      {settingsCategoryLabel(category.id)}
                    </h1>
                    <p className="text-sm text-muted-foreground">
                      {settingsCategoryDescription(category.id)}
                    </p>
                  </header>
                  {renderCategoryBody(category.id)}
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </Page>
  );
}
