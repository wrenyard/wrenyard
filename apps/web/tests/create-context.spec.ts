// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import type { TicketQueueRow } from '@wrenyard/protocol/workspace';
import { parentOptions, readCreateRecents, rememberCreation, storyParents, ticketCreationContext } from '../src/renderer/pages/board/create-context';

const defaults = { defaultType: 'task', projects: [] } as const;
const story: TicketQueueRow = { key: 'EX-1', type: 'story', title: 'Export', project: 'reports', status: 'backlog',
  priority: 'medium', updated_at: '2026-01-01', labels: [], activeSessions: 0 };
const epic = { ...story, key: 'EX-2', type: 'epic', project: 'reports' } as const;
const task = { ...story, key: 'EX-3', type: 'task', status: 'in_progress', parent: story.key } as const;
const bug = { ...task, key: 'EX-4', type: 'bug', status: 'blocked', project: 'billing', updated_at: '2026-01-03' } as const;
const review = { ...task, key: 'EX-5', status: 'in_progress', project: 'search', updated_at: '2026-01-02' } as const;
const tickets = [story, epic, task, bug, review];
const registered = ['reports', 'search', 'billing', 'tools', 'docs', 'art'];
const recent = [{ project: 'tools', parent: epic.key }];
const workspace = '/workspaces/alpha';
afterEach(() => localStorage.clear());

it('prioritizes explicit targets and inherits the open ticket before work or history', () => {
  const context = (opened: typeof tickets[number]) => ticketCreationContext(defaults, tickets, registered, recent, opened, true);
  expect(context(epic)).toMatchObject({ type: 'story', parent: epic.key, defaultProject: 'reports' });
  expect(context(story)).toMatchObject({ type: 'task', parent: story.key, defaultProject: 'reports' });
  expect(context(bug)).toMatchObject({ parent: story.key, defaultProject: 'billing' });
  expect(context(task)).toMatchObject({ parent: story.key, projects: ['reports', 'billing', 'search', 'tools', 'art', 'docs'] });
  const explicit = { ...defaults, defaultProject: 'art', defaultType: 'story' } as const;
  expect(ticketCreationContext(explicit, tickets, registered, recent, story, true))
    .toMatchObject({ type: 'story', defaultProject: 'art', parent: undefined });
  expect(ticketCreationContext({ ...explicit, defaultProject: '' }, tickets, registered, recent, story, true))
    .toMatchObject({ type: 'story', defaultProject: '', parent: undefined });
  expect(ticketCreationContext({ ...defaults, parent: story.key }, tickets, registered, recent, epic, true))
    .toMatchObject({ type: 'task', defaultProject: 'reports', parent: story.key });
});

it('orders work by update time and suggests active Stories before recent and other unarchived parents', () => {
  const other = { ...story, key: 'EX-6' };
  const activeEpic = { ...epic, key: 'EX-8', status: 'in_progress' } as const;
  const archived = { ...story, key: 'EX-7', status: 'done' } as const;
  const archivedEpic = { ...epic, key: 'EX-9', status: 'done' } as const;
  const context = ticketCreationContext(defaults, [archived, other, ...tickets, activeEpic, archivedEpic], registered, recent, undefined, true);
  expect(context.defaultProject).toBe('billing');
  expect(context.parent).toBeUndefined();
  expect(context.projects).toEqual(['billing', 'search', 'reports', 'tools', 'art', 'docs']);
  const parents = storyParents({ roots: [{ ...story, children: [{ ...task, children: [] }] }], bugs: [] });
  expect(parentOptions(context, 'task', 'reports', '', parents)).toEqual([story, epic, other, activeEpic]);
  expect(parentOptions(context, 'story', 'reports', '', parents)).toEqual([epic, activeEpic]);
  expect(parentOptions(context, 'story', 'reports', story.key, parents)).toEqual([]);
  expect(parentOptions(context, 'bug', 'billing', 'EX-3', parents)).toContain(task);
  expect(ticketCreationContext(defaults, [], ['docs'], [], undefined, true).defaultProject).toBe('docs');
});

it('moves reused project and parent pairs to the front and retains eight for the next creation', () => {
  for (let i = 0; i < 9; i++) rememberCreation({ project: `project-${i}`, parent: null }, workspace);
  rememberCreation({ project: 'reports', parent: story.key }, workspace);
  rememberCreation({ project: 'tools', parent: epic.key }, workspace);
  rememberCreation({ project: 'reports', parent: story.key }, workspace);
  const history = readCreateRecents(workspace);
  expect(history.map(row => row.project)).toEqual(['reports', 'tools', 'project-8', 'project-7', 'project-6', 'project-5', 'project-4', 'project-3']);
  expect(readCreateRecents('/workspaces/other')).toEqual([]);
  expect(readCreateRecents()).toEqual([]);
  const context = ticketCreationContext(defaults, [epic, story], registered, history, undefined, true);
  expect(context.defaultProject).toBe('reports');
  expect(context.projects.slice(0, 2)).toEqual(['reports', 'tools']);
  expect(ticketCreationContext(defaults, [], [], history, undefined, true).defaultProject).toBe('');
  expect(parentOptions(context, 'story', 'reports', '')).toEqual([epic]);
});
