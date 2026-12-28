import { parseArgs } from 'node:util'
import { ticketRequest } from '../ticket/client.mts'
import { type RouterOptions, type TickResult } from '../router/types.mts'
import { TicketError } from '../ticket/types.mts'
import { DEFAULT_PI_SESSION_TIMEOUT_MS } from '@wrenyard/daemon/config/types'
import { handleTicket } from './ticket.mts'

const commands = ['status', 'drain', 'resume', 'tick']
const usage = `Usage: wrenyard router <${commands.join('|')}> [options]
       wrenyard router todo list [--project <project>] [--status <status>] [options]
  tick       Reap workers, verify deliveries and dispatch eligible tickets.
  status     Show the admission state, last heartbeat and active slots.
  drain      Stop picking up new tickets while active workers finish.
  resume     Resume picking up new tickets.
  todo list  List Router execution records, with optional --project and --status filters.

Tick options:
  --project <project>        Limit work to this project
  --model <model>            Worker model (defaults to models.worker / models.default in config.json)
  --reasoning-effort <level> Override the configured thinking effort
  --worker-timeout-ms <ms>   Deadline of each agent run and session (default ${DEFAULT_PI_SESSION_TIMEOUT_MS})
  --dry-run                  Preview dispatch into currently free slots
Common options:
  --workspace <dir>  --config <path>  --json  --help`

const text = { type: 'string' } as const
const flag = { type: 'boolean' } as const
const common = { workspace: text, config: text, json: flag }
const schedule = { project: text, model: text, 'reasoning-effort': text, 'worker-timeout-ms': text, 'dry-run': flag }

function integer(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) throw new TicketError('invalid_argument', `Invalid --${name} value '${value}'.`)
  return n
}

function printTick(result: TickResult, json: boolean, dryRun: boolean): void {
  if (json) { console.log(JSON.stringify(result)); return }
  if (result.skipped) { console.log(`Skipped (${result.skipped})`); return }
  console.log(`${dryRun ? 'Would dispatch' : 'Dispatched'} ${result.picked_up.join(', ') || 'none'}`)
  if (result.blocked?.length) console.log(`Blocked ${result.blocked.join(', ')}`)
  if (result.delivered?.length) console.log(`Delivered ${result.delivered.join(', ')}`)
}

export async function handleRouter(args: string[]): Promise<number> {
  if (args[0] === '--help' || args[0] === '-h' ||
    ((commands.includes(args[0]) || args[0] === 'todo') && (args.includes('--help') || args.includes('-h')))) {
    console.log(usage)
    return 0
  }
  if (args[0] === 'todo' && args[1] === 'list') return handleTicket(['runtime', ...args.slice(1)])
  try {
    const [command, ...rest] = args
    if (command === 'tick') {
      const { values } = parseArgs({ args: rest, options: { ...common, ...schedule } })
      const options: Partial<RouterOptions> = { project: values.project,
        ...(values.model === undefined ? {} : { model: values.model }),
        ...(values['reasoning-effort'] === undefined ? {} : { reasoningEffort: values['reasoning-effort'] }),
        ...(values['worker-timeout-ms'] === undefined ? {} : { workerTimeoutMs: integer(values['worker-timeout-ms'], 'worker-timeout-ms', DEFAULT_PI_SESSION_TIMEOUT_MS) }),
        dryRun: !!values['dry-run'] }
      printTick(await ticketRequest(values, 'router.tick', options), !!values.json, !!options.dryRun)
    } else if (command === 'drain' || command === 'resume') {
      const { values } = parseArgs({ args: rest, options: common })
      const result = await ticketRequest(values, `router.${command}`, {})
      console.log(values.json ? JSON.stringify(result) : `${result.draining ? 'Draining' : 'Accepting tickets'} | ${result.active} active${result.paused ? ` | ${result.paused} paused` : ''}`)
    } else if (command === 'status') {
      const { values } = parseArgs({ args: rest, options: common })
      const status = await ticketRequest(values, 'router.status', {})
      const { slots, controller, resources } = status
      if (values.json) console.log(JSON.stringify(status))
      else {
        const admission = status.draining ? 'draining' : controller.open ? 'accepting tickets' : `admission closed${controller.reason ? ` (${controller.reason})` : ''}`
        const lines = [`Heartbeat ${status.heartbeat ?? 'pending'} | ${status.active}/${status.limit} active (dynamic, ${controller.zone})${status.paused ? ` | ${status.paused} paused` : ''} | ${admission}`]
        const { machine, ledger, pools } = resources
        const print = (value: number | null, unit: string, digits = 0) => value === null ? 'pending' : `${value.toFixed(digits)}${unit}`
        const slope = machine.swapSlopeMBPerMin
        const swap = slope === null ? 'pending' : `${slope >= 0 ? '+' : ''}${slope.toFixed(0)}MB/min`
        lines.push(`mem ${print(machine.memUsedPct, '%')} | cpu ${print(machine.cpuBusyPct, '%')} | swap ${swap} | disk ${print(machine.diskFreeGB, 'GB', 1)} | bash ${pools.bash.active} running ${pools.bash.queued} queued${machine.stale ? ' | sample stale' : ''}`)
        const usage = ([label, weight]: [string, typeof ledger.daemon]) => `${label} ${print(weight.memMB, ' MiB')} / ${print(weight.cores, ' cores', 2)}`
        lines.push(`Wrenyard: ${usage(['daemon', ledger.daemon])} | ${usage(['pi-worker', ledger.piWorker])} | ${usage(['bot', ledger.bot])} | ${usage(['bash', ledger.bash])} | ${usage(['acceptance', ledger.specGate])} | state disk ${print(ledger.stateDiskMB, ' MiB')}`)
        lines.push(`Leases: pi-worker ${pools['pi-worker'].active} active, ${pools['pi-worker'].queued} queued`)
        lines.push(...slots.map(slot => `${slot.todo_id}  ${slot.ticket_key}  ${slot.project}${slot.paused ? '  paused' : ''}`))
        console.log(lines.join('\n'))
      }
    } else throw new TicketError('invalid_argument', usage)
    return 0
  } catch (error) {
    console.error(`${error instanceof TicketError ? error.code : 'invalid_argument'}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}
