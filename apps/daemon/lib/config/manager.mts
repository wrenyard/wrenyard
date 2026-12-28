import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  type ConfigRecord,
  createDefaultWrenyardConfigData,
  type WrenyardConfigData,
  mergeWrenyardConfigData,
} from './data.mts'
import { resolveWrenyardConfigPath, resolveWriteWrenyardConfigPath } from '@wrenyard/paths'
import {
  normalizeWrenyardServiceConfig,
  type NormalizeWrenyardConfigOptions,
} from './normalize.mts'
import type { WrenyardServiceConfig } from './types.mts'
import { FileDurabilityError, FileMutationQueue, readOptionalText, replaceFile } from '../core/workspace/file-io.mts'

export interface WrenyardConfigStore {
  read(configPath: string): ConfigRecord | null
  write(configPath: string, data: ConfigRecord): void
  readAsync?(configPath: string): Promise<ConfigRecord | null>
  updateAsync?(configPath: string, update: (data: ConfigRecord) => void): Promise<void>
}

const configWrites = new FileMutationQueue()

function parseConfig(configPath: string, content: string): ConfigRecord {
  const trimmed = content.trim()
  if (!trimmed) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (cause) {
    throw new Error(`Invalid config JSON at ${configPath}`, { cause })
  }
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new Error(`Invalid config JSON at ${configPath}: root must be an object`)
  }
  return parsed as ConfigRecord
}

export class JsonWrenyardConfigStore implements WrenyardConfigStore {
  read(configPath: string): ConfigRecord | null {
    if (!existsSync(configPath)) return null

    return parseConfig(configPath, readFileSync(configPath, 'utf-8'))
  }

  async readAsync(configPath: string): Promise<ConfigRecord | null> {
    const content = await readOptionalText(configPath)
    return content === null ? null : parseConfig(configPath, content)
  }

  updateAsync(configPath: string, update: (data: ConfigRecord) => void): Promise<void> {
    return configWrites.run(configPath, async () => {
      const before = await readOptionalText(configPath)
      const data = before === null ? {} : parseConfig(configPath, before)
      update(data)
      try {
        await replaceFile(configPath, JSON.stringify(data, null, 2) + '\n', {
          beforeRename: async () => {
            if (await readOptionalText(configPath) !== before) {
              throw Object.assign(new Error('Configuration changed before saving. Read it again before retrying.'), { code: 'conflict' })
            }
          },
        })
      } catch (error) {
        if (error instanceof FileDurabilityError || (error as NodeJS.ErrnoException).code === 'conflict') throw error
        throw Object.assign(new Error('Configuration save failed before publishing the change.', { cause: error }), { code: 'write_failed' })
      }
    })
  }

