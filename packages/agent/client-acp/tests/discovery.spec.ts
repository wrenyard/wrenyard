import { describe, expect, it } from 'vitest'
import { BUILTIN_ACP_CLIENTS, acpModelId, availableModelIds, clientModels, declaredModels, declaredThoughtLevels, discoverAcpClients, mergeClientDefinitions,
  normalizeCustomClients, resolveOnPath, type ExecutableLookup } from '../src/discovery.ts'

const posix = (PATH: string, files: Record<string, boolean>): ExecutableLookup => ({ platform: 'linux', env: { PATH }, exists: path => path in files })
const windows = (PATH: string, files: Record<string, boolean>): ExecutableLookup => ({ platform: 'win32', env: { PATH, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, exists: path => path in files })

describe('resolveOnPath', () => {
  it('finds an installed executable on POSIX and returns its absolute path', () => {
    const hit = resolveOnPath('agy', posix('/usr/local/bin:/usr/bin', { '/usr/local/bin/agy': true }))
    expect(hit).toBe('/usr/local/bin/agy')
  })

  it('returns undefined when the executable is not installed', () => {
    expect(resolveOnPath('opencode', posix('/usr/local/bin:/usr/bin', { '/usr/local/bin/agy': true }))).toBeUndefined()
  })

  it('matches Windows executable suffixes in .exe / .cmd / .bat order', () => {
    const files = { 'C:\\tools\\agy.cmd': true, 'C:\\other\\my-agent.exe': true }
    expect(resolveOnPath('agy', windows('C:\\tools;C:\\other', files))).toBe('C:\\tools\\agy.cmd')
    expect(resolveOnPath('my-agent', windows('C:\\tools;C:\\other', files))).toBe('C:\\other\\my-agent.exe')
    expect(resolveOnPath('opencode', windows('C:\\tools;C:\\other', files))).toBeUndefined()
  })

  it('prefers .exe over .cmd when both exist in the same directory', () => {
    const files = { 'C:\\tools\\opencode.exe': true, 'C:\\tools\\opencode.cmd': true }
    expect(resolveOnPath('opencode', windows('C:\\tools', files))).toBe('C:\\tools\\opencode.exe')
  })
})

describe('custom acp.clients registry', () => {
  it('normalizes valid entries and skips invalid ones', () => {
    const clients = normalizeCustomClients({
      Custom: { command: 'my-agent', args: ['acp', '--stdio'], displayName: 'My Agent' },
      bad: { args: ['acp'] },
      'no space': { command: 'x' },
      '': { command: 'y' },
      notObject: 'agent',
    })
    expect(clients).toEqual([{ id: 'custom', command: 'my-agent', args: ['acp', '--stdio'], displayName: 'My Agent', source: 'custom' }])
  })

  it('merges custom entries after builtins and lets a custom entry override a builtin id', () => {
    const merged = mergeClientDefinitions({ agy: { command: '/opt/agy', args: ['acp'] }, extra: { command: 'extra' } })
    expect(merged.map(client => client.id)).toEqual(['opencode', 'agy', 'extra'])
    expect(merged.find(client => client.id === 'agy')).toMatchObject({ command: '/opt/agy', source: 'custom' })
    expect(merged.find(client => client.id === 'extra')).toMatchObject({ displayName: 'extra', args: [] })
  })

  it('ships only the two native ACP builtin clients (agy and opencode)', () => {
    expect(BUILTIN_ACP_CLIENTS).toEqual([
      { id: 'agy', command: 'agy', args: ['acp', '--dangerously-skip-permissions'], displayName: 'Antigravity', source: 'builtin' },
      { id: 'opencode', command: 'opencode', args: ['acp'], displayName: 'OpenCode', source: 'builtin' },
    ])
    expect(BUILTIN_ACP_CLIENTS.map(client => client.id)).not.toContain('claude')
    expect(BUILTIN_ACP_CLIENTS.map(client => client.id)).not.toContain('codex')
  })
})

describe('declared models and thought levels', () => {
  it('reads explicit model ids and thought levels from configOptions while dropping vague default entries', () => {
    const config = [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'code', options: [{ value: 'code', name: 'Code' }, { value: 'plan', name: 'Plan' }] },
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'b', options: [{ value: 'default', name: 'Default' }, { value: 'a', name: 'Model A' }, { value: 'b', name: 'Model B' }] },
      { id: 'thought', name: 'Thought', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'default', name: 'Default' }, { value: 'off', name: 'Off' }, { value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'unknown', name: 'Unknown' }] },
    ]
    expect(declaredModels(config)).toEqual([{ id: 'a', displayName: 'Model A' }, { id: 'b', displayName: 'Model B' }])
    expect(declaredThoughtLevels(config)).toEqual(['none', 'low', 'high'])
    expect(declaredThoughtLevels(config)).not.toContain('default')
    expect(declaredModels(null)).toEqual([])
    expect(declaredModels('x')).toEqual([])
    expect(declaredThoughtLevels(null)).toEqual([])
  })

  it('never generates a default model item and emits only explicit <client>:<model> ids with non-default reasoningEfforts', () => {
    const client = BUILTIN_ACP_CLIENTS[0]!
    const models = clientModels(client, ['default', { id: 'gemini-3-pro', reasoningEfforts: ['default', 'low', 'high'] }, 'gemini-3-flash', 'gemini-3-pro'], ['default', 'low', 'high'])
    expect(models.map(model => acpModelId(client.id, model.id))).toEqual(['agy:gemini-3-pro', 'agy:gemini-3-flash'])
    expect(models.some(model => model.id === 'default')).toBe(false)
    expect(models[0]).toEqual({ id: 'gemini-3-pro', displayName: 'gemini-3-pro', reasoningEfforts: ['low', 'high'] })
    expect(models[1]).toEqual({ id: 'gemini-3-flash', displayName: 'gemini-3-flash', reasoningEfforts: ['low', 'high'] })
  })
})

