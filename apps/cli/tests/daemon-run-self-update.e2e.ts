import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

const oldVersion = '2.0.3'
const newVersion = '2.0.9'
let buildDir: string
let root: string

beforeAll(async () => {
  buildDir = mkdtempSync(join(tmpdir(), 'wrenyard-cli-build-'))
  await build({
    entryPoints: [fileURLToPath(new URL('../src/index.mts', import.meta.url))],
    outfile: join(buildDir, 'cli.mjs'),
    bundle: true, platform: 'node', format: 'esm', target: 'node24',
    define: { __WRENYARD_BUNDLE_SUITE_ROOT__: JSON.stringify('.') },
    banner: { js: "import { createRequire as bundleRequire } from 'node:module'; const require = bundleRequire(import.meta.url);" },
    external: ['@wrenyard/daemon/bootstrap'],
  })
})

afterAll(() => rmSync(buildDir, { recursive: true, force: true }))
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'wrenyard cli-update-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

function install(version: string, onLaunch: string): string {
  const suite = join(root, 'versions', version, 'wrenyard')
  mkdirSync(join(suite, 'daemon'), { recursive: true })
  copyFileSync(join(buildDir, 'cli.mjs'), join(suite, 'cli.mjs'))
  writeFileSync(join(suite, 'SUITE_VERSION'), `${version}\n`)
  writeFileSync(join(suite, 'daemon', 'daemon.mjs'), `
    import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const root = join(import.meta.dirname, '..', '..', '..', '..')
    const current = join(root, 'current')
    appendFileSync(join(root, 'launches.jsonl'), JSON.stringify({ version: ${JSON.stringify(version)}, current: readFileSync(current, 'utf8').trim(), args: process.argv.slice(2) }) + '\\n')
    ${onLaunch}
  `)
  return join(suite, 'cli.mjs')
}

function offerUpdate(): string {
  return `
    writeFileSync(current + '.tmp', ${JSON.stringify(`${newVersion}\n`)})
    renameSync(current + '.tmp', current)
  `
}

function run(cli: string) {
  writeFileSync(join(root, 'current'), `${oldVersion}\n`)
  const config = join(root, 'node config.json')
  const workspace = join(root, 'test workspace')
  const result = spawnSync(process.execPath, [cli, 'daemon', 'run', '--config', config, '--work-dir', workspace], {
    cwd: root, encoding: 'utf8', timeout: 10_000, windowsHide: true,
  })
  if (result.error) throw result.error
  const logfile = join(root, 'launches.jsonl')
  expect(existsSync(logfile), result.stderr).toBe(true)
  const launches = readFileSync(logfile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(launches.map(call => call.args)).toEqual(launches.map(() => ['run', '--config', config, '--work-dir', workspace]))
  return { code: result.status, launches: launches.map(({ version, current }) => [version, current]) }
}

// External node release spec C4: the bundled foreground command follows current on exit 75.
it('starts the daemon selected by current after an update exit', () => {
  const cli = install(oldVersion, `${offerUpdate()} process.exitCode = 75`)
  install(newVersion, 'process.exitCode = 0')

  expect(run(cli)).toEqual({ code: 0, launches: [[oldVersion, oldVersion], [newVersion, newVersion]] })
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${newVersion}\n`)
})

// External node release spec C4: an early failure gets one rollback and one restart of the old daemon.
it('restores current and starts the previous daemon once after an early failure', () => {
  const cli = install(oldVersion, `
    if (process.env.WRENYARD_REJECTED_SUITE_VERSION === ${JSON.stringify(newVersion)}) {
      process.exitCode = 42
    } else {
      ${offerUpdate()}
      process.exitCode = 75
    }
  `)
  install(newVersion, 'process.exitCode = 6')

  expect(run(cli)).toEqual({ code: 42, launches: [[oldVersion, oldVersion], [newVersion, newVersion], [oldVersion, oldVersion]] })
  expect(readFileSync(join(root, 'current'), 'utf8')).toBe(`${oldVersion}\n`)
})

// External node release spec C4: normal foreground exits retain their exit status.
it.each([0, 9])('returns exit code %i when the initial daemon does not request an update', code => {
  const cli = install(oldVersion, `${offerUpdate()} process.exitCode = ${code}`)
  install(newVersion, 'process.exitCode = 1')

  expect(run(cli)).toEqual({ code, launches: [[oldVersion, oldVersion]] })
})
