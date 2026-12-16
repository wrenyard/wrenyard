import { ProjectManager } from '../lib/core/project/manager.mts'
import { RouterStateStore } from '../lib/core/router/state-store.mts'
import type { DeliveryIntent } from '../lib/core/router/types.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { RunRegistry } from '../lib/daemon/execution/run-registry.mts'
import { TicketChannel } from '../lib/daemon/services/ticket-channel.mts'

// Crash points shared by the spawned fixture and the in-process daemon of durable-fixture.ts. Evaluating this
// module arms the points the environment asks for, on the module graph that evaluates it.

// Crash at the two sides of the claim transaction using the real Router and board.
const checkpoint = process.env.TEST_DISPATCH_CRASH
if (checkpoint === 'before') {
  TicketBoard.prototype.claim = () => {
    process.kill(process.pid, 'SIGKILL')
    throw new Error('Expected the process to stop')
  }
} else if (checkpoint === 'after') {
  ProjectManager.prototype.createWorktree = async () => {
    process.kill(process.pid, 'SIGKILL')
    throw new Error('Expected the process to stop')
  }
}

function crashAfterBoardWrite(recorded: WeakSet<TicketBoard>) {
  const run = TicketBoard.run
  const mutate = TicketBoard.mutateAsync
  TicketBoard.run = function <T>(...[root, readOnly, action, ...options]: Parameters<typeof run<T>>): T {
    let written: TicketBoard | undefined
    const result = run(root, readOnly, board => { written = board; return action(board) }, ...options)
    if (written && recorded.has(written)) process.kill(process.pid, 'SIGKILL')
    return result
  }
  TicketBoard.mutateAsync = async function <T>(...[root, action, ...options]: Parameters<typeof mutate<T>>): Promise<T> {
    let written: TicketBoard | undefined
    const result = await mutate(root, board => { written = board; return action(board) }, ...options)
    if (written && recorded.has(written)) process.kill(process.pid, 'SIGKILL')
    return result
  }
}

// Kill after the board transaction publishes the failure and before Router cleanup.
if (process.env.TEST_GATE_FAILURE_CRASH) {
  const recordFailure = TicketBoard.prototype.recordGateFailure
  const recordIntegrationFailure = TicketBoard.prototype.recordIntegrationFailure
  const recorded = new WeakSet<TicketBoard>()
  TicketBoard.prototype.recordGateFailure = function (...args) {
    const ticket = recordFailure.apply(this, args)
    recorded.add(this)
    return ticket
  }
  TicketBoard.prototype.recordIntegrationFailure = function (...args) {
    const ticket = recordIntegrationFailure.apply(this, args)
    recorded.add(this)
    return ticket
  }
  crashAfterBoardWrite(recorded)
}

// Interrupt human chat at the acceptance and budget boundaries, before any Bot turn can start.
const humanChat = process.env.TEST_HUMAN_CHAT_CRASH
if (humanChat === 'before-trigger' || humanChat === 'after-trigger') {
  const enqueue = TicketChannel.prototype.enqueue
  TicketChannel.prototype.enqueue = async function (trigger) {
    const human = trigger.kind === 'human.message' && !trigger.instruction
    if (human && humanChat === 'before-trigger') process.kill(process.pid, 'SIGKILL')
    const queued = await enqueue.call(this, trigger)
    if (human) process.kill(process.pid, 'SIGKILL')
    return queued
  }
} else if (humanChat === 'after-reset') {
  const reset = TicketBoard.prototype.resetWorkerRoundBudget
  const recorded = new WeakSet<TicketBoard>()
  TicketBoard.prototype.resetWorkerRoundBudget = function (key, messageId) {
    reset.call(this, key, messageId)
    if (messageId !== undefined) recorded.add(this)
  }
  crashAfterBoardWrite(recorded)
} else if (humanChat === 'before-complete') {
  const complete = TicketChannel.prototype.complete
  TicketChannel.prototype.complete = async function (ids) {
    if ((await this.pending()).some(trigger => trigger.kind === 'human.message' && ids.includes(trigger.id))) process.kill(process.pid, 'SIGKILL')
    await complete.call(this, ids)
  }
}

// Stop after a ticket Bot run saved its result file and before its turn used the answer.
if (process.env.TEST_TURN_RESULT_CRASH === 'after-result') {
  const write = RunRegistry.prototype.write
  RunRegistry.prototype.write = async function (workspace, record) {
    await write.call(this, workspace, record)
    if (record.owner.kind === 'ticket-bot' && record.state === 'finished') process.kill(process.pid, 'SIGKILL')
  }
}

// Run real Git and kill on the requested boundary of the delivery checkpoint write.
const deliveryCheckpoint = process.env.TEST_DELIVERY_CRASH
if (deliveryCheckpoint) {
  async function stopAtBoundary(write: () => Promise<void>, intent?: DeliveryIntent) {
    if (intent && deliveryCheckpoint === `before-${intent.step}`) process.kill(process.pid, 'SIGKILL')
    await write()
    if (intent && deliveryCheckpoint === `after-${intent.step}`) process.kill(process.pid, 'SIGKILL')
  }
  const writeTodo = RouterStateStore.prototype.writeDeliveryIntent
  const writeManual = RouterStateStore.prototype.writeManualDelivery
  RouterStateStore.prototype.writeDeliveryIntent = function (id, intent) {
    return stopAtBoundary(() => writeTodo.call(this, id, intent), intent)
  }
  RouterStateStore.prototype.writeManualDelivery = function (key, intent) {
    return stopAtBoundary(() => writeManual.call(this, key, intent), intent)
  }
}
