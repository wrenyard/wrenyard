// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateTicketButton } from '../src/renderer/pages/board/CreateTicketButton';
import { StructuredTicketDescription } from '../src/renderer/pages/tickets/StructuredTicketDescription';
import { TicketSubtitle } from '../src/renderer/pages/tickets/TicketSubtitle';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

type Ticket = WorkspaceResult<'ticket.get'>;
type CreateInput = Parameters<ReturnType<typeof createWorkspaceBridge>['ticket']['create']>[0];
type UpdateInput = Parameters<ReturnType<typeof createWorkspaceBridge>['ticket']['update']>[0];

const at = new Date().toISOString();
const generation = 1;

function ticket(fields: Partial<Ticket> = {}): Ticket {
  return {
    key: 'WY-2', type: 'story', title: '新 Story', status: 'backlog', project: null, priority: 'medium',
    parent: null, story_key: null, assignee: null, reporter: 'local', labels: [], blocks: [], blocked_by: [],
    blocked_reason: null, cancelled_reason: null, resolution: null, description: '', spec_paths: [], spec_tests: [],
    e2e: [], attachments: [], comments: [], history: [], sessions: [], meta: null, delivery_target: null,
    comment_count: 0, spec_summary: { pending: 0, passed: 0, failed: 0, skipped: 0, total: 0 }, children: [],
    created_at: at, updated_at: at,
    story_fields: { user_value: '用户价值', acceptance_criteria: [{ id: 'ac1', given: 'Given', when: 'When', then: 'Then', status: 'pending' }] },
    ...fields,
  } as Ticket;
}

function createFakeApi(options: {
  create?: (input: CreateInput) => Promise<Ticket>;
  update?: (input: UpdateInput) => Promise<Ticket>;
} = {}) {
  const invoke = vi.fn(async (method: string, params?: unknown) => {
    if (method === 'ticket.summaries') return [];
    if (method === 'project.catalog') return [];
    if (method === 'ticket.tree') return { roots: [], bugs: [] };
    if (method === 'ticket.create') return options.create?.(params as CreateInput) ?? ticket({ key: 'WY-3' });
    if (method === 'ticket.update') return options.update?.(params as UpdateInput) ?? ticket();
    throw new Error(`Unexpected request ${method}`);
  });
  return { api: createWorkspaceBridge((method, params) => invoke(method, params) as Promise<WorkspaceResult<typeof method>>), invoke };
}

