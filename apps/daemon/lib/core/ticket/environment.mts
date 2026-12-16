import { canPlanTicket } from '@wrenyard/protocol/common'
import { canonicalize, hostDisplayName } from '../project/loader.mts'
import { TicketError, type Ticket } from './types.mts'

type Assignment = Pick<Ticket, 'key' | 'type' | 'project' | 'parent' | 'env' | 'created_at'>

// Tickets created in one batch share a timestamp, so break ties by ticket number.
function newer(current: Assignment | undefined, candidate: Assignment): Assignment {
  if (!current) return candidate
  const order = candidate.created_at.localeCompare(current.created_at) || candidate.key.localeCompare(current.key, 'en', { numeric: true })
  return order > 0 ? candidate : current
}

export function selectTicketHost(hosts: string[], localEnv: string, project: string | null, story: string | undefined,
  history: Iterable<Assignment>, requested?: string | null): string {
  const local = hostDisplayName(localEnv)
  const names = hosts.map(hostDisplayName)
  const registered = new Map(names.map(name => [name.toLowerCase(), name]))
  // Keep exact registrations ahead of canonical aliases for numbered hosts.
  for (const name of names) {
    const alias = canonicalize(name)
    if (!registered.has(alias)) registered.set(alias, name)
  }
  function resolveProjectHost(env: string) {
    return registered.get(hostDisplayName(env).toLowerCase()) ?? registered.get(canonicalize(env))
  }
  const localHost = resolveProjectHost(local)
  if (requested !== undefined) {
    const env = hostDisplayName(requested ?? '')
    const available = names.length ? ` Available hosts: ${names.join(', ')}` : ''
    if (!env || env.toLowerCase() === 'none') {
      throw new TicketError('invalid_env', `Execution tickets require a non-empty device name in env.${available}`)
    }
    if (!names.length) return env.toLowerCase() === local.toLowerCase() ? local : env
    const host = resolveProjectHost(env)
    if (!host) throw new TicketError('invalid_env', `Device '${requested}' is not registered for project '${project}'.${available}`)
    return host === localHost ? local : host
  }
  if (!names.length || localHost) return local
  if (names.length === 1) return names[0]

  let fromStory: Assignment | undefined
  let fromProject: Assignment | undefined
  for (const ticket of history) {
    if (!ticket.env || canPlanTicket(ticket.type) || !resolveProjectHost(ticket.env)) continue
    if (story && ticket.parent === story) fromStory = newer(fromStory, ticket)
    else if (ticket.project === project) fromProject = newer(fromProject, ticket)
  }
  const recent = fromStory ?? fromProject
  return resolveProjectHost(recent?.env ?? '') ?? names[0]
}
