import { writeFileSync } from 'node:fs'
import { BASH_TOKEN, BASH_URL, PI_SESSION_ENV } from '../../../../core/resources/managed-bash/gateway.mts'

/** Loaded by the host pi, which supplies the same tool implementation as its built-in bash. */
export function writeManagedBashExtension(path: string): void {
  writeFileSync(path, String.raw`
import { request } from 'node:http'
import { createBashTool } from '@earendil-works/pi-coding-agent'

const url = process.env.${BASH_URL}
const token = process.env.${BASH_TOKEN}
const sessionKeys = ${JSON.stringify(PI_SESSION_ENV)}

async function exec(callId, command, cwd, { onData, signal, timeout, env }) {
  if (signal?.aborted) throw new Error('aborted')
  const session = Object.fromEntries(sessionKeys.map(key => [key, env?.[key]]))
  const body = JSON.stringify({ callId, command, cwd, timeout, session })
  let req
  let exit
  const abort = () => req?.destroy(new Error('aborted'))
  try {
    const res = await new Promise((resolve, reject) => {
      req = request(url, { agent: false, method: 'POST', headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      } }, resolve)
      req.on('error', reject)
      signal?.addEventListener('abort', abort, { once: true })
      req.end(body)
    })
    res.setEncoding('utf8')
    if (res.statusCode !== 200) {
      let error = ''
      for await (const data of res) error += data
      throw new Error(error || 'Bash request failed (' + res.statusCode + ')')
    }
    let pending = ''
    for await (const data of res) {
      const lines = (pending + data).split('\n')
      pending = lines.pop()
      for (const line of lines) {
        const frame = JSON.parse(line)
        if (frame.t === 'o') onData(Buffer.from(frame.d, 'base64'))
        else if (frame.t === 'x' || frame.t === 'r') exit = frame
      }
    }
    if (!exit || pending) throw new Error('Bash connection closed before command completion')
  } catch (error) {
    // A complete timeout frame is final even if the response closes early.
    if (!exit?.timeout) {
      if (signal?.aborted) throw new Error('aborted')
      throw error
    }
  } finally {
    signal?.removeEventListener('abort', abort)
  }
  if (exit.t === 'r') return { exitCode: exit.result.structuredContent.exit_code, replay: exit.result }
  if (exit.timeout) throw new Error('timeout:' + timeout)
  return { exitCode: exit.code }
}

export default function (pi) {
  const cwd = process.cwd()
  const bash = createBashTool(cwd)
  pi.registerTool({
    ...bash,
    parameters: {
      ...bash.parameters,
      properties: {
        ...bash.parameters.properties,
        summary: { type: 'string', description: 'Describe the command’s purpose in 2–8 English words or 3–12 Chinese characters.' },
      },
    },
    async execute(id, { summary, ...params }, signal, onUpdate, ctx) {
      let replay
      const tool = createBashTool(cwd, { operations: { async exec(command, cwd, options) {
        const result = await exec(id, command, cwd, options)
        replay = result.replay
        return result
      } } })
      // Pi's native tool emits an empty initial update before calling exec.
      const update = onUpdate && (result => { if (result.content.length) onUpdate(result) })
      const result = await tool.execute(id, params, signal, update, ctx)
      return replay ?? result
    },
  })
}
`, { mode: 0o600 })
}
