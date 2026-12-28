import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'
import { isPiBinaryMissing, resolveBundledPiExecutable, type ResolvePiOptions } from './discovery.ts'
import { piLaunchCommand } from './launch.ts'

export interface PiAvailableModel {
  id: string
  provider: string
  model: string
  displayName: string
  contextWindow?: number
  maxOutputTokens?: number
  reasoning: boolean
  input: ('text' | 'image')[]
}

const THINKING_SUFFIXES = new Set(['none', 'off', 'low', 'medium', 'high', 'xhigh', 'max', 'default'])

function extractPiModelCandidate(rawId: string): string | undefined {
  let candidate = rawId.trim()
  if (!candidate || /\s/.test(candidate)) return undefined
  const firstColon = candidate.indexOf(':')
  const firstSlash = candidate.indexOf('/')
  if (firstColon === 0) return undefined
  if (firstColon > 0 && (firstSlash === -1 || firstColon < firstSlash)) {
    const client = candidate.slice(0, firstColon).toLowerCase()
    if (client !== 'pi') return undefined
    candidate = candidate.slice(firstColon + 1)
    if (!candidate) return undefined
  }
  const lastColon = candidate.lastIndexOf(':')
  if (lastColon > 0 && THINKING_SUFFIXES.has(candidate.slice(lastColon + 1).toLowerCase())) {
    candidate = candidate.slice(0, lastColon)
  }
  return candidate || undefined
}

/** Prefer a qualified ID. Accepts canonical `pi:<provider/model>[:thinking-level]` or legacy unprefixed IDs; a provider-local ID is usable only when unambiguous. */
export function matchPiModel(models: readonly PiAvailableModel[], id: string): PiAvailableModel | undefined {
  const candidate = extractPiModelCandidate(id)
  if (!candidate) return undefined
  const exact = models.find(row => row.id === candidate)
  if (exact) return exact
  const matches = models.filter(row => row.model === candidate)
  return matches.length === 1 ? matches[0] : undefined
}

export interface PiModelList {
  available: boolean
  status: 'ready' | 'pi_missing' | 'no_auth' | 'probe_failed'
  models: PiAvailableModel[]
  defaultModel?: string
}

export interface ListPiModelsOptions extends ResolvePiOptions {
  timeoutMs?: number
  /** Return stdout on success and reject on command failure or timeout. */
  run?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv, timeout: number }) => Promise<string>
}

function tokenCount(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([KM]?)$/i.exec(value)
  if (!match) return undefined
  const unit = match[2].toUpperCase()
  const count = Number(match[1]) * (unit === 'M' ? 1_000_000 : unit === 'K' ? 1_000 : 1)
  return Number.isSafeInteger(count) && count > 0 ? count : undefined
}

/** Parse Pi's whitespace-padded table, preserving slashes inside provider-local model IDs. */
export function parsePiListModelsOutput(stdout: string): PiAvailableModel[] {
  const models: PiAvailableModel[] = []
  for (const line of stripVTControlCharacters(stdout).split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (fields.length !== 6) continue
    const [provider, model, context, maxOut, thinking, images] = fields
    if (!['yes', 'no'].includes(thinking) || !['yes', 'no'].includes(images)) continue
    const id = `${provider}/${model}`
    const contextWindow = tokenCount(context)
    const maxOutputTokens = tokenCount(maxOut)
    models.push({
      id, provider, model, displayName: id,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      reasoning: thinking === 'yes',
      input: images === 'yes' ? ['text', 'image'] : ['text'],
    })
  }
  return models
}

async function readDefaultModel(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const dir = env.PI_CODING_AGENT_DIR || join(env.HOME || homedir(), '.pi', 'agent')
  try {
    const { defaultProvider, defaultModel } = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
    if (typeof defaultProvider === 'string' && defaultProvider.trim() && typeof defaultModel === 'string' && defaultModel.trim()) {
      return `${defaultProvider.trim()}/${defaultModel.trim()}`
    }
  } catch { /* Missing or malformed settings do not affect model availability. */ }
  return undefined
}

const exec = promisify(execFile)
const runPi: NonNullable<ListPiModelsOptions['run']> = async (command, args, options) => {
  const result = exec(command, args, { ...options, windowsHide: true, killSignal: 'SIGKILL' })
  result.child.stdin?.end()
  return (await result).stdout
}

/** Discover the host Pi's authenticated models without overriding its provider or profile. */
export async function listPiModels(options: ListPiModelsOptions = {}): Promise<PiModelList> {
  const env = options.env ?? process.env
  const defaultModel = await readDefaultModel(env)
  const defaults = defaultModel ? { defaultModel } : {}
  try {
    const { executable } = await resolveBundledPiExecutable(options)
    const { command, args } = piLaunchCommand(executable, ['--list-models'], options.platform)
    const stdout = await (options.run ?? runPi)(command, args, { env, timeout: options.timeoutMs ?? 15_000 })
    const models = parsePiListModelsOutput(stdout)
    return { available: models.length > 0, status: models.length ? 'ready' : 'no_auth', models, ...defaults }
  } catch (error) {
    const failure = error as { stdout?: string, stderr?: string, killed?: boolean } | undefined
    const noModels = !failure?.killed && /No models available/i.test(`${failure?.stdout}\n${failure?.stderr}`)
    const status = isPiBinaryMissing(error) ? 'pi_missing' : noModels ? 'no_auth' : 'probe_failed'
    return { available: false, status, models: [], ...defaults }
  }
}
