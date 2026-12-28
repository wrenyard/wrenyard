/**
 * The ACP execution layer end to end across real process boundaries: a daemon process, a mock ACP agent launched as a
 * real child process over stdio, and the hosted Web App in a headless Chrome. A Worker session runs through the ACP
 * driver, streams into the live transcript card, is interrupted, replays its normalized log from `events.jsonl`, shows
 * its tool-call count, and resumes the same session through `session/load`.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { WrenyardIpcClient } from '@wrenyard/control'
import { expect, it, vi } from 'vitest'
import { createTicketDaemon } from '../../cli/tests/ticket-daemon.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const WEB_DIST_INDEX = join(REPO_ROOT, 'apps', 'web', 'dist', 'index.html')
const MOCK_AGENT = fileURLToPath(new URL('../../../packages/agent/client-acp/tests/mock-acp-agent.mts', import.meta.url))
const TSX = realpathSync(fileURLToPath(new URL('../../../node_modules/tsx/dist/esm/index.mjs', import.meta.url)))
const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  join(homedir(), 'Library/Caches/ms-playwright/chromium-1208/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
].find(path => existsSync(path))
const EVIDENCE_DIR = process.env.WRENYARD_EVIDENCE_DIR ?? join(tmpdir(), 'evidence')
const WEB_PORT = 47_899
const DEBUG_PORT = 47_898

interface Session { sessionId: string; kind: string; status: string; toolCalls?: number; model?: string }
interface TranscriptPage { events: Record<string, unknown>[] }

/** A bare origin, a checkout that tracks it and a workspace that registers the `demo` project on this host. */
function sampleProject(root: string): void {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', ...args], { cwd, stdio: 'ignore' })
  const origin = join(root, 'origin.git')
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  git(project, 'init', '-q', '--template=', '-b', 'main')
  writeFileSync(join(project, 'README.md'), '# Demo project\n')
  mkdirSync(join(project, 'notes'))
  writeFileSync(join(project, 'notes', 'README.md'), '# Notes\n')
  git(project, 'add', '-A'); git(project, 'commit', '-q', '-m', 'chore: seed demo project')
  git(root, 'clone', '-q', '--bare', '--template=', project, origin)
  git(project, 'remote', 'add', '-f', 'origin', origin)
  git(project, 'branch', '--set-upstream-to', 'origin/main')
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, 'projects', 'demo'), { recursive: true })
  writeFileSync(join(workspace, 'projects', 'demo', 'demo.fmproj'), [
    'name: demo', 'description: Demo project', 'git:', `  remote: ${JSON.stringify(origin)}`, '  default_branch: main',
    'hosts:', `  ${JSON.stringify(hostname())}: ${JSON.stringify(project)}`,
    'delivery: {"checks":[{"command":"git diff --quiet origin/main","name":"单元测试"}]}', '',
  ].join('\n'))
}