  write(configPath: string, data: ConfigRecord): void {
    const dir = dirname(configPath)
    mkdirSync(dir, { recursive: true })
    // Atomic same-filesystem write: serialize to a private temp file (restrictive
    // mode where supported), fsync-free rename over the target, and clean up the
    // temp file on any failure so readers never observe a partially written
    // config. The formatted JSON shape (+ trailing newline) is unchanged.
    const tempPath = join(dir, `.${basename(configPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      writeFileSync(tempPath, JSON.stringify(data, null, 2) + '\n', {
        encoding: 'utf-8',
        mode: 0o600,
        flag: 'wx',
      })
      renameSync(tempPath, configPath)
    } catch (error) {
      try {
        rmSync(tempPath, { force: true })
      } catch {
        // Best-effort cleanup only; the original error is the failure to report.
      }
      throw error
    }
  }
}

export interface WatchServiceConfigOptions {
  /** Polling interval in milliseconds for detecting external edits; defaults to 1,000 ms. */
  readonly intervalMs?: number
  /** Invoked once whenever a validated reload observes a different configuration. */
  readonly onChange?: (config: WrenyardServiceConfig, previous: WrenyardServiceConfig) => void
}

/** Refresh the daemon's validated config asynchronously, including external edits. */
export function watchServiceConfig(
  configPath: string,
  initial: WrenyardServiceConfig,
  options?: WatchServiceConfigOptions,
) {
  const manager = new WrenyardConfigManager()
  let current = initial
  let lastSerialized = JSON.stringify(initial)
  let pending: Promise<void> | undefined
  let closed = false
  let onChange = options?.onChange
  async function refresh(): Promise<void> {
    if (pending) {
      await pending
      return refresh()
    }
    if (closed) return
    pending = manager.loadServiceConfigAsync(configPath).then(({ config }) => {
      if (closed) return
      const previous = current
      const nextSerialized = JSON.stringify(config)
      current = config
      if (nextSerialized !== lastSerialized) {
        lastSerialized = nextSerialized
        try {
          onChange?.(config, previous)
        } catch {
          // Listener failures never break config watching.
        }
      }
    }).catch(() => {
      // Retain the last validated snapshot during incomplete or invalid edits.
    }).finally(() => { pending = undefined })
    await pending
  }
  const timer = setInterval(() => { if (!pending) void refresh() }, options?.intervalMs ?? 1_000)
  timer.unref()
  return {
    read: () => current,
    refresh,
    setOnChange: (listener?: WatchServiceConfigOptions['onChange']) => { onChange = listener },
    close: () => { closed = true; clearInterval(timer) },
  }
}

export interface LoadServiceConfigResult {
  configPath: string
  config: WrenyardServiceConfig
}

export interface LoadDataResult {
  configPath: string
  data: WrenyardConfigData
}

export class WrenyardConfigManager {
  private store: WrenyardConfigStore
  private env: NodeJS.ProcessEnv

  constructor(options?: { store?: WrenyardConfigStore; env?: NodeJS.ProcessEnv }) {
    this.store = options?.store ?? new JsonWrenyardConfigStore()
    this.env = options?.env ?? process.env
  }

  resolvePath(configPathValue?: unknown): string {
    return resolveWrenyardConfigPath(configPathValue, this.env)
  }

  // Explicit config paths are honored; otherwise the current Wrenyard config
  // location is used for both reads and writes.
  resolveWritePath(configPathValue?: unknown): string {
    return resolveWriteWrenyardConfigPath(configPathValue, this.env)
  }

  loadUserData(configPathValue?: unknown): LoadDataResult {
    const configPath = this.resolvePath(configPathValue)
    const data = this.store.read(configPath) ?? {}
    return { configPath, data }
  }

  loadData(configPathValue?: unknown): LoadDataResult {
    const configPath = this.resolvePath(configPathValue)
    const defaults = createDefaultWrenyardConfigData({ env: this.env })
    const raw = this.store.read(configPath)
    const overlay = raw ?? {}
    const data = mergeWrenyardConfigData(defaults, overlay)
    return { configPath, data }
  }

  async loadUserDataAsync(configPathValue?: unknown): Promise<LoadDataResult> {
    const configPath = this.resolvePath(configPathValue)
    const data = this.store.readAsync ? await this.store.readAsync(configPath) : this.store.read(configPath)
    return { configPath, data: data ?? {} }
  }

  async loadServiceConfigAsync(configPathValue?: unknown): Promise<LoadServiceConfigResult> {
    const { configPath, data } = await this.loadUserDataAsync(configPathValue)
    const defaults = createDefaultWrenyardConfigData({ env: this.env })
    return this.normalize(configPath, mergeWrenyardConfigData(defaults, data))
  }

  loadServiceConfig(configPathValue?: unknown, warn?: NormalizeWrenyardConfigOptions['warn']): LoadServiceConfigResult {
    const { configPath, data } = this.loadData(configPathValue)
    return this.normalize(configPath, data, warn)
  }

  private normalize(configPath: string, data: WrenyardConfigData, warn?: NormalizeWrenyardConfigOptions['warn']): LoadServiceConfigResult {
    const configDir = dirname(configPath)
    const config = normalizeWrenyardServiceConfig(data, {
      configDir,
      env: this.env,
      warn,
    } satisfies NormalizeWrenyardConfigOptions)
    return { configPath, config }
  }

  async updateUserDataAsync(configPathValue: unknown, update: (data: WrenyardConfigData) => void): Promise<void> {
    const path = this.resolveWritePath(configPathValue)
    if (this.store.updateAsync) await this.store.updateAsync(path, update)
    else this.updateUserData(configPathValue, update)
  }

  saveUserData(configPathValue: unknown, data: WrenyardConfigData): void {
    const configPath = this.resolveWritePath(configPathValue)
    this.store.write(configPath, data)
  }

  updateUserData(
    configPathValue: unknown,
    updater: (data: WrenyardConfigData) => void,
  ): void {
    // Explicit config paths are honored; otherwise reads and writes both target
    // the current Wrenyard config location.
    const { data } = this.loadUserData(configPathValue)
    updater(data)
    this.store.write(this.resolveWritePath(configPathValue), data)
  }
}
