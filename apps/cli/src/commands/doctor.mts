import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, statfsSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { inspectPi } from '@wrenyard/client-pi'
import { effectiveEndpoint, loadWrenyardConfigData, loadWrenyardServiceConfig, type WrenyardServiceConfig } from '@wrenyard/daemon/config'
import { discoverProjects, resolveHostPath } from '@wrenyard/daemon/core/project/loader'
import { checkEvidencePrograms } from '@wrenyard/daemon/core/router/evidence-programs'
import { runGit } from '@wrenyard/daemon/core/vcs/git'
import { fetchEndpointModels } from '@wrenyard/daemon/daemon/services/endpoint-models'
import { runningFromBundle } from '@wrenyard/daemon/layout/suite-root'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { MIN_ADMISSION_DISK_GB } from '@wrenyard/protocol/workspace'
import { requireNoPositionals } from '../helpers.mts'
import { errorMessage, isHelpRequest, resolveConfigPath, resolveWorkDir, suiteDir } from '../shared.mts'
import { collectWrenyardStatus, formatStatusCheck } from './status.mts'

const windows = process.platform === 'win32'
function quote(path: string) {
  return `'${path.replaceAll("'", windows ? "''" : "'\\''")}'`
}
function editFile(path: string) {
  return `${windows ? 'notepad' : 'vi'} ${quote(path)}`
}

function checkDirectory(path: string) {
  try {
    if (!statSync(path).isDirectory()) return 'not a directory'
    accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK)
  } catch (error) {
    return errorMessage(error)
  }
}

async function checkProjects(root: string, configArg: string) {
  const issues: { name: string; path: string; error: string; fix: string }[] = []
  const unmerged = new Set<string>()
  const host = hostname()
  let count = 0
  for (const { id, config, file } of discoverProjects(root, true).values()) {
    const local = resolveHostPath(config.hosts, host)
    const fix = `Set hosts.${host} to a writable checkout using ${editFile(file)}`
    if (!local) {
      if (config.git && !config.hosts) issues.push({ name: id, path: file, error: 'missing host mapping', fix })
      continue
    }
    count++
    const path = resolve(local)
    const error = checkDirectory(path)
    if (error) {
      issues.push({ name: id, path, error, fix })
      continue
    }
    if (!config.git) continue
    const repository = await runGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-prefix'])
    const [commonDir, prefix] = repository.stdout.split(/\r?\n/)
    if (repository.code !== 0 || prefix) {
      issues.push({ name: id, path, error: 'not a Git checkout root', fix })
      continue
    }
    const branches = await runGit(path, ['for-each-ref', `--no-merged=refs/heads/${config.git.default_branch ?? 'main'}`, '--format=%(refname:short)', 'refs/heads/wrenyard/'])
    if (branches.code !== 0) continue
    for (const branch of branches.stdout.trim().split('\n').filter(Boolean)) unmerged.add(`${commonDir}\0${branch}`)
  }
  const projects = { count, unmerged_managed_branches: unmerged.size, issues }
  if (!count && !issues.length) {
    return { ...projects, ok: false, error: 'No projects registered on this host',
      fix: `From a Git checkout, run wrenyard project add .${configArg}` }
  }
  return { ...projects, ok: issues.length === 0 }
}

function checkDisk(stateRoot: string, configArg: string) {
  try {
    // Before the first launch the state directory may not exist yet.
    let path = stateRoot
    while (!existsSync(path) && dirname(path) !== path) path = dirname(path)
    const { bavail, bsize } = statfsSync(path)
    const diskFreeGB = bavail * bsize / 1024 ** 3
    const low = diskFreeGB < MIN_ADMISSION_DISK_GB
    return { ok: !low, path, diskFreeGB, minimumGB: MIN_ADMISSION_DISK_GB,
      ...(low && { warning: `Below ${MIN_ADMISSION_DISK_GB} GB. New tasks are paused.`,
        fix: `Free space on the state volume until at least ${MIN_ADMISSION_DISK_GB} GB is available. Review cleanup candidates with wrenyard storage preview${configArg}` }) }
  } catch (error) {
    return { ok: false, error: errorMessage(error), fix: `Check the state volume with ${windows ? 'Get-PSDrive -PSProvider FileSystem' : `df -h ${quote(stateRoot)}`}` }
  }
}

