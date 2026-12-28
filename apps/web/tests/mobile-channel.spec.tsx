import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { MobileChannelList } from '../src/renderer/app/mobile/MobileChannelList';
import { ChannelComposer, composerEnterAction } from '../src/renderer/pages/channels/ChannelComposer';
import { ChannelTimeline } from '../src/renderer/pages/channels/ChannelTimeline';
import { ChannelMarkdown } from '../src/renderer/pages/channels/ChannelMarkdown';
import { RichCard } from '../src/renderer/pages/channels/RichCard';

function render(children: ReactNode, layout: ShellLayout = 'compact') {
  return renderToStaticMarkup(<LayoutProvider value={layout}>{children}</LayoutProvider>);
}
// Source: 2026-12-02-wrenyard-v2-mobile-iphone-responsive-ui.md §§7.4, 9.1–9.3.
describe('MOB_1d channel directory, message actions and composer', () => {
  it('reserves Enter for newlines on mobile and ignores IME composition', () => {
    const key = { key: 'Enter', layout: 'compact', shiftKey: false, isComposing: false } as const;
    expect(composerEnterAction(key)).toBe('newline');
    expect(composerEnterAction({ ...key, layout: 'regular' })).toBe('send');
    expect(composerEnterAction({ ...key, layout: 'regular', shiftKey: true })).toBe('newline');
    expect(composerEnterAction({ ...key, layout: 'regular', isComposing: true })).toBe('ignore');
    expect(composerEnterAction({ ...key, key: 'Escape' })).toBe('ignore');
  });
  it('keeps 16px input and a round icon send button on mobile, with no code tool or shortcut hint', () => {
    const composer = <ChannelComposer label="发送到频道" upload={vi.fn()} onSend={vi.fn()} />;
    expect(render(composer)).toMatch(/<textarea[^>]*class="[^"]*text-base/);
    const send = render(composer).match(/<button type="submit"[^>]*>/)?.[0] ?? '';
    expect(send).toContain('aria-label="发送"');
    expect(send).toContain('size-11');
    expect(send).toContain('rounded-full');
    for (const layout of ['compact', 'regular'] as const) {
      const html = render(composer, layout);
      expect(html).toContain('data-composer-mode="compact"');
      expect(html).not.toMatch(/Shift \+ Enter|Enter 发送|支持 Markdown|插入代码/);
    }
  });
  it('groups channels and bots, marks the selected row, and avoids horizontal dividers in the bot list', () => {
    const channels = ['design', 'general'].map(id => ({ id, name: id, createdAt: '', ownerBotId: 'bot', memberBotIds: ['bot'] }));
    const html = render(
      <MobileChannelList
        channels={[{ ...channels[0]!, rootProject: 'design-tools' }, channels[1]!]}
        bots={[{ id: 'bot-internal-id', name: 'Designer', pinned: true }, { id: 'writer-id', name: 'Writer', pinned: false }]}
        selectedId="design"
        onSelect={vi.fn()}
      />,
    );
    expect(html).toMatch(/<section aria-label="频道"[^]*design[^]*general[^]*<section aria-label="机器人"[^]*置顶[^]*Designer[^]*Writer/);
    expect(html).toContain('根项目 design-tools');
    expect(html).not.toContain('根项目 design-tools · 负责机器人');
    expect(html).not.toContain('bot-internal-id');
    expect(html).not.toContain('writer-id');
    expect(html).toContain('新增机器人');
    const botSection = html.match(/<section aria-label="机器人">[^]*?<\/section>/)?.[0] ?? '';
    expect(botSection).not.toMatch(/<hr\b|border-t\b|border-b\b|divide-y\b/);
    const channelButtons = (html.match(/<section aria-label="频道">[^]*?<\/section>/)?.[0] ?? '').match(/<button\b[^]*?<\/button>/g)!;
    expect(channelButtons).toHaveLength(2);
    expect(channelButtons.every(b => b.includes('min-h-11'))).toBe(true);
    expect(channelButtons.filter(b => b.includes('aria-current="page"'))).toEqual([channelButtons[0]]);
  });
  it('shows a touch menu on mobile and the existing thread toolbar on desktop', () => {
    const timeline = <ChannelTimeline messages={[{ id: 'one', channelId: 'ch', authorId: 'owner', authorKind: 'bot', createdAt: '2026-01-01T00:00:00Z', text: 'Hello' }]}
      members={[]} ticketsByKey={new Map()} onOpen={vi.fn()} onAction={vi.fn()} />;
    expect(render(timeline)).toMatch(/<div data-hover-reveal[^>]*><button aria-label="消息操作"[^>]*size-11/);
    expect(render(timeline)).not.toContain('role="toolbar"'); expect(render(timeline, 'regular')).toContain('aria-label="在 Thread 中回复"');
  });
});
// Source: 2026-12-02-wrenyard-v2-mobile-iphone-responsive-ui.md §§9.4–9.5.
describe('MOB_1e horizontal Markdown and card touch targets', () => {
  it('contains six-column GFM tables and fenced code in their own horizontal scroll containers', () => {
    const table = '| A | B | C | D | E | F |\n|---|---|---|---|---|---|\n|1|2|3|4|5|6|';
    const html = render(<ChannelMarkdown>{table}</ChannelMarkdown>);
    expect(html).toMatch(/<div data-scroll-x[^>]*overflow-x-auto[^>]*><table/); expect(html.match(/<th\b/g)).toHaveLength(6);
    expect(render(<ChannelMarkdown>{'```ts\nconst id = 123;\n```'}</ChannelMarkdown>)).toMatch(/<div data-scroll-x[^>]*overflow-x-auto[^>]*>[^]*<pre\b/);
  });
  it('fits a tappable ticket summary in the feed and gives decision options 44px targets', () => {
    const handlers = { onOpen: vi.fn(), onAction: vi.fn() };
    const summary = render(<RichCard channelId="ch" messageId="one" cardIndex={0} {...handlers}
      card={{ kind: 'ticket', ticketKey: 'TEST-1', title: 'Design review', project: null, status: 'backlog', specSummary: { passed: 0, total: 1 } }} />);
    expect(summary).toMatch(/data-card-kind="ticket" class="[^"]*max-w-full/);
    expect(summary.match(/<button\b[^]*?<\/button>/)?.[0]).toContain('Design review');

    const decision = render(<RichCard channelId="ch" messageId="one" cardIndex={1} {...handlers}
      card={{ kind: 'decision', decisionId: 'layout', prompt: 'Choose a layout', options: [{ id: 'grid', label: 'Grid' }, { id: 'list', label: 'List' }] }} />);
    const touchOptions = Array.from(decision.matchAll(/<button[^>]*class="[^"]*min-h-11[^"]*"[^>]*>([^<]+)<\/button>/g), match => match[1]);
    expect(touchOptions).toEqual(['Grid', 'List']);
  });
});
