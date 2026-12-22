import { canPlanTicket, type TicketType } from '@wrenyard/protocol/common';
import type { IntentNode, IntentTree, TicketQueueRow } from '@wrenyard/protocol/workspace';
import { isArchived } from './model';

export type CreateDefaults = { defaultType: TicketType; projects: readonly string[]; parent?: string; defaultProject?: string };
type Recent = { project: string | null; parent: string | null };
const recentsKey = 'wrenyard:create-recents';
const recentLimit = 8;

function scopeStorageKey(scope?: string) {
  const normalized = scope?.trim();
  if (!normalized) return undefined;
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${recentsKey}:${(hash >>> 0).toString(16)}`;
}

export function readCreateRecents(scope?: string): Recent[] {
  const key = scopeStorageKey(scope);
  if (!key) return [];
  try {
    const rows = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(rows) ? rows.filter(row => row && (typeof row.project === 'string' || row.project === null) &&
      (typeof row.parent === 'string' || row.parent === null)).slice(0, recentLimit) : [];
  } catch { return []; }
}

export function rememberCreation({ project, parent }: Recent, scope?: string) {
  const key = scopeStorageKey(scope);
  if (!key || (!project && !parent)) return;
  const rest = readCreateRecents(scope).filter(row => row.project !== project || row.parent !== parent);
  try { localStorage.setItem(key, JSON.stringify([{ project, parent }, ...rest].slice(0, recentLimit))); }
  catch { /* Storage can be disabled. */ }
}

export function canParent(type: TicketType, parent: TicketType) {
  return type !== 'epic' && parent !== 'subtask' && (type !== 'story' || parent === 'epic');
}

export function canSelectParent(type: TicketType, row: Pick<TicketQueueRow, 'type' | 'status'>) {
  return canParent(type, row.type) && (type !== 'story' || row.type === 'epic' && (row.status === 'backlog' || row.status === 'in_progress'));
}

export function ticketCreationContext(defaults: CreateDefaults, tickets: readonly TicketQueueRow[], registered: string[],
  recent: Recent[], opened: { type: TicketType; key: string; project: string | null; parent?: string | null } | undefined, workPage: boolean) {
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]));
  if (defaults.parent || defaults.defaultProject !== undefined) opened = undefined;
  const type = opened?.type === 'epic' ? 'story' : opened?.type === 'story' ? 'task' : defaults.defaultType;
  const key = defaults.parent ?? (opened && canPlanTicket(opened.type) ? opened.key : opened?.parent);
  const candidate = key && byKey.get(key);
  const parent = type === 'epic' || (candidate && !canSelectParent(type, candidate)) ? undefined : key;
  const project = defaults.defaultProject ?? opened?.project ?? (parent && byKey.get(parent)?.project);
  const active = tickets.filter(row => row.status === 'in_progress' || row.status === 'in_review' || row.status === 'blocked')
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const activeProjects = active.flatMap(row => row.project || []);
  const others = new Set([...defaults.projects, ...registered]);
  const recentProjects = recent.flatMap(row => row.project && others.has(row.project) ? row.project : []);
  const projects = [...new Set([...(project ? [project] : []), ...activeProjects, ...recentProjects, ...[...others].sort()])];
  const defaultProject = project ?? (workPage ? activeProjects[0] : undefined) ?? recentProjects[0] ??
    (registered.length === 1 ? registered[0] : '');
  return { byKey, active, recent, type, parent, defaultProject, projects };
}

export function storyParents(tree: IntentTree) {
  const parents = new Map<string, string>();
  function visit(node: IntentNode) {
    for (const child of node.children) {
      if (node.type === 'story') parents.set(child.key, node.key);
      visit(child);
    }
  }
  tree.roots.forEach(visit);
  for (const bug of tree.bugs) {
    if (bug.affects.length) parents.set(bug.key, bug.affects[0]);
  }
  return parents;
}

export function parentOptions(context: ReturnType<typeof ticketCreationContext>, type: TicketType, project: string, search: string,
  stories?: Map<string, string>) {
  const { byKey, active, recent, parent } = context;
  const options = new Set<TicketQueueRow>();
  function add(key: string | null | undefined) {
    const row = key && byKey.get(key);
    if (row && canSelectParent(type, row) && !isArchived(row)) options.add(row);
  }
  if (type === 'story') {
    const term = search.trim().toLowerCase();
    const matches = (row: TicketQueueRow) => !term || row.key.toLowerCase().includes(term) || row.title.toLowerCase().includes(term);
    const addStory = (key: string | null | undefined) => {
      const row = key && byKey.get(key);
      if (row && (!project || row.project === project) && matches(row) && canSelectParent(type, row)) options.add(row);
    };
    addStory(parent);
    for (const row of recent) addStory(row.parent);
    for (const row of [...byKey.values()]
      .filter(row => (!project || row.project === project) && row.type === 'epic' && (row.status === 'backlog' || row.status === 'in_progress'))
      .sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true, sensitivity: 'base' }))) addStory(row.key);
    return [...options];
  }
  add(parent);
  for (const row of active) {
    const key = stories?.get(row.key);
    if ((!project || row.project === project) && key && byKey.get(key)?.type === 'story') add(key);
  }
  for (const row of recent) add(row.parent);
  for (const row of byKey.values()) {
    if ((!project || row.project === project) && canPlanTicket(row.type)) add(row.key);
  }
  const term = search.trim().toLowerCase();
  if (term || type === 'subtask') {
    for (const row of byKey.values()) {
      if (term ? row.key.toLowerCase().includes(term) || row.title.toLowerCase().includes(term) : !project || row.project === project) add(row.key);
    }
  }
  return [...options];
}
