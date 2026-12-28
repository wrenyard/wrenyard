import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Scripted stand-in for the pi executable: the model adapter is the only
 * nondeterministic boundary, so the launcher, the process group and the files
 * under test stay real. The `--model` value selects the scenario:
 *
 * - `ok/*`            session, streamed assistant text, clean exit 0
 * - `think/*`         session, several thinking deltas, streamed assistant text, clean exit 0
 * - `fail-early/*`    error record without any assistant output, exit 1
 * - `fail-late/*`     assistant text first, then an error, exit 1
 * - `hang/*`          session record, a grandchild in the same group, never exits
 * - `slow-output/*`   assistant text, a grandchild, then never exits
 * - `scripted/*`      the records of each line appended to `FAKE_PI_SCRIPT`, until a line says `exit`
 *
 * `--list-models` uses `FAKE_PI_LIST_MODELS` (`oauth` by default, `magpie`, `all` or `empty`).
 * Every invocation appends its argv to `FAKE_PI_ARGV_LOG`; `hang` and
 * `slow-output` write the grandchild pid to `FAKE_PI_CHILD_PID`. With
 * `FAKE_PI_SESSIONS` set, it also keeps, like pi, a `version: 3` session file
 * where it is told to (`--session-dir`, `PI_CODING_AGENT_SESSION_DIR` or under
 * `PI_CODING_AGENT_DIR`), never in the real home directory, and stores each
 * message as it completes. The scripted scenario stores nothing: its fixture
 * owns the session file.
 */