/** One Chrome DevTools Protocol page: navigate, evaluate and screenshot. */
async function openPage(url: string) {
  // Chrome starts asynchronously: wait for its DevTools endpoint before asking it for a page.
  await expect.poll(async () => { try { return (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`)).ok } catch { return false } }, { timeout: 15_000, interval: 100 }).toBe(true)
  const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json() as { type: string; webSocketDebuggerUrl: string }[]
  const page = targets.find(target => target.type === 'page')!
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  let next = 0
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>()
  socket.onmessage = event => {
    const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string } }
    if (message.id === undefined) return
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    if (message.error) waiter.reject(new Error(message.error.message)); else waiter.resolve(message.result)
  }
  const send = <T = unknown>(method: string, params: object = {}): Promise<T> => new Promise((resolve, reject) => {
    const id = ++next
    pending.set(id, { resolve: value => resolve(value as T), reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url })
  const evaluate = async <T = unknown>(expression: string): Promise<T> => {
    const result = await send<{ result: { type: string; value?: unknown; description?: string }; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(`page error: ${result.exceptionDetails.text} ${JSON.stringify(result.exceptionDetails.exception?.description ?? '')}`)
    return (result.result.value ?? result.result.description) as T
  }
  const text = () => evaluate<string>('document.body.innerText')
  const screenshot = async (name: string): Promise<string> => {
    const result = await send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
    const file = join(EVIDENCE_DIR, name)
    writeFileSync(file, Buffer.from(result.data, 'base64'))
    return file
  }
  const waitFor = async (predicate: string, label: string, timeoutMs = 20_000): Promise<void> => {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (await evaluate<boolean>(predicate)) return
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    throw new Error(`timed out waiting for ${label}; page: ${(await text()).slice(0, 600)}`)
  }
  const click = (expression: string) => evaluate(`(${expression})?.click(), true`)
  return { evaluate, text, screenshot, waitFor, click, close: () => socket.close() }
}

it('runs a Worker session through the ACP driver: live card, replay, tool-call summary and session/load resume', async () => {
  if (!CHROME) throw new Error('no Chrome for the e2e run')
  if (!existsSync(WEB_DIST_INDEX)) {
    execFileSync('pnpm', ['--filter', '@wrenyard/web', 'run', 'build:web'], { cwd: REPO_ROOT, stdio: 'inherit', shell: process.platform === 'win32' })
  }
  vi.stubEnv('WRENYARD_E2E_WEB_PORT', String(WEB_PORT))
  const daemon = createTicketDaemon()
  const { root, state, socket } = daemon
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  sampleProject(root)
  const agentLog = join(root, 'mock-agent.log')
  writeFileSync(agentLog, '')
  await daemon.start(
    { default: { model: 'pi:example/worker' }, worker: { model: 'mock:stream' }, reviewer: { model: 'mock:stream' } }, 2,
    { pauseGraceMs: 1_000 },
    // The custom ACP client the `mock:` prefix resolves to; the daemon launches it as a real child process. The
    // device is named as the tickets it owns name it, so the Web App sees their owner online.
    { envName: hostname().replace(/\.local$/, ''), acp: { clients: { mock: { command: process.execPath, args: ['--import', TSX, MOCK_AGENT], displayName: 'Mock ACP Agent' } } } },
    { WRENYARD_MOCK_AGENT_LOG: agentLog, WRENYARD_MOCK_AGENT_STATE: join(root, 'mock-agent-state.json') },
  )
  const log = (): Record<string, unknown>[] => readFileSync(agentLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
  const methods = () => log().map(entry => entry.method as string)

  const ipc = new WrenyardIpcClient({ path: socket })
  const rpc = <T>(method: string, params: object): Promise<T> => ipc.request<T>(method, params)
  const list = async () => rpc<Session[]>('ticket.session.list', { key: 'WY-1' })
  const session = async (id: string) => (await list()).find(entry => entry.sessionId === id)!

  const chrome = spawn(CHROME!, ['--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${join(root, 'chrome-profile')}`, '--no-first-run',
    '--no-default-browser-check', '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' })
  try {
    const created = await rpc<{ key: string }>('ticket.create', { title: 'Add a delivery note', project: 'demo', prefix: 'WY', type: 'task', status: 'todo', actor: 'e2e',
      spec_tests: [{ feature: 'Note', rule: 'exists', example: 'file exists', kind: 'example', status: 'pending', command: 'test -f notes/README.md' }] })
    expect(created.key).toBe('WY-1')
    await expect.poll(async () => (await fetch(`http://127.0.0.1:${WEB_PORT}/api/health`)).json() as Promise<{ ok: boolean }>, { timeout: 20_000 }).toMatchObject({ ok: true })
    await rpc('ticket.transition', { key: created.key, to: 'in_progress', actor: 'e2e' })
    const worktree = await rpc<{ worktree_id: string; path: string }>('project.worktree.create', { project: 'demo' })
    await rpc('ticket.update', { key: created.key, actor: 'e2e', worktree_id: worktree.worktree_id })

    // 1. A Worker session on a canonical `<client>:<model>` id: the daemon routes it to the ACP driver and launches the client.
    const started = await rpc<Session>('ticket.session.start', { key: created.key, message: 'Add the delivery note', role: 'worker' })
    expect(started.status).toBe('running')
    await expect.poll(() => methods().includes('session/prompt'), { timeout: 20_000 }).toBe(true)
    // The agent is launched in the ticket's worktree with the internal model behind the prefix.
    // (Startup discovery probes the client too, in the daemon's own cwd, without a model: the run is the last opening.)
    expect(log().filter(entry => entry.method === 'session/new').at(-1)).toMatchObject({ cwd: worktree.path, model: 'stream' })

    // 2. The live run card in the Web App: the ticket's sessions tab lists the session as running and its transcript streams.
    const page = await openPage(`http://127.0.0.1:${WEB_PORT}/`)
    await page.waitFor('document.body.innerText.includes("WY-1")', 'the board listing the ticket')
    await page.click('[...document.querySelectorAll("a,button")].find(node => node.textContent?.includes("WY-1"))')
    // The wide layout lists the sessions in the right-hand inspector; open the first one to show its live transcript.
    await page.waitFor('!!document.querySelector("[data-session-id]")', 'the session list')
    await page.click('document.querySelector("[data-session-id] button")')
    await page.waitFor('/Implemented|notes\\/README|Looking/.test(document.body.innerText)', 'the streaming transcript', 30_000)
    const live = await page.screenshot('e1-acp-live-card.png')
    expect(await page.evaluate('!!document.querySelector("[data-session-running]") || /Implemented|notes/.test(document.body.innerText)')).toBe(true)

    // 3. Interrupt the run through the product's own control; the daemon settles the session.
    const current = await session(started.sessionId)
    if (current.status === 'running') await rpc<Session>('ticket.session.interrupt', { key: created.key, sessionId: started.sessionId })
    await expect.poll(async () => (await session(started.sessionId))?.status, { timeout: 20_000 }).not.toBe('running')

    // 4. Replay: reopened after the interrupt, the transcript is the normalized log of events.jsonl with the thought,
    //    the tool call and the answer; the session list counts the tool call from the same log (no pi session file exists).
    const summary = await session(started.sessionId)
    expect(summary.toolCalls).toBeGreaterThanOrEqual(1)
    expect(summary.model).toBe('mock:stream')
    // Leave the transcript for the ticket, whose session list counts the tool calls of the ended run.
    await page.click('[...document.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "返回")')
    await page.waitFor(
      `(() => {
        if (document.body.innerText.includes("回到底部")) return false
        const badge = document.querySelector('[data-session-id] [data-slot="session-tool-calls"]')
        if (!badge) return false
        return badge.getAttribute("aria-label") === ${JSON.stringify(`${summary.toolCalls} 次工具调用`)}
          && (badge.textContent ?? "").trim() === ${JSON.stringify(String(summary.toolCalls))}
      })()`,
      'the tool-call summary in the session list',
    )
    const summaryShot = await page.screenshot('e1-acp-tool-call-summary.png')
    // Reopen the ended session: what it shows is replayed from events.jsonl, not from a live stream.
    await page.click('document.querySelector("[data-session-id] button")')
    await page.waitFor('/已完成|未完成/.test(document.body.innerText) && document.body.innerText.includes("committed the change")', 'the replayed transcript', 20_000)
    const replay = await page.screenshot('e1-acp-replay.png')
    const transcript = await rpc<TranscriptPage>('ticket.session.events', { key: created.key, sessionId: started.sessionId, view: 'transcript', direction: 'forward', limit: 500 })
    const types = transcript.events.map(event => event.type as string)
    expect(types).toContain('tool_execution_start')
    expect(types).toContain('tool_execution_end')
    // The session directory is keyed by a hash of the session id; its events log is the one this run wrote.
    const eventsFile = (await promisify(execFile)('find', [join(state, 'ticket-sessions'), '-name', 'events.jsonl'])).stdout.trim().split('\n').at(-1)!
    expect(eventsFile).toContain('WY-1')
    const lines = readFileSync(eventsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(lines.some(line => line.type === 'tool.started')).toBe(true)
    expect(lines.some(line => line.type === 'thinking.delta')).toBe(true)

    // 6. Resume: a second turn on the same session loads it through session/load, never through session/new.
    const loadsBefore = methods().filter(method => method === 'session/load').length
    const newBefore = methods().filter(method => method === 'session/new').length
    const resumed = await rpc<Session>('ticket.session.send', { key: created.key, sessionId: started.sessionId, message: 'Continue: commit the note' })
    expect(resumed.status).toBe('running')
    await expect.poll(() => methods().filter(method => method === 'session/load').length, { timeout: 20_000 }).toBe(loadsBefore + 1)
    expect(methods().filter(method => method === 'session/new')).toHaveLength(newBefore)
    await expect.poll(async () => (await session(started.sessionId))?.status, { timeout: 30_000 }).toBe('completed')
    // The transcript stayed open: the live stream appends the resumed turn to the first one in the same session log.
    await page.waitFor('document.body.innerText.includes("Resumed the same session")', 'the resumed turn in the transcript', 30_000)
    const resumeShot = await page.screenshot('e1-acp-session-load-resume.png')
    page.close()

    // The result the daemon kept names the ACP driver and opaque session handle; no role or pi_session_file leak out.
    const result = JSON.parse(readFileSync(join(dirname(eventsFile), 'result.json'), 'utf8')) as Record<string, unknown>
    expect(result).toMatchObject({ driver: 'acp', model: 'mock:stream', exit_code: 0, events_log: eventsFile })
    expect(result).not.toHaveProperty('role')
    expect(result).not.toHaveProperty('pi_session_file')
    expect(typeof result.session_handle).toBe('string')
    expect(existsSync(join(dirname(eventsFile), `${started.sessionId}.jsonl`))).toBe(false)
    console.log(JSON.stringify({ live, replay, summaryShot, resumeShot, agentLog: log().map(entry => entry.method) }))
  } finally {
    chrome.kill()
    ipc.close()
  }
}, 240_000)
