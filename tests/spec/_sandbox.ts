import { spawn, execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo, Server } from 'node:net'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WrenyardIpcClient, type WrenyardIpcRequestOptions } from '../../packages/control/src/index.ts'

const cliEntry = fileURLToPath(new URL('../../bin/wrenyard.mjs', import.meta.url))
const cliSource = fileURLToPath(new URL('../../apps/cli/src/index.mts', import.meta.url))

export async function listen(server: Server, port = 0) {
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}
export function closeServer(server: Server) {
  return new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
}

export class Sandbox {
  readonly root = mkdtempSync(join(tmpdir(), 'wrenyard-spec-'))
  readonly workspace = join(this.root, 'workspace')
  readonly socket = process.platform === 'win32' ? `\\\\.\\pipe\\wy-${randomUUID()}` : join('/tmp', `wy-${randomUUID()}.sock`)
  readonly config = join(this.root, 'config', 'config.json')
  readonly env = {
    HOME: this.root, USERPROFILE: this.root, PATH: [this.root, process.env.PATH].join(delimiter),
    PI_CODING_AGENT_DIR: join(this.root, '.pi', 'agent'), WRENYARD_PI_BIN: undefined as string | undefined, WRENYARD_WEB_PORT: '0',
    WRENYARD_CONFIG_HOME: join(this.root, 'config'), WRENYARD_STATE_HOME: join(this.root, 'state'), WRENYARD_CONFIG: this.config,
  }
  private process?: ReturnType<typeof spawn>
  private closed?: Promise<void>
  private log = ''
  private server = createServer(async (req, res) => {
    const model = 'codex/gpt-6.2-astra'
    if (req.url === '/v1/chat/completions') {
      let body = ''
      for await (const chunk of req) body += chunk
      const request = JSON.parse(body)
      const tools: string[] = (request.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)
      const reply = tools.includes('reply') ? { name: 'reply', args: { text: 'Done.' } } : undefined
      const delta = reply ? { tool_calls: [{ index: 0, id: randomUUID(), type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.args) } }] } : { content: 'Done.' }
      const event = { choices: [{ index: 0, delta, finish_reason: reply ? 'tool_calls' : 'stop' }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)
      return
    }
    const routes: Record<string, unknown> = {
      '/v1/models': { data: [{ id: model, name: 'Astra', context_window: 1000000, max_output_tokens: 128000,
        native_endpoints: ['/v1/responses'], reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'] }] },
      '/v1/responses': { id: 'response', model, status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }] },
    }
    const body = routes[req.url ?? '']
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  })
  endpoint = { url: '', token: 'test' }
  async init(extra: Record<string, unknown> = {}, options: { realPi?: boolean; piFixture?: URL } = {}) {
    if (options.realPi && !process.env.WRENYARD_V2_PI_MODELS) throw new Error('Live Pi requires WRENYARD_V2_PI_MODELS.')
    mkdirSync(this.env.WRENYARD_CONFIG_HOME)
    mkdirSync(this.workspace)
    if (!options.realPi) {
      const executable = join(this.root, 'pi')
      copyFileSync(options.piFixture ?? new URL('./fixtures/pi.cjs', import.meta.url), executable)
      chmodSync(executable, 0o700)
      this.env.WRENYARD_PI_BIN = executable
      this.endpoint.url = `http://127.0.0.1:${await listen(this.server)}/v1`
    }
    this.configure(extra)
  }
  configure(extra: Record<string, unknown>) {
    writeFileSync(this.config, JSON.stringify({ service: { ipc: { path: this.socket } }, workspace: { root: this.workspace }, endpoint: this.endpoint, ...extra }))
  }
  cli(...args: string[]) {
    return new Promise<{ code: number, stdout: string, stderr: string }>((resolve, reject) => {
      execFile(process.execPath, [cliEntry, ...args], { env: this.env, timeout: 40_000 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error)
        else resolve({ code: Number(error?.code ?? 0), stdout, stderr })
      })
    })
  }
  async json(...args: string[]) {
    const result = await this.cli(...args, '--config', this.config, '--json')
    if (result.code !== 0) throw new Error(`${args.join(' ')} exited ${result.code}\n${result.stdout}\n${result.stderr}`)
    return JSON.parse(result.stdout)
  }
  async rpc<T>(method: string, params: unknown = {}, options?: WrenyardIpcRequestOptions) {
    const client = new WrenyardIpcClient({ path: this.socket })
    try { return await client.request<T>(method, params, options) } finally { client.close() }
  }
  async start(daemonCommand?: string[], { waitForReady = false } = {}) {
    // The source launcher uses a subprocess, so start the entrypoint directly when waiting for its IPC message.
    const command = daemonCommand ?? (waitForReady ? ['--import', 'tsx', cliSource, 'daemon', 'run'] : [cliEntry, 'daemon', 'run'])
    const child = spawn(process.execPath, [...command, '--config', this.config], {
      env: this.env, detached: true, stdio: ['ignore', 'pipe', 'pipe', ...(waitForReady ? ['ipc' as const] : [])],
    })
    this.process = child
    this.closed = new Promise(resolve => child.once('close', () => resolve()))
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', chunk => { this.log = (this.log + chunk).slice(-8000) })
    if (waitForReady) {
      const wait = new AbortController()
      try {
        const signal = AbortSignal.any([wait.signal, AbortSignal.timeout(25_000)])
        const [message] = await Promise.race([once(child, 'message', { signal }), this.closed.then(() => [])])
        if (message !== 'ready') throw new Error('Daemon exited before sending ready')
      } catch (cause) {
        throw new Error(`Daemon failed to become ready\n${this.log}`, { cause })
      } finally {
        wait.abort()
      }
      return
    }
    const deadline = Date.now() + 25_000
    while (!existsSync(this.socket)) {
      if (child.exitCode !== null || child.signalCode || Date.now() >= deadline) throw new Error(`Daemon failed to become ready\n${this.log}`)
      await delay(50)
    }
    await this.rpc('daemon.status')
  }
  piRecords(): { argv: string[] }[] {
    return readFileSync(join(this.root, 'pi.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  }
  async dispose() {
    const child = this.process
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        try {
          const result = await this.cli('daemon', 'stop', '--config', this.config, '--force')
          if (result.code !== 0) throw new Error(result.stderr)
          await Promise.race([this.closed, delay(5000, undefined, { ref: false })])
        } finally {
          if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL')
          await this.closed
        }
      }
    } finally {
      if (this.server.listening) await closeServer(this.server)
      if (process.platform !== 'win32') rmSync(this.socket, { force: true })
      rmSync(this.root, { recursive: true, force: true })
    }
  }
}
