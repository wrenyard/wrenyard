import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  isPortablePathSegment,
  resolveWrenyardPipelinesDir,
  resolveWrenyardStateRoot,
  workspaceHash,
} from '../src/index.ts'

describe('resolveWrenyardPipelinesDir', () => {
  it('resolves to <stateRoot>/pipelines/<wsHash> and honors WRENYARD_STATE_HOME', () => {
    const workspace = '/tmp/wrenyard-workspace-alpha'
    const env = { WRENYARD_STATE_HOME: '/tmp/custom-wrenyard-state' }
    expect(resolveWrenyardPipelinesDir(workspace, env)).toBe(
      join(resolveWrenyardStateRoot(env), 'pipelines', workspaceHash(workspace)),
    )
    expect(resolveWrenyardPipelinesDir(workspace, env)).toBe(
      join('/tmp/custom-wrenyard-state', 'pipelines', workspaceHash(workspace)),
    )
  })

  it('isolates different workspaces into distinct hashed subdirectories', () => {
    const env = { WRENYARD_STATE_HOME: '/tmp/custom-wrenyard-state' }
    const dirA = resolveWrenyardPipelinesDir('/tmp/workspace-a', env)
    const dirB = resolveWrenyardPipelinesDir('/tmp/workspace-b', env)
    expect(dirA).not.toBe(dirB)
  })
})

describe('isPortablePathSegment for pipeline ids', () => {
  it.each(['deploy-prod', 'nightly_build', 'release.v1', 'check-123'])(
    'accepts portable pipeline id %j',
    (id) => {
      expect(isPortablePathSegment(id)).toBe(true)
    },
  )

  it.each([
    '',
    '.',
    '..',
    'a/b',
    'a\\b',
    'CON',
    'prn.txt',
    'AUX',
    'nul',
    'com1',
    'LPT9.log',
    'trailing.',
    'trailing ',
    'bad:id',
    'bad*id',
    'bad?id',
    'bad<id>',
    'bad|id',
    'bad\u0000id',
  ])('rejects non-portable pipeline id %j', (id) => {
    expect(isPortablePathSegment(id)).toBe(false)
  })
})
