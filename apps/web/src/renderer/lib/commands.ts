import type { ShellPage } from '@/shell-contract';
import { DEFAULT_SHELL_PAGE, isShellPage } from '@/shell-contract';
import { onViewChanged, shell } from '@/renderer/lib/desktop';
import { interceptSettingsNavigation, TOGGLE_ACTIVITY, TOGGLE_LEFT_COLUMN } from '@/renderer/lib/navigation';
import { emit } from './window-events';
import { toggleTicketQuickJump } from '@/renderer/lib/ticket-quick-jump';

export const CREATE_TICKET = 'shell-create-ticket';
export const TOGGLE_COLOR_MODE = 'shell-toggle-color-mode';

export interface CommandDefinition {
  id: string;
  title: string;
  run: (args?: unknown) => void;
}

const globalCommands = new Map<string, CommandDefinition>();
const pageCommands = new Map<ShellPage, Map<string, CommandDefinition>>();

/** Unresolved commands, bounded so a flood cannot grow without limit. */
const PENDING_LIMIT = 32;
let pending: Array<{ id: string; args?: unknown }> = [];
let currentPage: ShellPage = DEFAULT_SHELL_PAGE;

function pageFromArgs(args: unknown): ShellPage | null {
  if (isShellPage(args)) return args;
  if (args !== null && typeof args === 'object' && 'page' in args) {
    const page = (args as { page?: unknown }).page;
    if (isShellPage(page)) return page;
  }
  return null;
}

function runNavPage(args: unknown): void {
  const page = pageFromArgs(args);
  if (!page) return;
  if (page === 'settings' && interceptSettingsNavigation()) return;
  void shell.navigate(page);
}

function settingsArgsToState(args: unknown): Record<string, string> | undefined {
  const target = typeof args === 'string'
    ? args
    : args !== null && typeof args === 'object'
      ? (args as { target?: unknown; id?: unknown }).target ?? (args as { id?: unknown }).id
      : undefined;
  return typeof target === 'string' ? { target } : undefined;
}

/** Commands that navigate to their owning page before running. */
const ROUTED_PAGES: Readonly<Record<string, ShellPage>> = {
  'settings.open': 'settings',
};

function enqueue(id: string, args?: unknown): void {
  if (pending.length >= PENDING_LIMIT) pending.shift();
  pending.push(args === undefined ? { id } : { id, args });
}

/** Global routes; registered once at module load. */
export const GLOBAL_COMMANDS: readonly CommandDefinition[] = [
  { id: 'nav.page', title: '切换页面', run: runNavPage },
  { id: 'ticket.quickJump', title: '搜索与跳转', run: toggleTicketQuickJump },
  { id: 'ticket.create', title: '新建单据', run: () => emit(CREATE_TICKET) },
  { id: 'view.toggleColorMode', title: '切换浅色或深色', run: () => emit(TOGGLE_COLOR_MODE) },
  { id: 'view.toggleSidebar', title: '收起或展开左栏', run: () => emit(TOGGLE_LEFT_COLUMN) },
  {
    id: 'quota.showPanel',
    title: '查看额度',
    run: () => {
      if (interceptSettingsNavigation()) return;
      void shell.navigate('settings');
    },
  },
  { id: 'feed.toggle', title: '动态', run: () => emit(TOGGLE_ACTIVITY) },
];

for (const command of GLOBAL_COMMANDS) globalCommands.set(command.id, command);

/**
 * Register the commands owned by one page. Call inside a page effect; the
 * returned cleanup runs when the page's `<Activity>` hides, so the commands
 * exist only while the page is visible.
 */
export function registerPageCommands(
  page: ShellPage,
  definitions: readonly CommandDefinition[],
): () => void {
  let registry = pageCommands.get(page);
  if (!registry) {
    registry = new Map();
    pageCommands.set(page, registry);
  }
  for (const definition of definitions) registry.set(definition.id, definition);
  if (page === currentPage) deliverPending(definitions);
  return () => {
    const current = pageCommands.get(page);
    if (!current) return;
    for (const definition of definitions) {
      if (current.get(definition.id) === definition) current.delete(definition.id);
    }
    if (current.size === 0) pageCommands.delete(page);
  };
}

/**
 * Execute a command by id. Returns true when a command ran immediately; false
 * when the id is unknown or its page is not visible (the request is then held
 * as a bounded pending command).
 */
export function executeCommand(id: string, args?: unknown): boolean {
  if (id === 'settings.open' && interceptSettingsNavigation(settingsArgsToState(args))) {
    return true;
  }
  const route = ROUTED_PAGES[id];
  if (route) {
    const command = pageCommands.get(route)?.get(id);
    if (route === currentPage && command) {
      command.run(args);
      return true;
    }
    enqueue(id, args);
    void shell.navigate(route);
    return false;
  }
  const global = globalCommands.get(id);
  if (global) {
    global.run(args);
    return true;
  }
  const visible = pageCommands.get(currentPage)?.get(id);
  if (visible) {
    visible.run(args);
    return true;
  }
  enqueue(id, args);
  return false;
}

function deliverPending(definitions: readonly CommandDefinition[]): void {
  if (pending.length === 0) return;
  const remaining: Array<{ id: string; args?: unknown }> = [];
  for (const request of pending) {
    const definition = definitions.find((candidate) => candidate.id === request.id);
    if (definition) definition.run(request.args);
    else remaining.push(request);
  }
  pending = remaining;
}

// Track the visible page for command resolution.
onViewChanged((page) => {
  currentPage = page;
});

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', event => {
    const modifier = shell.platform === 'darwin' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (!modifier || event.shiftKey) return;
    const key = event.key.toLowerCase();
    if (event.altKey || event.isComposing || event.keyCode === 229 || (event.code !== 'KeyK' && key !== 'k')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) executeCommand('ticket.quickJump');
  }, { capture: true });
}
