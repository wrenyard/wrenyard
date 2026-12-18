import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { inspectPi } from '@wrenyard/client-pi'
import { loadWrenyardServiceConfig, loadWrenyardConfigData, updateWrenyardConfigData } from '@wrenyard/daemon/config'
import { runGitSync } from '@wrenyard/daemon/core/vcs/git'
import { isHelpRequest, resolveConfigPath } from '../shared.mts'

export const INIT_USAGE = 'wrenyard init [--workspace dir] [--endpoint-url url|preset] [--model id] [--yes] [--config path] [--json]'

const presets = {
  OpenRouter: 'https://openrouter.ai/api/v1',
  OpenAI: 'https://api.openai.com/v1',
  Anthropic: 'https://api.anthropic.com/v1',
  Ollama: 'http://localhost:11434/v1',
}

export async function checkPrerequisites(node = process.versions.node) {
  const [major, minor] = node.split('.').map(Number)
  const git = runGitSync(process.cwd(), ['--version'])
  const installation = await inspectPi().then(result => result.installation).catch(() => undefined)
  const pi = installation?.state === 'installed' ? installation.version : undefined
  const missing = []
  if (major < 24 || (major === 24 && minor < 19)) missing.push(`Node.js >= 24.19 required (found ${node}). Run nvm install 24`)
  if (git.code !== 0 || !git.stdout.trim()) {
    const install = process.platform === 'win32' ? 'winget install Git.Git' : process.platform === 'darwin' ? 'brew install git' : 'sudo apt install git'
    missing.push(`Git unavailable. Run ${install}`)
  }
  if (!pi) missing.push('Pi unavailable. Run npm install -g @earendil-works/pi-coding-agent or set WRENYARD_PI_BIN')
  if (missing.length) throw new Error(missing.join('\n'))
  return { node, git: git.stdout.trim(), pi }
}

async function ask(label: string, fallback = '', secret = false): Promise<string> {
  process.stderr.write(`${label}${fallback ? ` [${fallback}]` : ''}: `)
  const output = secret ? new Writable({ write(_chunk, _encoding, done) { done() } }) : process.stderr
  const lines = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 })
  try {
    for await (const line of lines) return line.trim() || fallback
    throw new Error('Initialization cancelled.')
  } finally {
    lines.close()
    if (secret) process.stderr.write('\n')
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
}

function endpointUrl(input: string): string {
  const preset = Object.entries(presets).find(([name]) => name.toLowerCase() === input.toLowerCase())
  const url = preset?.[1] ?? input.trim().replace(/\/+$/u, '')
  const parsed = URL.canParse(url) ? new URL(url) : undefined
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Provide an HTTPS base URL (or HTTP on localhost) without credentials, query or fragment via --endpoint-url.')
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error('Remote model endpoints must use HTTPS; HTTP is only allowed for localhost.')
  }
  return url
}

async function probeModels(url: string, token: string): Promise<string[]> {
  const headers: Record<string, string> = url === presets.Anthropic
    ? { 'x-api-key': token, 'anthropic-version': '2023-06-01' }
    : { Authorization: `Bearer ${token}` }
  const response = await fetch(`${url}/models`, { headers, redirect: 'error', signal: AbortSignal.timeout(5_000) })
    .catch(() => { throw new Error('Cannot reach /models. Check --endpoint-url and network connectivity.') })
  if (!response.ok) throw new Error(`/models returned HTTP ${response.status}. Check --endpoint-url and API key (WRENYARD_ENDPOINT_TOKEN).`)
  const body = await response.json().catch(() => null)
  const entries = body?.data ?? body?.models
  const ids: string[] = []
  const seen = new Set<string>()
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      const id = entry?.id ?? entry?.slug
      if (typeof id !== 'string') continue
      const trimmed = id.trim()
      if (!trimmed || seen.has(trimmed) || (token && trimmed.includes(token))) continue
      seen.add(trimmed)
      ids.push(trimmed)
    }
  }
  if (!ids.length) throw new Error('No models found. Check the /models response or install a model on the server.')
  return ids
}

function initializeWorkspace(root: string): void {
  for (const dir of ['projects', 'docs', 'tickets']) mkdirSync(join(root, dir), { recursive: true })
  for (const [file, text] of Object.entries({
    'AGENTS.md': '# Workspace instructions\n\nFollow the project instructions in projects/<name>/AGENTS.md.\n',
    'MEMORY.md': '# Workspace memory\n\nRecord shared decisions and links to project notes here.\n',
  })) {
    const path = join(root, file)
    if (!existsSync(path)) writeFileSync(path, text, { flag: 'wx' })
  }
}

