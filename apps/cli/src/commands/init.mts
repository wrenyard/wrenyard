import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { discoverPiModels, inspectPi, matchPiModel } from '@wrenyard/daemon/daemon/execution'
import { loadWrenyardServiceConfig, loadWrenyardConfigData, updateWrenyardConfigData } from '@wrenyard/daemon/config'
import { runGit } from '@wrenyard/daemon/core/vcs/git'
import { isHelpRequest, resolveConfigPath } from '../shared.mts'

export const INIT_USAGE = 'wrenyard init [--workspace dir] [--model id] [--yes] [--config path] [--json]'

export async function checkPrerequisites(node = process.versions.node) {
  const [major, minor] = node.split('.').map(Number)
  const git = await runGit(process.cwd(), ['--version'])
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

async function ask(label: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 0 })
  try { return (await lines.question(`${label}: `)).trim() } finally { lines.close() }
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
Run pi auth login first, or configure a provider in ~/.pi/agent/models.json.
Use --model provider/id or a unique model ID to override the Pi default.
--yes skips prompts and keeps any existing selection.`)
    return 0
  }
  const { values } = parseArgs({ args, options: {
    workspace: { type: 'string' }, model: { type: 'string' }, yes: { type: 'boolean' }, config: { type: 'string' }, json: { type: 'boolean' },
  } })
  const versions = await checkPrerequisites()
  const { models, status, defaultModel } = await discoverPiModels()
  if (!models.length) {
    const reason = status === 'probe_failed' ? 'pi --list-models failed' : 'No local Pi models available'
    throw new Error(`${reason}. Run pi auth login openai-codex or pi auth login google-ai-ultra, or check ~/.pi/agent/models.json. Then retry wrenyard init.`)
  }
  const configPath = resolveConfigPath(values.config)
  const config = loadWrenyardServiceConfig(configPath)
  const interactive = process.stdin.isTTY && !values.yes && !values.json
  const defaultRoot = loadWrenyardConfigData(configPath).workspace?.root ? config.workspaceRoot : join(homedir(), 'wrenyard-workspace')
  const workspace = values.workspace ?? (interactive ? await ask(`Workspace directory [${defaultRoot}]`) || defaultRoot : defaultRoot)
  if (!workspace.trim()) throw new Error('--workspace requires a directory.')
  const root = resolve(workspace.replace(/^~(?=$|[\\/])/u, homedir()))

  let model = values.model?.trim() ?? config.models?.default?.model
  if (values.model !== undefined && !model) throw new Error('--model requires a model ID from pi --list-models.')
  if (values.model === undefined && interactive) {
    console.error(models.map(({ id }, index) => `${index + 1}. ${id}${id === defaultModel ? ' (Pi default)' : ''}`).join('\n'))
    const choice = await ask('Default model ID or number (Enter for Pi default)')
    model = models[Number(choice) - 1]?.id ?? (choice || undefined)
  }
  if (model && !matchPiModel(models, model)) throw new Error('Choose a unique model from pi --list-models with --model provider/id.')

  initializeWorkspace(root)
  updateWrenyardConfigData(configPath, data => {
    data.workspace = { ...data.workspace, root }
    if (!model) {
      if (interactive && data.models) delete data.models.default
      return
    }
    const current = data.models?.default
    const settings = current && typeof current === 'object' ? current : {}
    data.models = { ...data.models, default: { ...settings, model } }
  })
  if (values.json) console.log(JSON.stringify({ versions, workspace: root, config: configPath, model }))
  else console.log(`Node.js ${versions.node}, ${versions.git}, Pi ${versions.pi}\nWorkspace: ${root}\nDefault model: ${model || 'Pi default'}\nSaved ${configPath}\nNext: wrenyard project add [path], then wrenyard daemon run`)
  return 0
}
