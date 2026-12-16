// L3 half of bundled-discovery.spec.ts: these tests start real child processes (pi). The in-process cases stay in
// bundled-discovery.spec.ts. docs/development.md describes the test tiers.
// Source: Wrenyard V2 Spec 01, Feature 2 (bundled pi runtime packaging and discovery):
// lookup order WRENYARD_PI_BIN -> Resources/pi/bin/pi -> PATH, else pi_binary_missing.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectPi } from '../src/index.ts'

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

describe.runIf(posix)('pi installation inspection', () => {
  it('inspect reports the bundled pi with its version', async () => {
    const bundled = await fakePi(join(root, 'Resources', 'pi', 'bin', 'pi'))
    const status = await inspectPi({ env: { WRENYARD_RESOURCES_DIR: join(root, 'Resources'), PATH: '/usr/bin:/bin' } })
    expect(status.installation).toEqual({ state: 'installed', executable: bundled, version: '9.8.7' })
  })
})