async function checkModels(config: WrenyardServiceConfig, configArg: string) {
  const setup = `wrenyard init${configArg}`
  const target = effectiveEndpoint(config)
  let available: string[]
  try {
    const models = await fetchEndpointModels(target)
    available = models.map(model => model.id).filter(id => !id.includes(target.token))
  } catch (error) {
    // Never echo credentials, provider response bodies or a URL with query parameters.
    const status = /request failed with status (\d{3})/.exec(errorMessage(error))?.[1]
    const invalid = error instanceof SyntaxError || errorMessage(error) === 'Invalid endpoint model list'
    const message = status ? `HTTP ${status}` : invalid ? 'Invalid model response' : 'Cannot reach the model endpoint'
    const fix = `Verify endpoint.url and endpoint.token in Settings > Models or run ${setup}`
    return { endpoint: { ok: false, error: message, fix },
      models: { ok: false, skipped: true, error: 'Model endpoint unavailable', fix } }
  }
  const endpoint = { ok: true }
  if (!available.length) {
    return { endpoint, models: { ok: false, available, error: 'No usable models returned',
      fix: `Enable model access for the API key or run ${setup} to change endpoints` } }
  }
  const missing = Object.entries(config.models ?? {}).filter(([, slot]) => !available.includes(slot.model)).map(([slot]) => slot)
  if (missing.length) {
    return { endpoint, models: { ok: false, available, error: `Unavailable model selections: ${missing.join(', ')}`,
      fix: 'Choose a listed model for the affected slots in Settings > Models' } }
  }
  return { endpoint, models: { ok: true, available, ...(!config.models && { warning: 'No model selected',
    fix: `Choose a default in Settings > Models or run ${setup}` }) } }
}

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

  const configPath = resolveConfigPath(values.config)
  const editor = editFile(configPath)
  const configArg = values.config ? ` --config ${quote(configPath)}` : ''
  const report: Record<string, unknown> = { suite: suiteDir, work_dir: resolveWorkDir() }
  let ok = true
  function print(text: string) {
    if (!values.json) console.log(text)
  }
  function record<T extends { ok: boolean; error?: string; warning?: string; fix?: string }>(key: string, label: string, check: T, detail = '') {
    report[key] = check
    if (!check.ok) ok = false
    print(`${label}: ${check.warning ? 'WARNING' : check.ok ? 'ok' : 'failed'}${detail ? ` (${detail})` : ''} ${check.error ?? check.warning ?? ''}`.trim())
    if (check.fix) print(`  Fix: ${check.fix}`)
  }

  print('Wrenyard doctor')
  print(`Suite: ${suiteDir}`)
  print(`Work dir: ${report.work_dir}`)
  let config: WrenyardServiceConfig | undefined
  let hasWorkspace = false
  try {
    const data = loadWrenyardConfigData(configPath)
    hasWorkspace = typeof data.workspace?.root === 'string' && !!data.workspace.root.trim()
    config = loadWrenyardServiceConfig(configPath)
    record('config', 'Config', { ok: true, path: configPath }, configPath)
  } catch (error) {
    record('config', 'Config', { ok: false, error: errorMessage(error), fix: `Correct the configuration with ${editor}` })
  }

  const disk = checkDisk(resolveWrenyardStateRoot(), configArg)
  record('disk', 'State disk', disk, 'diskFreeGB' in disk ? `${Math.floor(disk.diskFreeGB * 10) / 10} GB free on ${disk.path}` : '')
  if (config) {
    const root = config.workspaceRoot
    report.workspace = root
    const error = hasWorkspace ? checkDirectory(root) : 'No workspace configured'
    record('workspace_check', 'Workspace', error ? { ok: false, error,
      fix: `Set workspace.root to a readable, writable directory with wrenyard init${configArg}` } : { ok: true }, root)

    try {
      const status = await collectWrenyardStatus(configPath)
      const ready = config.service.enabled && status.daemon.running && status.ipc.ok && status.shutting_down === false
      const fix = !config.service.enabled ? `Set service.enabled to true with ${editor}, then run wrenyard daemon run${configArg}`
        : status.daemon.running ? `Check wrenyard daemon status${configArg} and restart the service if needed.`
          : `Start with wrenyard daemon run${configArg}`
      const daemon = { ...status.daemon, ok: ready, shutting_down: status.shutting_down, ...(!ready && { fix }) }
      record('daemon', 'Daemon', daemon, status.shutting_down ? 'shutting down' : status.daemon.status)
      const admission = status.admission
      if (admission?.zone === 'brake') {
        const action = admission.reason === 'disk' ? `Review cleanup candidates with wrenyard storage preview${configArg}`
          : `Check wrenyard router status${configArg} and reduce resource usage until admission resumes.`
        record('admission', 'Admission', { ...admission, ok: false, warning: `New tasks paused (${admission.reason ?? 'resource pressure'})`, fix: action })
      }
      report.ipc = formatStatusCheck(status.ipc)
      print(`IPC: ${report.ipc}`)
    } catch (error) {
      record('daemon', 'Daemon', { ok: false, error: errorMessage(error), fix: `Check wrenyard daemon status${configArg}` })
    }

    try {
      const projects = await checkProjects(root, configArg)
      record('projects', 'Projects', projects, `${projects.count} discovered`)
      for (const issue of projects.issues) print(`  ${issue.name} (${issue.path}): ${issue.error}\n  Fix: ${issue.fix}`)
      print(`Unmerged managed branches: ${projects.unmerged_managed_branches}`)
    } catch (error) {
      record('projects', 'Projects', { ok: false, error: errorMessage(error), fix: `Restore read access to ${join(root, 'projects')} and retry wrenyard doctor` })
    }

    const { endpoint, models } = await checkModels(config, configArg)
    record('endpoint', 'Model endpoint', endpoint)
    const available = 'available' in models ? models.available : undefined
    record('models', 'Models', models, available ? `${available.length} available${available.length ? `: ${available.slice(0, 3).join(', ')}` : ''}` : '')
  } else {
    for (const key of ['workspace_check', 'daemon', 'projects', 'endpoint', 'models']) {
      report[key] = { ok: false, skipped: true, reason: 'Invalid config', fix: `Correct the configuration with ${editor}` }
    }
    print('Workspace, daemon, projects and model checks skipped until the configuration is valid.')
  }

  const gitRepo = existsSync(join(suiteDir, '.git'))
  report.git_repo = gitRepo
  if (!runningFromBundle) {
    print(gitRepo ? `Git repo OK (${suiteDir})` : `Git repo not found at ${suiteDir}. Run git clone https://github.com/wrenyard/wrenyard.git`)
    if (!gitRepo) ok = false
  }

  let ghAuthenticated = false
  try {
    execFileSync('gh', ['auth', 'status'], { stdio: 'pipe', encoding: 'utf-8', windowsHide: true })
    ghAuthenticated = true
  } catch {
    ghAuthenticated = false
  }
  report.gh_authenticated = ghAuthenticated
  print(ghAuthenticated ? 'gh authenticated' : 'Optional GitHub access: run gh auth login')

  const pi = await inspectPi().then(({ installation }) => {
    if (installation.state === 'missing') return { ok: false as const, error: 'pi was not found via WRENYARD_PI_BIN, the bundled runtime or PATH' }
    if (!installation.version) return { ok: false as const, path: installation.executable, error: 'pi --version did not report a version' }
    return { ok: true as const, path: installation.executable, version: installation.version }
  }).catch(error => ({ ok: false as const, error: errorMessage(error) }))
  record('pi', 'Pi runtime', pi.ok ? pi : { ...pi, fix: 'npm install -g @earendil-works/pi-coding-agent' }, pi.ok ? `${pi.version} (${pi.path})` : '')

  const mediaTools = await checkEvidencePrograms()
  report.evidence_tools = mediaTools
  const missing = Object.entries(mediaTools).filter(([, available]) => !available).map(([name]) => name)
  print(missing.length ? `Evidence tools: missing ${missing.join(', ')} (metadata only). Install FFmpeg for media evidence.` : 'Evidence tools: ffmpeg and ffprobe available')

  report.ok = ok
  if (values.json) console.log(JSON.stringify(report, null, 2))
  return ok ? 0 : 1
}