export async function handleInit(args: string[]): Promise<number> {
  if (isHelpRequest(args)) {
    console.log(`Usage: ${INIT_USAGE}
Workspace defaults to ~/wrenyard-workspace on first use.
--endpoint-url accepts ${Object.keys(presets).join(', ')} or a custom OpenAI-compatible base URL.
--yes skips prompts. For initial setup, supply --endpoint-url and set WRENYARD_ENDPOINT_TOKEN (optional for local Ollama).
Use --model to select a specific model instead of the first listed model.`)
    return 0
  }
  const { values } = parseArgs({ args, options: {
    workspace: { type: 'string' }, 'endpoint-url': { type: 'string' },
    model: { type: 'string' }, yes: { type: 'boolean' }, config: { type: 'string' }, json: { type: 'boolean' },
  } })
  const versions = await checkPrerequisites()
  const configPath = resolveConfigPath(values.config)
  const config = loadWrenyardServiceConfig(configPath)
  const interactive = process.stdin.isTTY && !values.yes && !values.json
  const defaultRoot = loadWrenyardConfigData(configPath).workspace?.root ? config.workspaceRoot : join(homedir(), 'wrenyard-workspace')
  const workspace = values.workspace ?? (interactive ? await ask('Workspace directory', defaultRoot) : defaultRoot)
  if (!workspace.trim()) throw new Error('--workspace requires a directory.')
  const root = resolve(workspace.replace(/^~(?=$|[\\/])/u, homedir()))

  let endpoint = values['endpoint-url']
  if (endpoint === undefined && interactive) {
    endpoint = await ask(`Provider (${Object.keys(presets).join(' / ')} / Custom)`, config.endpoint?.url ?? 'OpenRouter')
    if (endpoint.toLowerCase() === 'custom') endpoint = await ask('OpenAI-compatible base URL')
  }
  const url = endpointUrl(endpoint ?? config.endpoint?.url ?? '')
  const sameEndpoint = url === config.endpoint?.url.replace(/\/+$/u, '')
  const savedToken = sameEndpoint ? config.endpoint?.token : undefined
  const ollama = url === presets.Ollama || url === 'http://127.0.0.1:11434/v1'
  let token = process.env.WRENYARD_ENDPOINT_TOKEN?.trim() || undefined
  if (token === undefined && interactive && !ollama) {
    token = await ask(savedToken ? 'API key (Enter to keep current)' : 'API key', '', true) || savedToken
  }
  token ??= savedToken
  // Ollama ignores the credential, but OpenAI-compatible clients require a non-empty key.
  if (!token && ollama) token = 'ollama'
  if (!token) throw new Error('Provide an API key via WRENYARD_ENDPOINT_TOKEN or run wrenyard init interactively.')
  const models = await probeModels(url, token)
  const savedModel = sameEndpoint ? config.models?.default?.model : undefined
  const defaultModel = savedModel && models.includes(savedModel) ? savedModel : models[0]
  let model = values.model?.trim() ?? defaultModel
  if (values.model === undefined && interactive) {
    console.error(models.map((id, index) => `${index + 1}. ${id}`).join('\n'))
    const choice = await ask('Default model ID or number', defaultModel)
    model = models.includes(choice) ? choice : models[Number(choice) - 1]
  }
  if (!models.includes(model)) throw new Error('The requested model was not listed by /models. Check --model.')

  initializeWorkspace(root)
  updateWrenyardConfigData(configPath, data => {
    data.workspace = { ...data.workspace, root }
    data.endpoint = { ...data.endpoint, url, token }
    const current = data.models?.default
    const settings = current && typeof current === 'object' ? current : {}
    data.models = { ...data.models, default: { ...settings, model } }
  })
  if (values.json) console.log(JSON.stringify({ versions, workspace: root, config: configPath, model }))
  else console.log(`Node.js ${versions.node}, ${versions.git}, Pi ${versions.pi}\nWorkspace: ${root}\nDefault model: ${model}\nSaved ${configPath}\nNext: wrenyard project add [path], then wrenyard daemon run`)
  return 0
}