const SCRIPT = [
  "const { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs')",
  "const { spawn } = require('node:child_process')",
  "const { join } = require('node:path')",
  'const argv = process.argv.slice(2)',
  "if (process.env.FAKE_PI_ARGV_LOG) appendFileSync(process.env.FAKE_PI_ARGV_LOG, JSON.stringify(argv) + '\\n')",
  "if (process.env.FAKE_PI_TRACE) appendFileSync(process.env.FAKE_PI_TRACE, JSON.stringify({ argv, agentDir: process.env.PI_CODING_AGENT_DIR, gatewayToken: Object.hasOwn(process.env, 'WRENYARD_GATEWAY_TOKEN') }) + '\\n')",
  "if (argv[0] === '--version') { console.log('1.0.0'); process.exit(0) }",
  "if (argv[0] === '--list-models') {",
  '  const mode = process.env.FAKE_PI_LIST_MODELS',
  "  if (mode === 'empty') console.log('No models available. Please log in.')",
  '  else {',
  "    console.log('provider  model  context  max-out  thinking  images')",
  "    if (mode === 'magpie' || mode === 'all') {",
  "      console.log('magpie  group/worker  200K  32K  yes  yes')",
  "      console.log('magpie  group/reviewer  128K  16K  yes  no')",
  '    }',
  "    if (mode !== 'magpie') {",
  "      console.log('openai-codex  gpt-6.2-sol  200K  32K  yes  yes')",
  "      console.log('google-ai-ultra  gemini-pro  1M  64K  yes  yes')",
  '    }',
  '  }',
  '  process.exit(0)',
  '}',
  "const model = argv.includes('--model') ? argv[argv.indexOf('--model') + 1] : 'pi-default'",
  "const scenario = model.split('/')[0]",
  "const resume = argv.includes('--session') ? argv[argv.indexOf('--session') + 1] : undefined",
  "const sessionId = resume || 'pi-session-' + scenario + '-' + process.pid",
  "const sessionDir = !process.env.FAKE_PI_SESSIONS ? undefined : argv.includes('--session-dir') ? argv[argv.indexOf('--session-dir') + 1] : process.env.PI_CODING_AGENT_SESSION_DIR ||",
  "  (process.env.PI_CODING_AGENT_DIR ? join(process.env.PI_CODING_AGENT_DIR, 'sessions', '--' + process.cwd().replace(/^[/\\\\:]+/, '').replace(/[/\\\\:]/g, '-') + '--') : undefined)",
  'let sessionFile, parentId = null, stored = 0',
  '// Like pi, a stored message is stamped with its time, as the message the run completes may not be.',
  'function store(message) {',
  "  const entry = { type: 'message', id: 'm' + ++stored, parentId, timestamp: new Date().toISOString(), message: { timestamp: Date.now(), ...message } }",
  '  parentId = entry.id',
  "  appendFileSync(sessionFile, JSON.stringify(entry) + '\\n')",
  '}',
  '// A directory the fake cannot write is no reason to change what the model does.',
  'function keep(toStore) {',
  '  try { toStore() } catch (error) {',
  '    sessionFile = undefined',
  "    process.stderr.write('fake pi: could not keep a session file: ' + error + '\\n')",
  '  }',
  '}',
  'function keepSession() {',
  "  const existing = resume && existsSync(sessionDir) ? readdirSync(sessionDir).filter(name => name.endsWith('_' + resume + '.jsonl')).sort().at(-1) : undefined",
  "  sessionFile = join(sessionDir, existing || new Date().toISOString().replace(/[:.]/g, '-') + '_' + sessionId + '.jsonl')",
  '  if (!existing) {',
  '    mkdirSync(sessionDir, { recursive: true })',
  "    writeFileSync(sessionFile, JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() }) + '\\n')",
  '  }',
  "  store({ role: 'user', content: [{ type: 'text', text: argv.at(-1) }], timestamp: Date.now() })",
  '}',
  "if (sessionDir && scenario !== 'scripted') keep(keepSession)",
  "const emit = (record) => {",
  "  process.stdout.write(JSON.stringify(record) + '\\n')",
  "  if (sessionFile && record.type === 'message_end' && record.message && record.message.role !== 'system') keep(() => store(record.message))",
  '}',
  "const text = (value) => ({ role: 'assistant', content: [{ type: 'text', text: value }] })",
  'const spawnGrandchild = () => {',
  "  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
  "  if (process.env.FAKE_PI_CHILD_PID) writeFileSync(process.env.FAKE_PI_CHILD_PID, String(child.pid))",
  '}',
  "emit({ type: 'session', id: sessionId, version: 3, cwd: process.cwd(), scope: process.env.WRENYARD_SCOPE })",
  "emit({ type: 'agent_start' })",
  "if (['ok', 'pi-default', 'openai-codex', 'google-ai-ultra', 'magpie', 'group'].includes(scenario)) {",
  "  emit({ type: 'message_update', message: text('hel') })",
  "  emit({ type: 'message_end', message: { ...text('hello from ' + model), stopReason: 'stop' } })",
  "  emit({ type: 'agent_end', messages: [] })",
  '  process.exit(0)',
  "} else if (scenario === 'think') {",
  "  for (const delta of ['Read the request. ', 'List the facts. ', 'Draft the reply. '])",
  "    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta } })",
  "  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello from ' + model } })",
  "  emit({ type: 'message_end', message: { ...text('hello from ' + model), stopReason: 'stop' } })",
  "  emit({ type: 'agent_end', messages: [] })",
  '  process.exit(0)',
  "} else if (scenario === 'fail-early') {",
  "  emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'invalid request for ' + model } })",
  "  emit({ type: 'agent_end', messages: [] })",
  "  process.stderr.write('fake pi: request failure\\n')",
  '  process.exit(1)',
  "} else if (scenario === 'fail-late') {",
  "  emit({ type: 'message_update', message: text('partial answer') })",
  "  emit({ type: 'error', message: 'stream interrupted' })",
  '  process.exit(1)',
  "} else if (scenario === 'hang') {",
  '  spawnGrandchild()',
  '  setInterval(() => {}, 1000)',
  "} else if (scenario === 'slow-output') {",
  "  emit({ type: 'message_update', message: text('working on it') })",
  '  spawnGrandchild()',
  '  setInterval(() => {}, 1000)',
  "} else if (scenario === 'scripted') {",
  '  let position = 0',
  '  const pump = () => {',
  '    let source = ""',
  "    try { source = readFileSync(process.env.FAKE_PI_SCRIPT, 'utf8') } catch { /* The fixture has written nothing yet. */ }",
  "    const unread = source.slice(position)",
  "    const lines = unread.split('\\n')",
  '    if (lines.length < 2) return',
  "    position += unread.length - lines.at(-1).length",
  '    for (const line of lines.slice(0, -1)) {',
  '      if (!line.trim()) continue',
  '      const step = JSON.parse(line)',
  "      if ('exit' in step) process.exit(step.exit)",
  '      emit(step.emit)',
  '    }',
  '  }',
  '  pump()',
  '  setInterval(pump, 10)',
  '} else {',
  "  process.stderr.write('fake pi: unknown scenario ' + scenario + '\\n')",
  '  process.exit(2)',
  '}',
].join('\n')

/** Write an executable fake `pi` into `dir` and return its absolute path. */
export function installFakePi(dir: string): string {
  const path = join(dir, 'pi')
  writeFileSync(path, `#!${process.execPath}\n${SCRIPT}\n`)
  chmodSync(path, 0o755)
  return path
}

/** True while a process (or process group, for a negative id) exists. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Poll until `check` holds or the deadline passes. */
export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return check()
}
