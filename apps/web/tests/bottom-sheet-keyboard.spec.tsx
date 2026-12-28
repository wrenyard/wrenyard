// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import React, { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBot } from '../src/shell-contract';
import { ActionSheet } from '../src/renderer/app/mobile/ActionSheet';
import { Sheet, SheetContent, SheetTitle } from '../src/renderer/components/ui/sheet';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { scrollFocusedFieldIntoContainer, useVisualViewport } from '../src/renderer/lib/viewport';
import { CreateBotDialog } from '../src/renderer/pages/bots/CreateBotDialog';
import { EditBotDialog } from '../src/renderer/pages/bots/EditBotDialog';

vi.mock('../src/renderer/lib/desktop', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/renderer/lib/desktop')>(),
  agentRequest: vi.fn(async () => ({ bots: [] })),
}));

class FakeVisualViewport extends EventTarget {
  height: number;
  offsetTop: number;
  width: number;
  scale = 1;

  constructor(width: number, height: number, offsetTop = 0) {
    super();
    this.width = width;
    this.height = height;
    this.offsetTop = offsetTop;
  }
}

function makeBot(overrides: Partial<AgentBot> = {}): AgentBot {
  return {
    id: 'bot-sample-01',
    name: '巡检助手',
    description: '负责每日例行巡检',
    enabled: true,
    notifications: true,
    status: 'idle',
    location: 'workspace',
    primary: false,
    pinned: false,
    directory: '/workspace/bots/bot-sample-01',
    tools: ['message'],
    queued: 0,
    ...overrides,
  };
}

