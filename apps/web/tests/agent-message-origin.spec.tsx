// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { agentLedgerEvents } from '@wrenyard/protocol/agent';
import type { MessageOrigin } from '@wrenyard/protocol/common';
import { MessageScrollerProvider } from '../src/renderer/components/ui/message-scroller';
import { buildMessageTimeline, MessageTimeline } from '../src/renderer/components/conversation/MessageTimeline';
import { fold } from '../src/renderer/lib/conversation/fold';
import { timelineEntries } from '../src/renderer/pages/channels/ChannelTimeline';

// Source: Bot message origin request (2026-12-12).
const at = '2026-12-12T10:00:00Z';
const model = { provider: 'fixture', model: 'bot' };
const cli = { source: 'cli', device: 'example-host' } as const;

describe('Bot message origins', () => {
  it.each<[string, MessageOrigin | undefined, string]>([
    ['legacy', undefined, '你'],
    ['Web App', { source: 'ui' }, '你'],
    ['terminal', cli, '你 · CLI · example-host'],
    ['connector', { source: 'connector', connector: 'wecom' }, '你 · wecom'],
  ])('shows the sender and clean body for a %s message', (id, origin, speaker) => {
    const events = agentLedgerEvents([
      { type: 'turn.started', id, at, turn: 1, seq: 1, model, origin, text: origin ? 'Hello' : '[wake:user] Hello' },
    ]);
    const { turns } = fold(events, [], { sessionId: id });
    const html = renderToStaticMarkup(<MessageScrollerProvider>
      <MessageTimeline turns={turns} timeline={buildMessageTimeline(turns, [])} showTurnStatus={false}
        onReply={() => {}} onRetry={() => {}} onRemove={() => {}} />
    </MessageScrollerProvider>);
    expect(html).toContain(`>${speaker}</span>`);
    expect(html).toContain('>Hello</span>');
    expect(html).not.toContain('[wake:user]');
  });

  it('keeps literal mentions in the body and leaves replies intact', () => {
    const text = 'Explain [wake:user]';
    const events = agentLedgerEvents([
      { type: 'turn.started', id: 'old', at, turn: 1, seq: 1, model, text },
      { type: 'reply.sent', at, turn: 1, seq: 2, text: '[wake:user] is a tag', kind: 'final', source: 'agent-text' },
    ]);
    expect(events).toMatchObject([{ text }, { text: '[wake:user] is a tag' }]);
  });

  it('starts a new channel header when the same user changes source', () => {
    const base = { channelId: 'chat', authorId: 'user', authorKind: 'user' as const, createdAt: at };
    const entries = timelineEntries([
      { ...base, id: 'one', text: '[wake:user] Hello' },
      { ...base, id: 'two', text: 'Again', origin: cli },
    ]);
    expect(entries).toMatchObject([
      { message: { text: 'Hello', authorName: '你' } },
      { message: { authorName: '你 · CLI · example-host' }, continued: false },
    ]);
  });
});
