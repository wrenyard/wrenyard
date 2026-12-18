import { resolve } from 'node:path'
import { managedAgentActor, validAgentActor } from '@wrenyard/control/transport'
import { resolveWrenyardIpcPath } from '@wrenyard/control'
import { connectIpcWrenyardClient } from '@wrenyard/daemon/control/ipc-client'
import { ticketMethods, type TicketMethod, type TicketParams, type TicketResults } from '@wrenyard/daemon/protocol/methods/ticket'
import { DAEMON_UNAVAILABLE, ProtocolError } from '@wrenyard/protocol/common'
import { TicketError } from './types.mts'

export async function ticketRequest<M extends TicketMethod>(flags: { workspace?: string; config?: string }, method: M, params: TicketParams[M]): Promise<TicketResults[M]> {
  if (flags.workspace !== undefined && !flags.workspace.trim()) throw new TicketError('invalid_argument', 'Supply a directory for --workspace.')
  if (flags.config !== undefined && !flags.config.trim()) throw new TicketError('invalid_argument', 'Supply a path for --config.')
  const actor = managedAgentActor()
  if (actor !== undefined) {
    if (!validAgentActor(actor)) throw new TicketError('forbidden_actor', 'Invalid agent identity.')
    const properties = ticketMethods[method].params.properties
    const identity = Object.fromEntries(['actor', 'author', 'reporter'].filter(field => field in properties).map(field => [field, actor]))
    params = { ...params, ...identity }
  }
  const path = resolveWrenyardIpcPath(process.env, { configPath: flags.config })
  let client
  try {
    client = await connectIpcWrenyardClient({ path, timeoutMs: 2000 })
    return await client.ticketRequest(method, flags.workspace === undefined ? params : { ...params, workspace: resolve(flags.workspace) })
  } catch (error) {
    if (error instanceof ProtocolError) {
      if (error.code === DAEMON_UNAVAILABLE.code) throw new TicketError('DAEMON_UNAVAILABLE', `${error.message} at ${path}. Start it with wrenyard daemon run.`)
      if (error.data && typeof error.data === 'object' && 'code' in error.data && typeof error.data.code === 'string') {
        throw new TicketError(error.data.code, error.message, 'story' in error.data && typeof error.data.story === 'string' ? error.data.story : undefined)
      }
    }
    throw error
  } finally { client?.close() }
}
