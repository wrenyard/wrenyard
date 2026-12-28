import { spawn, execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { installFakePi } from '../../apps/daemon/tests/fake-pi.ts'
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
  readonly socket = process.platform === 'win32' ? `\\\\.\\pipe\\wy-${randomUUID()}` : join(tmpdir(), `wy-${randomUUID().slice(0, 12)}.sock`)
  readonly config = join(this.root, 'config', 'config.json')
  readonly env = {
    HOME: this.root, USERPROFILE: this.root, PATH: [this.root, process.env.PATH].join(delimiter),
    TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir(),
    FAKE_PI_TRACE: join(this.root, 'pi.jsonl'), FAKE_PI_LIST_MODELS: 'all', FAKE_PI_SESSIONS: '1',
    PI_CODING_AGENT_DIR: join(this.root, '.pi', 'agent'), WRENYARD_PI_BIN: join(this.root, 'pi'), WRENYARD_WEB_PORT: '0',
    WRENYARD_CONFIG_HOME: join(this.root, 'config'), WRENYARD_STATE_HOME: join(this.root, 'state'), WRENYARD_CONFIG: this.config,
  }
  private process?: ReturnType<typeof spawn>
  private closed?: Promise<void>
  private log = ''
  async init(extra: Record<string, unknown> = {}, { piFixture }: { piFixture?: URL } = {}) {
    mkdirSync(this.env.WRENYARD_CONFIG_HOME)
    mkdirSync(this.workspace)
    if (piFixture) {
      copyFileSync(piFixture, this.env.WRENYARD_PI_BIN)
      chmodSync(this.env.WRENYARD_PI_BIN, 0o700)
    } else installFakePi(this.root)
    this.configure(extra)
  }
  configure(extra: Record<string, unknown>) {
    writeFileSync(this.config, JSON.stringify({ service: { ipc: { path: this.socket } }, workspace: { root: this.workspace }, ...extra }))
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
  async start(daemonCommand?: string[], { waitForReady = false, env = this.env }: { waitForReady?: boolean; env?: NodeJS.ProcessEnv } = {}) {
    // The source launcher uses a subprocess, so start the entrypoint directly when waiting for its IPC message.
    const command = daemonCommand ?? (waitForReady ? ['--import', 'tsx', cliSource, 'daemon', 'run'] : [cliEntry, 'daemon', 'run'])
    const child = spawn(process.execPath, [...command, '--config', this.config], {
      env, detached: true, stdio: ['ignore', 'pipe', 'pipe', ...(waitForReady ? ['ipc' as const] : [])],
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
  piRecords(): { argv: string[]; agentDir: string; gatewayToken: boolean }[] {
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
      if (process.platform !== 'win32') rmSync(this.socket, { force: true })
      rmSync(this.root, { recursive: true, force: true })
    }
  }
}
