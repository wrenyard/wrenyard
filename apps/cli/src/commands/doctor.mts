
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { inspectPi } from '@wrenyard/client-pi'
import { requireNoPositionals } from '../helpers.mts'
import {
  type WrenyardStatus,
  type IpcWrenyardClient,
  connectConfiguredWrenyardClient,
  errorMessage,
  isHelpRequest,
  loadConfig,
  resolveConfigPath,
  resolveWorkDir,
  servicePayload,
  suiteDir,
  workspaceRootForRuntime,
  writeServicePayload,
} from '../shared.mts'
import { collectWrenyardStatus, formatStatusCheck } from './status.mts'
import { loadWrenyardServiceConfig, type WrenyardServiceConfig } from '@wrenyard/daemon/config'
import { checkEvidencePrograms } from '@wrenyard/daemon/core/router/evidence-programs'
import { runGitSync } from '@wrenyard/daemon/core/vcs/git'

export async function handleDoctor(args: string[] = []): Promise<number> {
  if (isHelpRequest(args)) {
    console.log('Usage: wrenyard doctor [--config path] [--json]')
    return 0
  }
  const { values, positionals } = parseArgs({
    args,
    options: {
      config: { type: 'string' },
      json: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  })
  requireNoPositionals(positionals, 'wrenyard doctor [--config path] [--json]')

  const json = values.json === true
  const report: Record<string, unknown> = {}
  let serviceConfig: WrenyardServiceConfig | null = null
  const workDir = resolveWorkDir()
  const workspaceRoot = workspaceRootForRuntime()
  let ok = true
  let status: WrenyardStatus | null = null

  report.suite = suiteDir
  report.workspace = workspaceRoot
  report.work_dir = workDir
  if (!json) {
    console.log('Wrenyard doctor')
    console.log(`Suite: ${suiteDir}`)
    console.log(`Workspace: ${workspaceRoot}`)
    console.log(`Work dir: ${workDir}`)
  }

  try {
    const configPath = resolveConfigPath(values.config)
    loadConfig(values.config)
    serviceConfig = loadWrenyardServiceConfig(configPath)
    report.config = { ok: true, path: configPath }
    if (!json) console.log('Config: ok')
  } catch (error) {
    report.config = { ok: false, error: errorMessage(error) }
    if (!json) console.log(`Config: failed (${errorMessage(error)})`)
    ok = false
  }

  if (serviceConfig) {
    status = await collectWrenyardStatus(values.config)
    report.daemon = { running: status.daemon.running }
    report.ipc = formatStatusCheck(status.ipc)
    if (!json) {
      console.log(`Daemon: ${status.daemon.running ? 'running' : 'not reachable'}`)
      console.log(`IPC: ${formatStatusCheck(status.ipc)}`)
    }
  } else {
    report.daemon = null
    report.ipc = null
  }

  if (!serviceConfig || !status?.ipc.ok) {
    report.projects = { skipped: true, reason: 'daemon unavailable' }
    if (!json) console.log('Projects: skipped (daemon unavailable)')
  } else {
    let client: IpcWrenyardClient | undefined
    try {
      client = await connectConfiguredWrenyardClient(values.config)
      const projects = await client.project.list()
      const unmerged = new Set<string>()
      for (const project of projects) {
        if (project.noWorktree || !existsSync(project.path)) continue
        const repository = runGitSync(project.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
        if (repository.code !== 0) continue
        const branches = runGitSync(project.path, ['for-each-ref', `--no-merged=refs/heads/${project.defaultBranch ?? 'main'}`, '--format=%(refname:short)', 'refs/heads/wrenyard/'])
        if (branches.code !== 0) continue
        for (const branch of branches.stdout.trim().split('\n').filter(Boolean)) unmerged.add(`${repository.stdout.trim()}\0${branch}`)
      }
      report.projects = { count: projects.length, unmerged_managed_branches: unmerged.size }
      if (!json) {
        console.log(`Projects: ${projects.length} discovered`)
        console.log(`Unmerged managed branches: ${unmerged.size}`)
      }
    } catch (error) {
      report.projects = { error: errorMessage(error) }
      if (!json) console.log(`Projects: failed (${errorMessage(error)})`)
      ok = false
    } finally {
      client?.close()
    }
  }

  const gitRepo = existsSync(join(suiteDir, '.git'))
  report.git_repo = gitRepo
  if (!json) {
    if (gitRepo) console.log(`Git repo OK (${suiteDir})`)
    else console.log(`Git repo not found at ${suiteDir}`)
  }
  if (!gitRepo) ok = false

  let ghAuthenticated = false
  try {
    execFileSync('gh', ['auth', 'status'], { stdio: 'pipe', encoding: 'utf-8', windowsHide: true })
    ghAuthenticated = true
  } catch {
    ghAuthenticated = false
  }
  report.gh_authenticated = ghAuthenticated
  if (!json) console.log(ghAuthenticated ? 'gh authenticated' : 'gh not authenticated')

  const pi = await inspectPi().then(({ installation }) => {
    if (installation.state === 'missing') return { ok: false as const, error: 'pi was not found via WRENYARD_PI_BIN, the bundled runtime or PATH' }
    if (!installation.version) return { ok: false as const, path: installation.executable, error: 'pi --version did not report a version' }
    return { ok: true as const, path: installation.executable, version: installation.version }
  }).catch(error => ({ ok: false as const, error: errorMessage(error) }))
  report.pi = pi
  if (!json) console.log(pi.ok ? `Pi runtime: ${pi.version} (${pi.path})` : `Pi runtime: failed (${pi.error})`)
  if (!pi.ok) ok = false

  const mediaTools = await checkEvidencePrograms()
  report.evidence_tools = mediaTools
  if (!json) {
    const missing = Object.entries(mediaTools).filter(([, available]) => !available).map(([name]) => name)
    console.log(missing.length ? `Evidence tools: missing ${missing.join(', ')} (metadata only)` : 'Evidence tools: ffmpeg and ffprobe available')
  }

  report.ok = ok
  if (json) writeServicePayload(servicePayload(report))
  return ok ? 0 : 1
}
