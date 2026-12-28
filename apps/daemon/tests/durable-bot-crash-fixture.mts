import { ToolEffects } from '../lib/daemon/execution/tool-effects.mts'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'

// Stop immediately after real writes, before their callers can acknowledge them.
const checkpoint = process.env.TEST_BOT_CHECKPOINT
const crash = () => process.kill(process.pid, 'SIGKILL')
if (checkpoint === 'tool-started') {
  const start = ToolEffects.prototype.start
  ToolEffects.prototype.start = async function (callId, tool, signal) {
    const previous = await start.call(this, callId, tool, signal)
    if (tool === 'ticket_create' && previous === undefined) crash()
    return previous
  }
} else if (checkpoint === 'tool-finished') {
  const finish = ToolEffects.prototype.finish
  ToolEffects.prototype.finish = async function (callId, tool, result) {
    await finish.call(this, callId, tool, result)
    if (tool === 'ticket_create') crash()
  }
} else if (checkpoint === 'reply-posted') {
  const post = ChannelStore.prototype.replyInThread
  ChannelStore.prototype.replyInThread = async function (input, hops, id) {
    const message = await post.call(this, input, hops, id)
    if (message.authorKind === 'bot') crash()
    return message
  }
}

await import('./daemon-resource-fixture.mts')
