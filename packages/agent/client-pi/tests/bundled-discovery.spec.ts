// Source: Wrenyard V2 Spec 01, Feature 2 (bundled pi runtime packaging and discovery):
// lookup order WRENYARD_PI_BIN -> Resources/pi/bin/pi -> PATH, else pi_binary_missing.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectPi, piLaunchCommand, resolveBundledPiExecutable } from '../src/index.ts'

const posix = process.platform !== 'win32'
let root: string

async function fakePi(path: string, mode = 0o755): Promise<string> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, '#!/bin/sh\necho "pi 9.8.7"\n', { mode })
  await chmod(path, mode)
  return await realpath(path)
}

beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'pi-discovery-'))) })
afterEach(() => rm(root, { recursive: true, force: true }))

describe.runIf(posix)('resolveBundledPiExecutable', () => {
  it('prefers WRENYARD_PI_BIN over the bundled runtime and PATH', async () => {
    const override = await fakePi(join(root, 'override', 'pi'))
    await fakePi(join(root, 'Resources', 'pi', 'bin', 'pi'))
    await fakePi(join(root, 'path', 'pi'))
    const env = { WRENYARD_PI_BIN: override, WRENYARD_RESOURCES_DIR: join(root, 'Resources'), PATH: join(root, 'path') }
    expect(await resolveBundledPiExecutable({ env, execPath: join(root, 'bin', 'node') })).toEqual({ executable: override, source: 'env' })
  })

  it('falls through to the bundled runtime when WRENYARD_PI_BIN is not executable', async () => {
    const override = await fakePi(join(root, 'override', 'pi'), 0o644)
    const bundled = await fakePi(join(root, 'Resources', 'pi', 'bin', 'pi'))
    const env = { WRENYARD_PI_BIN: override, WRENYARD_RESOURCES_DIR: join(root, 'Resources'), PATH: '' }
    expect(await resolveBundledPiExecutable({ env, execPath: join(root, 'bin', 'node') })).toEqual({ executable: bundled, source: 'bundled' })
  })

  it('prefers Resources/pi/bin/pi from WRENYARD_RESOURCES_DIR over PATH', async () => {
    const bundled = await fakePi(join(root, 'Resources', 'pi', 'bin', 'pi'))
    await fakePi(join(root, 'path', 'pi'))
    const env = { WRENYARD_RESOURCES_DIR: join(root, 'Resources'), PATH: join(root, 'path') }
    expect(await resolveBundledPiExecutable({ env, execPath: join(root, 'bin', 'node') })).toEqual({ executable: bundled, source: 'bundled' })
  })

  it.each([
    ['the bundled SEA CLI', 'darwin', ['Resources', 'wrenyard', 'wrenyard'], ['Resources']],
    ['the bundled Node runtime', 'linux', ['resources', 'wrenyard', 'runtime', 'node'], ['resources']],
  ] as const)('finds Resources/pi/bin/pi relative to %s', async (_label, platform, exec, resources) => {
    const bundled = await fakePi(join(root, ...resources, 'pi', 'bin', 'pi'))
    const env = { PATH: '' }
    expect(await resolveBundledPiExecutable({ env, platform, execPath: join(root, ...exec) })).toEqual({ executable: bundled, source: 'bundled' })
  })

  it('falls back to pi on PATH when no override or bundle exists', async () => {
    const onPath = await fakePi(join(root, 'second', 'pi'))
    await mkdir(join(root, 'first'))
    const env = { WRENYARD_RESOURCES_DIR: join(root, 'Resources'), PATH: [join(root, 'first'), join(root, 'second')].join(':') }
    expect(await resolveBundledPiExecutable({ env, execPath: join(root, 'bin', 'node') })).toEqual({ executable: onPath, source: 'path' })
  })

  it('rejects with pi_binary_missing when no source has a usable pi', async () => {
    await fakePi(join(root, 'path', 'pi'), 0o644)
    await mkdir(join(root, 'Resources', 'pi', 'bin', 'pi'), { recursive: true })
    const env = { WRENYARD_PI_BIN: 'relative/pi', WRENYARD_RESOURCES_DIR: join(root, 'Resources'), PATH: join(root, 'path') }
    await expect(resolveBundledPiExecutable({ env, execPath: join(root, 'bin', 'node') })).rejects.toMatchObject({ code: 'pi_binary_missing' })
  })
})

// Windows native baseline spec, direct argv through the npm Pi installation.
it('starts the JavaScript entry behind the npm Windows launcher with literal prompt arguments', async () => {
  const pkg = join(root, 'node_modules', '@earendil-works', 'pi-coding-agent')
  const script = join(pkg, 'cli.js')
  await mkdir(pkg, { recursive: true })
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ bin: { pi: 'cli.js' } }))
  await writeFile(script, '')
  const prompts = ['keep "quotes" and %PATH% & literal\nsecond line']
  expect(piLaunchCommand(join(root, 'pi.cmd'), prompts, 'win32')).toEqual({ command: process.execPath, args: [script, ...prompts] })
  expect(() => piLaunchCommand(join(root, 'other', 'pi.cmd'), prompts, 'win32')).toThrow('Cannot resolve the Pi entry')
})

describe.runIf(posix)('pi installation inspection', () => {

  it('inspect reports missing when pi_binary_missing is raised', async () => {
    const status = await inspectPi({ env: { WRENYARD_RESOURCES_DIR: join(root, 'Resources'), PATH: join(root, 'empty') } })
    expect(status.installation).toEqual({ state: 'missing' })
  })
})
