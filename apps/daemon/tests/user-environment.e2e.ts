import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { inheritUserEnvironment } from '../lib/server-bootstrap/user-environment.mts'

it.skipIf(process.platform === 'win32')('reads exported variables from a real login shell', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wrenyard-login-shell-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  // The background process keeps stdout open after the shell exits.
  writeFileSync(join(home, '.bash_profile'), `echo "Welcome back"
export SDK_HOME=/opt/sdk
export NOTE=$'first\\nPATH=/wrong'
export WRENYARD_STATE_HOME=/other
export PATH="$HOME/bin:/usr/bin:/bin"
sleep 8 &
`)
  const env: NodeJS.ProcessEnv = { HOME: home, SHELL: '/bin/bash', PATH: '/service/bin:/usr/bin', WRENYARD_STATE_HOME: '/state' }
  const log = vi.fn()
  await inheritUserEnvironment({ env, log, account: () => ({ homedir: home, shell: null }) })
  expect(log.mock.calls).toEqual([['info', expect.any(String)]])
  expect(env).toMatchObject({ SDK_HOME: '/opt/sdk', NOTE: 'first\nPATH=/wrong', WRENYARD_STATE_HOME: '/state',
    PATH: `${home}/bin:/usr/bin:/bin:/service/bin` })
  expect(env).not.toHaveProperty('SHLVL')
})