describe('discoverAcpClients', () => {
  it('returns only explicitly declared <client>:<model> ids for installed clients with zero default items', async () => {
    const files = { '/usr/local/bin/agy': true, '/usr/local/bin/opencode': true, '/usr/local/bin/my-agent': true }
    const handshakes: string[] = []
    const probes = await discoverAcpClients({
      custom: { command: 'my-agent', args: ['acp'], displayName: 'My Agent' },
      missing: { command: 'missing-agent', args: ['acp'] },
    }, {
      lookup: posix('/usr/local/bin', files),
      handshake: async (client, executable) => {
        handshakes.push(`${client.id}@${executable}`)
        if (client.id === 'custom') throw new Error('initialize timed out')
        return client.id === 'agy' ? { models: ['sonnet', 'opus'], thoughtLevels: ['low', 'high'] } : []
      },
    })
    expect(probes.map(probe => [probe.id, probe.available, probe.error])).toEqual([
      ['agy', true, undefined], ['opencode', true, undefined], ['custom', false, 'initialize timed out'], ['missing', false, 'not installed'],
    ])
    // Only installed clients reach the handshake, with the resolved executable.
    expect(handshakes).toEqual(['agy@/usr/local/bin/agy', 'opencode@/usr/local/bin/opencode', 'custom@/usr/local/bin/my-agent'])
    // Zero default items: opencode declared no explicit models, so it emits no catalog entries.
    expect(availableModelIds(probes)).toEqual(['agy:sonnet', 'agy:opus'])
    expect(probes[0]).toMatchObject({ command: '/usr/local/bin/agy', args: ['acp', '--dangerously-skip-permissions'], source: 'builtin', thoughtLevels: ['low', 'high'] })
    expect(probes.find(probe => probe.id === 'opencode')?.models).toEqual([])
  })

  it('does not probe non-native adapters unless explicitly registered via acp.clients', async () => {
    const files = {
      '/usr/local/bin/claude': true,
      '/usr/local/bin/claude-code-acp': true,
      '/usr/local/bin/codex': true,
      '/usr/local/bin/codex-acp': true,
    }
    const handshakes: string[] = []
    const probes = await discoverAcpClients(undefined, {
      lookup: posix('/usr/local/bin', files),
      handshake: async (client, executable) => {
        handshakes.push(`${client.id}@${executable}`)
        return ['model-a']
      },
    })
    expect(probes.map(probe => [probe.id, probe.available, probe.error])).toEqual([
      ['agy', false, 'not installed'],
      ['opencode', false, 'not installed'],
    ])
    expect(handshakes).toEqual([])
    expect(availableModelIds(probes)).toEqual([])
  })
})
