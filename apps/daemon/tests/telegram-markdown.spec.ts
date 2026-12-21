import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { writeConnectorsConfig } from '../lib/daemon/services/bot-agents/connectors/config.mts'
import { createConnectorManager } from '../lib/daemon/services/bot-agents/connectors/manager.mts'
import { telegramTextParts } from '../lib/daemon/services/bot-agents/connectors/telegram-markdown.mts'
import { createTelegramConnectorFactory } from '../lib/daemon/services/bot-agents/connectors/telegram.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'

describe('Telegram Markdown', () => {
  it('maps blocks and inline styles to Telegram HTML and keeps code literal', () => {
    const markdown = [
      '# Update', '**bold** *italic* _also_ ~~old~~ `**a** < b & c`',
      '- one', '- two', '', '3. three', '4. four', '', '> **quoted**', '> next',
      '```ts', 'a < b && b > c', '  **literal**', '```',
    ].join('\n')
    expect(telegramTextParts(markdown).map(part => part.html)).toEqual([[
      '<b>Update</b>', '<b>bold</b> <i>italic</i> <i>also</i> <s>old</s> <code>**a** &lt; b &amp; c</code>',
      '• one', '• two', '', '3. three', '4. four', '', '<blockquote><b>quoted</b>', 'next</blockquote>',
      '<pre><code class="language-ts">a &lt; b &amp;&amp; b &gt; c', '  **literal**</code></pre>',
    ].join('\n')])
  })

  it('escapes raw HTML and link attributes and omits unsafe link targets', () => {
    const markdown = 'A < B & C > D <b>raw</b> [go](https://example.org/?a="x"&b=2) [unsafe](javascript:alert(1))'
    expect(telegramTextParts(markdown)).toEqual([{
      html: 'A &lt; B &amp; C &gt; D &lt;b&gt;raw&lt;/b&gt; <a href="https://example.org/?a=&quot;x&quot;&amp;b=2">go</a> unsafe',
      plain: 'A < B & C > D <b>raw</b> go (https://example.org/?a="x"&b=2) unsafe',
    }])
  })

  it.each([
    ['`', '`', '<code>', '</code>'],
    ['```js\n', '\n```', '<pre><code class="language-js">', '</code></pre>'],
    ['> **', '**', '<blockquote><b>', '</b></blockquote>'],
  ])('closes and reopens oversized %s without splitting entities or surrogate pairs', (before, after, open, close) => {
    const content = 'a😀<&'.repeat(900)
    const parts = telegramTextParts(before + content + after)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.map(part => part.plain).join('')).toBe(content)
    for (const { html, plain } of parts) {
      expect(html.length).toBeLessThanOrEqual(4096)
      expect(plain).not.toMatch(/\p{Cs}/u)
      expect(html).toBe(open + plain.replaceAll('&', '&amp;').replaceAll('<', '&lt;') + close)
    }
  })

  it('moves a complete code span to the next message when the first has too little room', () => {
    const prefix = 'x'.repeat(4093)
    expect(telegramTextParts(prefix + '`end`').map(part => part.html)).toEqual([prefix, '<code>end</code>'])
  })
})

// Respond at the HTTP boundary, leaving the adapter, error classification and outbox intact.
const getUpdates = vi.hoisted(() => vi.fn<() => number | undefined>())
const sendMessage = vi.hoisted(() => vi.fn<(body: Record<string, unknown>) => number>())
vi.mock('node:https', async importOriginal => ({
  ...await importOriginal<typeof import('node:https')>(),
  request(url: string) {
    const request = new EventEmitter()
    return Object.assign(request, {
      destroy(error: Error) { request.emit('error', error) },
      end(body: Buffer) {
        const status = url.endsWith('/getUpdates') ? getUpdates() : url.endsWith('/sendMessage') ? sendMessage(JSON.parse(body.toString())) : 200
        if (status === undefined) return
        if (!status) return request.emit('error', new Error('offline'))
        const response = Object.assign(new EventEmitter(), { statusCode: status })
        request.emit('response', response)
        response.emit('data', Buffer.from(JSON.stringify({ ok: status === 200, result: {}, parameters: { retry_after: 2 } })))
        response.emit('end')
      },
    })
  },
}))

const entry = { id: 'main', platform: 'telegram', botId: 'helper', enabled: true,
  credentials: { token: 'synthetic' }, members: [{ id: '42', displayName: 'Member' }] }

it('waits out a 429 on the plain retry even when polling reconnects during the delay', async ({ onTestFinished }) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'telegram-retry-'))
  const connector = createTelegramConnectorFactory()(entry, { stateDir, now: Date.now, log: () => {} })
  vi.useFakeTimers()
  onTestFinished(async () => {
    vi.useRealTimers()
    await connector.stop()
    await rm(stateDir, { recursive: true, force: true })
  })
  getUpdates.mockReturnValueOnce(503)
  sendMessage.mockReset().mockReturnValueOnce(400).mockReturnValueOnce(429).mockReturnValue(200)
  await new Promise<void>(resolve => {
    void connector.start({ onMessage: async () => {}, onStatusChange: snapshot => {
      if (snapshot.status === 'connecting' && snapshot.reason) resolve()
    } })
  })
  const sent = connector.sendProactive('42', '**test**')
  await vi.advanceTimersByTimeAsync(1999)
  expect(connector.status().status).toBe('connected')
  expect(sendMessage).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(sendMessage.mock.calls.map(([body]) => body)).toEqual([
    { chat_id: 42, text: '<b>test</b>', parse_mode: 'HTML' }, { chat_id: 42, text: 'test' }, { chat_id: 42, text: 'test' },
  ])
  await sent
})

it.for(['reply', 'alert'])('retries only the rejected %s part as plain text and resumes after restart', async (kind, { onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'telegram-markdown-'))
  const configPath = join(root, 'connectors.json')
  await writeConnectorsConfig(configPath, [entry])
  async function start() {
    const ready = new Promise<void>(resolve => {
      getUpdates.mockImplementationOnce(() => { resolve(); return undefined })
    })
    const manager = createConnectorManager({ configPath, stateDir: root, platforms: { telegram: createTelegramConnectorFactory() },
      channels: new ChannelStore({ workspaceRoot: root, stateRoot: root }), wakeExternal: async () => false,
      log: () => {},
    })
    await manager.start()
    await ready
    await manager.flushOutbox()
    return manager
  }
  let manager = await start()
  onTestFinished(async () => {
    await manager.stop()
    await rm(root, { recursive: true, force: true })
  })
  const first = 'a'.repeat(4084) + '&'
  const text = `**${first}rest**`
  sendMessage.mockReset().mockReturnValueOnce(400).mockReturnValueOnce(200).mockReturnValueOnce(0).mockReturnValue(200)
  if (kind === 'alert') await manager.sendProactive('helper', 'alert', text)
  else await manager.enqueueReply({ deliveryId: 'reply', connectorId: 'main', channelId: 'group', replyMessageId: 'reply',
    chatType: 'group', chatId: '42', replyToMessageId: '42:7', text, createdAt: new Date().toISOString() })
  await manager.stop()
  manager = await start()
  const target = kind === 'alert' ? { chat_id: 42 } : { chat_id: 42, reply_parameters: { message_id: 7 } }
  const continuation = { chat_id: 42, text: '<b>rest</b>', parse_mode: 'HTML' }
  expect(sendMessage.mock.calls.map(([body]) => body)).toEqual([
    { ...target, text: `<b>${'a'.repeat(4084)}&amp;</b>`, parse_mode: 'HTML' },
    { ...target, text: first }, continuation, continuation,
  ])
})