function flushAnimationFrames() {
  return new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

describe('bottom sheet mobile keyboard adaptation', () => {
  let cache: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    cache = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    notifyManager.setScheduler(queueMicrotask);
    document.documentElement.style.cssText = '';
    delete document.documentElement.dataset.keyboard;
  });

  afterEach(async () => {
    await act(() => root.unmount());
    cache.clear();
    container.remove();
    document.documentElement.style.cssText = '';
    delete document.documentElement.dataset.keyboard;
    notifyManager.setScheduler(defaultScheduler);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderUi(children: ReactNode, layout: ShellLayout = 'compact') {
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <LayoutProvider value={layout}>{children}</LayoutProvider>
        </QueryClientProvider>,
      );
    });
  }

  it('positions bottom SheetContent and ActionSheet using --keyboard-inset by default', async () => {
    await renderUi(
      <Sheet open={true} onOpenChange={() => {}}>
        <SheetContent side="bottom" data-test-sheet="">
          <SheetTitle>测试抽屉</SheetTitle>
        </SheetContent>
      </Sheet>,
    );

    const sheet = document.querySelector<HTMLElement>('[data-test-sheet]')!;
    expect(sheet).not.toBeNull();
    expect(sheet.getAttribute('data-side')).toBe('bottom');
    expect(sheet.className).toContain('data-[side=bottom]:bottom-(--keyboard-inset,0px)');
    expect(sheet.className).not.toContain('data-[side=bottom]:bottom-0');

    await renderUi(
      <ActionSheet title="快捷操作" open={true} onOpenChange={() => {}}>
        <button type="button">操作项</button>
      </ActionSheet>,
    );

    const actionSheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;
    expect(actionSheet).not.toBeNull();
    expect(actionSheet.className).toContain('data-[side=bottom]:bottom-(--keyboard-inset,0px)');
    expect(actionSheet.className).toContain('max-h-[min(85dvh,var(--app-height,85dvh))]');
  });

  it('applies --keyboard-inset, --app-height max-height, and keyboard-open bottom padding to compact bot dialogs without altering desktop dialogs', async () => {
    const bot = makeBot();

    await renderUi(<CreateBotDialog open={true} onOpenChange={() => {}} />, 'compact');
    const createSheet = document.querySelector<HTMLElement>('[data-create-bot-dialog]')!;
    expect(createSheet.getAttribute('data-side')).toBe('bottom');
    expect(createSheet.className).toContain('data-[side=bottom]:bottom-(--keyboard-inset,0px)');
    expect(createSheet.className).toContain('max-h-[min(92dvh,calc(var(--app-height,92dvh)-var(--safe-top,0px)))]');
    expect(createSheet.className).toContain('[[data-keyboard=open]_&]:pb-5');

    await renderUi(<EditBotDialog bot={bot} open={true} onOpenChange={() => {}} />, 'compact');
    const editSheet = document.querySelector<HTMLElement>('[data-edit-bot-dialog]')!;
    expect(editSheet.getAttribute('data-side')).toBe('bottom');
    expect(editSheet.className).toContain('data-[side=bottom]:bottom-(--keyboard-inset,0px)');
    expect(editSheet.className).toContain('max-h-[min(92dvh,calc(var(--app-height,92dvh)-var(--safe-top,0px)))]');
    expect(editSheet.className).toContain('[[data-keyboard=open]_&]:pb-5');

    await renderUi(<CreateBotDialog open={true} onOpenChange={() => {}} />, 'regular');
    const createDesktop = document.querySelector<HTMLElement>('[data-create-bot-dialog]')!;
    expect(createDesktop.getAttribute('data-side')).toBeNull();
    expect(createDesktop.className).toContain('sm:max-w-[420px]');

    await renderUi(<EditBotDialog bot={bot} open={true} onOpenChange={() => {}} />, 'regular');
    const editDesktop = document.querySelector<HTMLElement>('[data-edit-bot-dialog]')!;
    expect(editDesktop.getAttribute('data-side')).toBeNull();
    expect(editDesktop.className).toContain('sm:max-w-[420px]');
  });

  it('updates --keyboard-inset, --app-height, and data-keyboard while a bottom sheet is open and responds to focusin', async () => {
    const originalInnerHeight = window.innerHeight;
    const originalInnerWidth = window.innerWidth;
    const originalVisualViewport = window.visualViewport;
    const vv = new FakeVisualViewport(390, 844, 0);

    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true, writable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true, writable: true });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true, writable: true });

    function Harness() {
      useVisualViewport(true);
      return <EditBotDialog bot={makeBot()} open={true} onOpenChange={() => {}} />;
    }

    try {
      await renderUi(<Harness />, 'compact');
      await act(async () => { await flushAnimationFrames(); });

      expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('844px');
      expect(document.documentElement.style.getPropertyValue('--keyboard-inset')).toBe('0px');
      expect(document.documentElement.dataset.keyboard).toBeUndefined();

      const descInput = document.querySelector<HTMLInputElement>('input[aria-label="机器人简介"]')!;
      expect(descInput).not.toBeNull();

      // Overlay virtual keyboard shrinks visualViewport while layout innerHeight stays 844.
      vv.height = 508;
      await act(async () => {
        descInput.focus();
        vv.dispatchEvent(new Event('resize'));
        await flushAnimationFrames();
      });

      expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('508px');
      expect(document.documentElement.style.getPropertyValue('--keyboard-inset')).toBe('336px');
      expect(document.documentElement.dataset.keyboard).toBe('open');

      // Resizes-content mode: both innerHeight and visualViewport shrink, and focusin syncs state.
      vv.height = 844;
      await act(async () => {
        descInput.blur();
        vv.dispatchEvent(new Event('resize'));
        await flushAnimationFrames();
      });
      expect(document.documentElement.dataset.keyboard).toBeUndefined();

      Object.defineProperty(window, 'innerHeight', { value: 508, configurable: true, writable: true });
      vv.height = 508;
      await act(async () => {
        descInput.focus();
        descInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        await flushAnimationFrames();
      });

      expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('508px');
      expect(document.documentElement.style.getPropertyValue('--keyboard-inset')).toBe('0px');
      expect(document.documentElement.dataset.keyboard).toBe('open');
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalInnerWidth, configurable: true, writable: true });
      Object.defineProperty(window, 'innerHeight', { value: originalInnerHeight, configurable: true, writable: true });
      Object.defineProperty(window, 'visualViewport', { value: originalVisualViewport, configurable: true, writable: true });
    }
  });

  it('scrolls the focused field into view inside the compact bot sheet on focus and viewport shrink without scrolling the document', async () => {
    const originalVisualViewport = window.visualViewport;
    const vv = new FakeVisualViewport(390, 844, 0);
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true, writable: true });

    try {
      await renderUi(<EditBotDialog bot={makeBot()} open={true} onOpenChange={() => {}} />, 'compact');
      await act(async () => { await flushAnimationFrames(); });

      const sheet = document.querySelector<HTMLElement>('[data-edit-bot-dialog]')!;
      const nameInput = sheet.querySelector<HTMLInputElement>('input[aria-label="机器人名称"]')!;
      const descInput = sheet.querySelector<HTMLInputElement>('input[aria-label="机器人简介"]')!;

      Object.defineProperty(sheet, 'scrollHeight', { value: 640, configurable: true });
      Object.defineProperty(sheet, 'clientHeight', { value: 460, configurable: true });
      sheet.scrollTop = 0;

      // Sheet occupies y=[48..508]; description input starts clipped near the bottom at y=[490..530].
      vi.spyOn(sheet, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 48, 390, 460));
      vi.spyOn(descInput, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(20, 490 - sheet.scrollTop, 350, 40),
      );
      vi.spyOn(nameInput, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(20, 180 - sheet.scrollTop, 350, 40),
      );

      // Focus description input and simulate keyboard shrinking visualViewport.
      await act(async () => {
        descInput.focus();
        vv.height = 508;
        vv.dispatchEvent(new Event('resize'));
        await flushAnimationFrames();
      });

      // visibleBottom = 508 - 16 = 492; 530 - 492 = 38px scroll down.
      expect(sheet.scrollTop).toBe(38);
      expect(document.documentElement.scrollTop).toBe(0);
      expect(document.body.scrollTop).toBe(0);

      // After scrolling further down, focusing the name input brings it back below visibleTop.
      sheet.scrollTop = 180;
      await act(async () => {
        nameInput.focus();
        nameInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        await flushAnimationFrames();
      });

      // At scrollTop=180, nameInput.top = 0 < visibleTop (64) -> scrolls up by 64 -> scrollTop = 116.
      expect(sheet.scrollTop).toBe(116);
      expect(document.documentElement.scrollTop).toBe(0);
    } finally {
      Object.defineProperty(window, 'visualViewport', { value: originalVisualViewport, configurable: true, writable: true });
    }
  });

  it('falls back to scrollIntoView when layout boxes are unmeasured and ignores non-editable targets', () => {
    const host = document.createElement('div');
    const input = document.createElement('input');
    const button = document.createElement('button');
    host.append(input, button);
    document.body.append(host);

    const inputScrollSpy = vi.spyOn(input, 'scrollIntoView').mockImplementation(() => {});
    const buttonScrollSpy = vi.spyOn(button, 'scrollIntoView').mockImplementation(() => {});

    try {
      scrollFocusedFieldIntoContainer(host, input);
      expect(inputScrollSpy).toHaveBeenCalledWith({ block: 'nearest' });

      scrollFocusedFieldIntoContainer(host, button);
      expect(buttonScrollSpy).not.toHaveBeenCalled();
    } finally {
      host.remove();
    }
  });
});
