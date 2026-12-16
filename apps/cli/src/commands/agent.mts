import { hostname } from 'node:os'
import { parseArgs } from 'node:util'
import { connectConfiguredWrenyardClient, isHelpRequest } from '../shared.mts'

const usage = 'Usage: wrenyard agent send <bot-id> <text> [--config path] [--json]'

export async function handleAgent(args: string[]): Promise<number> {
  if (isHelpRequest(args) || (args[0] === 'send' && isHelpRequest(args.slice(1)))) {
    console.log(usage)
    return 0
  }
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { config: { type: 'string' }, json: { type: 'boolean' } },
  })
  const [command, id, text] = positionals
  if (command !== 'send' || positionals.length !== 3 || !id.trim() || !text.trim()) throw new Error(usage)
  const client = await connectConfiguredWrenyardClient(values.config)
  try {
    const result = await client.agent.wake({ id, text, origin: { source: 'cli', device: hostname() } })
    console.log(values.json ? JSON.stringify(result) : `Queued message for ${id}`)
    return 0
  } finally {
    client.close()
  }
}