async function fill(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(() => {
    const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function click(element: Element) {
  await act(() => element.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}

function render(element: React.ReactNode) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { host, root, cache, render: () => root.render(<QueryClientProvider client={cache}>{element}</QueryClientProvider>) };
}

describe('Story supersedes', () => {
  let host: HTMLDivElement;
  let root: Root;
  let cache: QueryClient;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    closeSidePanel();
  });

  afterEach(async () => {
    await act(() => root?.unmount());
    host?.remove();
    cache?.clear();
    closeSidePanel();
    vi.unstubAllGlobals();
  });

  it('ST-1 renders a supersedes badge before priority and opens the old Story', async () => {
    const { api } = createFakeApi();
    const rendered = render(<TicketSubtitle ticket={ticket({ supersedes: 'WY-1' })} api={api} generation={generation} />);
    ({ host, root, cache } = rendered);
    await act(() => rendered.render());

    const badge = host.querySelector<HTMLButtonElement>('button[data-property="supersedes"]')!;
    expect(badge.textContent).toBe('取代 WY-1');
    expect(badge.getAttribute('aria-label')).toBe('取代 WY-1，打开被取代的 Story');
    expect(badge.querySelector('.font-mono')?.textContent).toBe('WY-1');
    expect(badge.compareDocumentPosition(host.querySelector('[data-property="priority"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await click(badge);
    expect(getSidePanelState().stack.at(-1)?.target).toEqual({ view: 'ticket', ticketKey: 'WY-1', generation });
  });

  it('ST-2 renders one reverse badge per replacement and omits both badges for Tasks and unrelated Stories', async () => {
    const { api } = createFakeApi();
    const rendered = render(<TicketSubtitle ticket={ticket({ superseded_by: ['WY-2', 'WY-3'] })} api={api} generation={generation} />);
    ({ host, root, cache } = rendered);
    await act(() => rendered.render());

    const badges = [...host.querySelectorAll<HTMLButtonElement>('button[data-property="superseded-by"]')];
    expect(badges).toHaveLength(2);
    expect(badges.map(button => button.textContent)).toEqual(['已被 WY-2 取代', '已被 WY-3 取代']);
    expect(badges.map(button => button.getAttribute('aria-label'))).toEqual([
      '已被 WY-2 取代，打开新 Story', '已被 WY-3 取代，打开新 Story',
    ]);

    await click(badges[1]!);
    expect(getSidePanelState().stack.at(-1)?.target).toEqual({ view: 'ticket', ticketKey: 'WY-3', generation });

    await act(() => root.render(<QueryClientProvider client={cache}><TicketSubtitle ticket={ticket({ key: 'WY-4', supersedes: undefined, superseded_by: undefined, type: 'task' })} api={api} generation={generation} /></QueryClientProvider>));
    expect(host.querySelector('[data-property="supersedes"]')).toBeNull();
    expect(host.querySelector('[data-property="superseded-by"]')).toBeNull();

    await act(() => root.render(<QueryClientProvider client={cache}><TicketSubtitle ticket={ticket({ key: 'WY-5', supersedes: undefined, superseded_by: undefined })} api={api} generation={generation} /></QueryClientProvider>));
    expect(host.querySelector('[data-property="supersedes"]')).toBeNull();
    expect(host.querySelector('[data-property="superseded-by"]')).toBeNull();
  });

  it('ST-3 normalizes creation input, omits empty values, and sends edit changes as required', async () => {
    const created: CreateInput[] = [];
    const { api, invoke } = createFakeApi({
      create: async input => { created.push(input); return ticket({ key: `WY-${created.length + 10}` }); },
    });
    const creation = render(<CreateTicketButton api={api} generation={generation} defaultType="story" projects={[]} />);
    ({ host, root, cache } = creation);
    await act(() => creation.render());
    await click(document.querySelector<HTMLButtonElement>('button[aria-label="新建单据"]')!);
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await fill(dialog.querySelector<HTMLInputElement>('input[name="title"]')!, '新 Story');
    await fill(dialog.querySelector<HTMLTextAreaElement>('textarea[name="user_value"]')!, '用户价值');
    for (const field of ['given', 'when', 'then']) await fill(dialog.querySelector<HTMLTextAreaElement>(`textarea[name="${field}"]`)!, field);
    await fill(dialog.querySelector<HTMLInputElement>('input[name="supersedes"]')!, ' wy-1 ');
    await click(dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!);
    await vi.waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ supersedes: 'WY-1' });

    await act(() => creation.root.unmount());
    creation.host.remove();
    const emptyCreation = render(<CreateTicketButton api={api} generation={generation} defaultType="story" projects={[]} />);
    ({ host, root, cache } = emptyCreation);
    await act(() => emptyCreation.render());
    await click(emptyCreation.host.querySelector<HTMLButtonElement>('button[aria-label="新建单据"]')!);
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const emptyDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await fill(emptyDialog.querySelector<HTMLInputElement>('input[name="title"]')!, '无取代关系');
    await fill(emptyDialog.querySelector<HTMLTextAreaElement>('textarea[name="user_value"]')!, '用户价值');
    for (const field of ['given', 'when', 'then']) await fill(emptyDialog.querySelector<HTMLTextAreaElement>(`textarea[name="${field}"]`)!, field);
    await click(emptyDialog.querySelector<HTMLButtonElement>('button[type="submit"]')!);
    await vi.waitFor(() => expect(created).toHaveLength(2));
    expect(created[1]).not.toHaveProperty('supersedes');
    expect(invoke).toHaveBeenCalledWith('ticket.create', expect.objectContaining({ title: '无取代关系' }));

    const initial = ticket({ supersedes: 'WY-1' });
    const updates: UpdateInput[] = [];
    const editApi = createFakeApi({ update: async input => { updates.push(input); return initial; } }).api;
    const editor = render(<StructuredTicketDescription ticket={initial} api={editApi} generation={generation} offline={false} pending={false} />);
    ({ host, root, cache } = editor);
    await act(() => editor.render());
    await click(host.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!);
    const form = host.querySelector<HTMLFormElement>('form[aria-label="编辑 Story"]')!;
    await click(form.querySelector<HTMLButtonElement>('button[type="submit"]')!);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).not.toHaveProperty('supersedes');

    await click(host.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!);
    const clearedForm = host.querySelector<HTMLFormElement>('form[aria-label="编辑 Story"]')!;
    await fill(clearedForm.querySelector<HTMLInputElement>('input[aria-label="取代旧 Story"]')!, '   ');
    await click(clearedForm.querySelector<HTMLButtonElement>('button[type="submit"]')!);
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    expect(updates[1]).toMatchObject({ supersedes: null });

    await act(() => editor.root.unmount());
    editor.host.remove();
    const rejectingApi = createFakeApi({ update: async () => { throw new Error('不能取代自身'); } }).api;
    const rejecting = render(<StructuredTicketDescription ticket={initial} api={rejectingApi} generation={generation} offline={false} pending={false} />);
    await act(() => rejecting.render());
    await click(rejecting.host.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!);
    const rejectingForm = rejecting.host.querySelector<HTMLFormElement>('form[aria-label="编辑 Story"]')!;
    await fill(rejectingForm.querySelector<HTMLInputElement>('input[aria-label="取代旧 Story"]')!, 'WY-2');
    await click(rejectingForm.querySelector<HTMLButtonElement>('button[type="submit"]')!);
    await vi.waitFor(() => expect(rejecting.host.querySelector('[role="alert"]')?.textContent).toContain('不能取代自身'));
  });
});
