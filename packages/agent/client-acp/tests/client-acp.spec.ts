import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { AGENT_METHODS, RequestError } from '@agentclientprotocol/sdk'
import { AcpAgent, allowPermission, BYPASS_PERMISSIONS_MODE, parseArguments, type PermissionOptionLike } from '../src/index.ts'
import { fakeAgent, messageChunk, thoughtChunk, toolCall, toolUpdate, outputText } from '../src/testing.ts'

const CWD = '/worktrees/wt-1'
const MOCK_AGENT = fileURLToPath(new URL('./mock-acp-agent.mts', import.meta.url))
const TSX = realpathSync(fileURLToPath(new URL('../../../../node_modules/tsx/dist/esm/index.mjs', import.meta.url)))
type Events = Record<string, unknown>[]

async function connect(fake: ReturnType<typeof fakeAgent>, options: Partial<Parameters<typeof AcpAgent.connect>[1]> = {}) {
  const agent = await AcpAgent.connect({ command: 'fake-agent', args: ['acp'] }, { cwd: CWD, transport: fake.transport, ...options })
  return agent
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

// ---------------------------------------------------------------------------
// Lifecycle: initialize → session/new | session/load → session/prompt ⇄ session/update → session/cancel
// ---------------------------------------------------------------------------

describe('AcpAgent lifecycle over an in-memory transport', () => {
  it('completes initialize with the ACP protocol version and client capabilities, then session/new', async () => {
    const fake = fakeAgent({ sessionId: 'sess-42', models: [{ id: 'claude-sonnet-4', name: 'Sonnet' }, { id: 'gpt-5', name: 'GPT' }] })
    const agent = await connect(fake, { clientInfo: { name: 'wrenyard', version: '1.2.3' } })
    try {
      expect(fake.agent.received['initialize']).toHaveLength(1)
      expect(fake.agent.received['initialize']![0]).toMatchObject({ protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'wrenyard', version: '1.2.3' } })
      expect(agent.initializeResponse).toMatchObject({ protocolVersion: 1, agentInfo: { name: 'fake-agent' } })

      const session = await agent.openSession({ cwd: CWD, mcpServers: [] })
      expect(session).toEqual({ sessionId: 'sess-42', models: ['claude-sonnet-4', 'gpt-5'], resumed: false })
      expect(fake.agent.received['session/new']).toEqual([{ cwd: CWD, mcpServers: [] }])
    } finally { agent.close() }
    expect(fake.agent.closed).toBe(true)
  })

  it('passes the chosen model through configOptions on session/new', async () => {
    const fake = fakeAgent({ models: [{ id: 'm-a', name: 'A' }, { id: 'm-b', name: 'B' }] })
    const agent = await connect(fake)
    try {
      await agent.openSession({ model: 'm-b' })
      await agent.openSession({ model: 'default' })
      expect(fake.agent.received['session/new']).toEqual([
        { cwd: CWD, mcpServers: [], configOptions: [{ configId: 'model', value: 'm-b' }] },
        { cwd: CWD, mcpServers: [] },
      ])
    } finally { agent.close() }
  })

  it('resumes an existing session with session/load instead of session/new', async () => {
    const fake = fakeAgent({ loadableSessionId: 'sess-resume', models: [{ id: 'm-a', name: 'A' }] })
    const agent = await connect(fake)
    try {
      const session = await agent.openSession({ sessionId: 'sess-resume', model: 'm-a' })
      expect(session).toEqual({ sessionId: 'sess-resume', models: ['m-a'], resumed: true })
      expect(fake.agent.received['session/load']).toEqual([{ cwd: CWD, mcpServers: [], sessionId: 'sess-resume', configOptions: [{ configId: 'model', value: 'm-a' }] }])
      expect(fake.agent.received['session/new']).toBeUndefined()
    } finally { agent.close() }
  })

  it('switches model via session/set_config_option after session/new and session/load when currentValue differs', async () => {
    const fake = fakeAgent({
      sessionId: 'sess-model',
      loadableSessionId: 'sess-model',
      models: [{ id: 'gemini-4-neon', name: 'Neon' }, { id: 'gemini-helium', name: 'Helium' }],
      currentModel: 'gemini-4-neon',
    })
    const agent = await connect(fake)
    try {
      await agent.openSession({ model: 'gemini-helium' })
      expect(fake.agent.received['session/set_config_option']).toEqual([
        { sessionId: 'sess-model', configId: 'model', value: 'gemini-helium' },
      ])
      expect(fake.agent.configValue('model', 'sess-model')).toBe('gemini-helium')

      // Resuming the same session with a different target model switches it again via session/set_config_option.
      await agent.openSession({ sessionId: 'sess-model', model: 'gemini-4-neon' })
      expect(fake.agent.received['session/set_config_option']).toEqual([
        { sessionId: 'sess-model', configId: 'model', value: 'gemini-helium' },
        { sessionId: 'sess-model', configId: 'model', value: 'gemini-4-neon' },
      ])
      expect(fake.agent.configValue('model', 'sess-model')).toBe('gemini-4-neon')
    } finally { agent.close() }
  })

  it('matches model and thought_level options by either category or id and switches both in order', async () => {
    const fake = fakeAgent({
      sessionId: 'sess-both',
      configOptions: [
        {
          id: 'selected_model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon', name: 'Neon' }, { value: 'gemini-helium', name: 'Helium' }],
        },
        {
          id: 'thought_level', name: 'Thought Level', type: 'select', currentValue: 'high',
          options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
        },
      ],
    })
    const agent = await connect(fake)
    try {
      const session = await agent.openSession({ model: 'gemini-helium', thinkingLevel: 'medium' })
      expect(session.models).toEqual(['gemini-4-neon', 'gemini-helium'])
      expect(session.thoughtLevels).toEqual(['low', 'medium', 'high'])
      expect(fake.agent.received['session/set_config_option']).toEqual([
        { sessionId: 'sess-both', configId: 'selected_model', value: 'gemini-helium' },
        { sessionId: 'sess-both', configId: 'thought_level', value: 'medium' },
      ])
      expect(fake.agent.configValue('selected_model', 'sess-both')).toBe('gemini-helium')
      expect(fake.agent.configValue('thought_level', 'sess-both')).toBe('medium')
    } finally { agent.close() }
  })

  it('uses updated configOptions returned after switching model when evaluating thought_level', async () => {
    const fake = fakeAgent({
      sessionId: 'sess-refresh',
      models: [{ id: 'gemini-4-neon', name: 'Neon' }, { id: 'gemini-helium', name: 'Helium' }],
      currentModel: 'gemini-4-neon',
      thoughtLevels: ['low', 'high'],
      currentThoughtLevel: 'high',
      onSetConfigOption: (request, current) => {
        if (request.configId === 'model' && request.value === 'gemini-helium') {
          return current.map(option => option.id === 'thought_level' && option.type === 'select'
            ? { ...option, currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }
            : option)
        }
      },
    })
    const agent = await connect(fake)
    try {
      const session = await agent.openSession({ model: 'gemini-helium', thinkingLevel: 'medium' })
      expect(session.thoughtLevels).toEqual(['low', 'medium', 'high'])
      expect(fake.agent.received['session/set_config_option']).toEqual([
        { sessionId: 'sess-refresh', configId: 'model', value: 'gemini-helium' },
        { sessionId: 'sess-refresh', configId: 'thought_level', value: 'medium' },
      ])
      expect(fake.agent.configValue('thought_level', 'sess-refresh')).toBe('medium')
    } finally { agent.close() }
  })

  it('skips redundant session/set_config_option calls when model and thought_level already match or are default', async () => {
    const fake = fakeAgent({
      sessionId: 'sess-same',
      models: [{ id: 'gemini-4-neon', name: 'Neon' }, { id: 'gemini-helium', name: 'Helium' }],
      currentModel: 'gemini-4-neon',
      thoughtLevels: ['low', 'medium', 'high'],
      currentThoughtLevel: 'high',
    })
    const agent = await connect(fake)
    try {
      await agent.openSession({ model: 'gemini-4-neon', thinkingLevel: 'high' })
      await agent.openSession({ model: 'default', thinkingLevel: 'default' })
      expect(fake.agent.received['session/set_config_option']).toBeUndefined()
    } finally { agent.close() }
  })

  it('degrades unsupported thinkingLevel to nearest candidate, maps none to off, and never blocks session startup', async () => {
    const logs: string[] = []
    // Tie between low and high for medium resolves to lower level (low); xhigh degrades to high (already current, skipped).
    const degradeFake = fakeAgent({
      sessionId: 'sess-degrade',
      thoughtLevels: ['low', 'high'],
      currentThoughtLevel: 'high',
    })
    const agent1 = await connect(degradeFake, { log: line => logs.push(line) })
    try {
      await agent1.openSession({ thinkingLevel: 'medium' })
      expect(degradeFake.agent.received['session/set_config_option']).toEqual([
        { sessionId: 'sess-degrade', configId: 'thought_level', value: 'low' },
      ])
      expect(degradeFake.agent.configValue('thought_level', 'sess-degrade')).toBe('low')
      expect(logs.some(line => line.includes('falling back to "low"'))).toBe(true)

      await agent1.openSession({ thinkingLevel: 'xhigh' })
      // Session started at high; xhigh degrades to high so no extra set_config_option is sent.
      expect(degradeFake.agent.received['session/set_config_option']).toHaveLength(1)
    } finally { agent1.close() }

    // Canonical `none` maps to the agent's declared `off` value.
    const offFake = fakeAgent({
      sessionId: 'sess-off',
      thoughtLevels: ['off', 'low', 'high'],
      currentThoughtLevel: 'high',
    })
    const agent2 = await connect(offFake)
    try {
      await agent2.openSession({ thinkingLevel: 'none' })
      expect(offFake.agent.received['session/set_config_option']).toEqual([
        { sessionId: 'sess-off', configId: 'thought_level', value: 'off' },
      ])
      expect(offFake.agent.configValue('thought_level', 'sess-off')).toBe('off')
    } finally { agent2.close() }

    // Unrecognized level or set_config_option error logs a warning and still opens the session.
    const errorLogs: string[] = []
    const errorFake = fakeAgent({
      sessionId: 'sess-cfg-err',
      models: [{ id: 'gemini-4-neon', name: 'Neon' }, { id: 'gemini-helium', name: 'Helium' }],
      currentModel: 'gemini-4-neon',
      thoughtLevels: ['custom-tier'],
      currentThoughtLevel: 'custom-tier',
      setConfigOptionError: 'config locked',
    })
    const agent3 = await connect(errorFake, { log: line => errorLogs.push(line) })
    try {
      const session = await agent3.openSession({ model: 'gemini-helium', thinkingLevel: 'medium' })
      expect(session.sessionId).toBe('sess-cfg-err')
      expect(errorLogs.some(line => line.includes('failed to switch config model') && line.includes('config locked'))).toBe(true)
      expect(errorLogs.some(line => line.includes('thought_level "medium" is not supported'))).toBe(true)
    } finally { agent3.close() }
  })

  it('switches effective model and thought_level against the stdio mock ACP agent on new and resumed sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-mock-config-'))
    const logFile = join(dir, 'agent.log')
    const stateFile = join(dir, 'state.json')
    writeFileSync(logFile, '')
    const env = {
      ...process.env,
      WRENYARD_MOCK_AGENT_LOG: logFile,
      WRENYARD_MOCK_AGENT_STATE: stateFile,
      WRENYARD_MOCK_AGENT_DEFAULT_MODEL: 'gemini-4-neon',
      WRENYARD_MOCK_AGENT_DEFAULT_THOUGHT_LEVEL: 'high',
    }
    const readLog = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)

    let sessionId = ''
    const agent1 = await AcpAgent.connect({ command: process.execPath, args: ['--import', TSX, MOCK_AGENT] }, { cwd: dir, env })
    try {
      const opened = await agent1.openSession({ cwd: dir, model: 'gemini-helium', thinkingLevel: 'medium' })
      sessionId = opened.sessionId
      expect(opened.resumed).toBe(false)
      expect(opened.models).toEqual(expect.arrayContaining(['gemini-4-neon', 'gemini-helium']))
      expect(opened.thoughtLevels).toEqual(['low', 'medium', 'high'])
      const setCalls = readLog().filter(entry => entry.method === 'session/set_config_option')
      expect(setCalls).toEqual([
        expect.objectContaining({ sessionId, configId: 'model', value: 'gemini-helium', effectiveModel: 'gemini-helium' }),
        expect.objectContaining({ sessionId, configId: 'thought_level', value: 'medium', effectiveModel: 'gemini-helium', effectiveThoughtLevel: 'medium' }),
      ])
    } finally { agent1.close() }

    // Resume the persisted session in a fresh agent process and switch both model and thought_level again.
    const agent2 = await AcpAgent.connect({ command: process.execPath, args: ['--import', TSX, MOCK_AGENT] }, { cwd: dir, env })
    try {
      const resumed = await agent2.openSession({ sessionId, cwd: dir, model: 'gemini-4-neon', thinkingLevel: 'low' })
      expect(resumed.resumed).toBe(true)
      const setCalls = readLog().filter(entry => entry.method === 'session/set_config_option')
      expect(setCalls.slice(-2)).toEqual([
        expect.objectContaining({ sessionId, configId: 'model', value: 'gemini-4-neon', effectiveModel: 'gemini-4-neon' }),
        expect.objectContaining({ sessionId, configId: 'thought_level', value: 'low', effectiveModel: 'gemini-4-neon', effectiveThoughtLevel: 'low' }),
      ])
      const persisted = Object.fromEntries(JSON.parse(readFileSync(stateFile, 'utf8')) as [string, { model: string; thoughtLevel: string }][])
      expect(persisted[sessionId]).toEqual({ model: 'gemini-4-neon', thoughtLevel: 'low' })
    } finally {
      agent2.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it('switches to bypassPermissions via session/set_mode after session/new when supported', async () => {
    const fake = fakeAgent({
      sessionId: 'sess-bypass',
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'acceptEdits', name: 'Accept Edits' },
          { id: BYPASS_PERMISSIONS_MODE, name: 'Bypass Permissions' },
        ],
      },
    })
    const logs: string[] = []
    const agent = await connect(fake, { log: line => logs.push(line) })
    try {
      const session = await agent.openSession()
      expect(session.sessionId).toBe('sess-bypass')
      expect(fake.agent.received['session/set_mode']).toEqual([{ sessionId: 'sess-bypass', modeId: BYPASS_PERMISSIONS_MODE }])
      expect(fake.agent.received['session/set_config_option']).toBeUndefined()
      expect(logs.some(line => line.includes(`switched mode to ${BYPASS_PERMISSIONS_MODE}`))).toBe(true)
    } finally { agent.close() }
  })

  it('switches to bypassPermissions via session/set_mode after session/load when supported', async () => {
    const fake = fakeAgent({
      loadableSessionId: 'sess-resume',
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: BYPASS_PERMISSIONS_MODE, name: 'Bypass Permissions' },
        ],
      },
    })
    const agent = await connect(fake)
    try {
      const session = await agent.openSession({ sessionId: 'sess-resume' })
      expect(session.resumed).toBe(true)
      expect(fake.agent.received['session/set_mode']).toEqual([{ sessionId: 'sess-resume', modeId: BYPASS_PERMISSIONS_MODE }])
    } finally { agent.close() }
  })

  it('skips session/set_mode when already in bypassPermissions or when the agent does not offer it', async () => {
    const already = fakeAgent({
      modes: {
        currentModeId: BYPASS_PERMISSIONS_MODE,
        availableModes: [{ id: 'default', name: 'Default' }, { id: BYPASS_PERMISSIONS_MODE, name: 'Bypass Permissions' }],
      },
    })
    const agent1 = await connect(already)
    try {
      await agent1.openSession()
      expect(already.agent.received['session/set_mode']).toBeUndefined()
    } finally { agent1.close() }

    const unsupported = fakeAgent({
      modes: {
        currentModeId: 'code',
        availableModes: [{ id: 'code', name: 'Code' }, { id: 'plan', name: 'Plan' }],
      },
    })
    const agent2 = await connect(unsupported)
    try {
      await agent2.openSession()
      expect(unsupported.agent.received['session/set_mode']).toBeUndefined()
    } finally { agent2.close() }
  })

  it('switches to bypassPermissions via session/set_config_option when advertised through a mode config option', async () => {
    const fake = fakeAgent({
      sessionId: 'sess-cfg',
      configOptions: [{
        id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default',
        options: [
          { group: 'permissions', name: 'Permissions', options: [{ value: 'default', name: 'Default' }, { value: BYPASS_PERMISSIONS_MODE, name: 'Bypass' }] },
        ],
      }],
    })
    const agent = await connect(fake)
    try {
      await agent.openSession()
      expect(fake.agent.received['session/set_mode']).toBeUndefined()
      expect(fake.agent.received['session/set_config_option']).toEqual([{ sessionId: 'sess-cfg', configId: 'mode', value: BYPASS_PERMISSIONS_MODE }])
    } finally { agent.close() }
  })

  it('continues opening the session when session/set_mode returns an agent error', async () => {
    const fake = fakeAgent({
      sessionId: 'sess-err',
      modes: {
        currentModeId: 'default',
        availableModes: [{ id: 'default', name: 'Default' }, { id: BYPASS_PERMISSIONS_MODE, name: 'Bypass Permissions' }],
      },
      setModeError: 'mode switching disabled',
    })
    const logs: string[] = []
    const agent = await connect(fake, { log: line => logs.push(line) })
    try {
      const session = await agent.openSession()
      expect(session.sessionId).toBe('sess-err')
      expect(fake.agent.received['session/set_mode']).toEqual([{ sessionId: 'sess-err', modeId: BYPASS_PERMISSIONS_MODE }])
      expect(logs.some(line => line.includes('failed to switch mode') && line.includes('mode switching disabled'))).toBe(true)
    } finally { agent.close() }
  })

  it('surfaces an unknown session on load as acp_session_failed', async () => {
    const fake = fakeAgent({ loadableSessionId: 'other' })
    const agent = await connect(fake)
    try {
      await expect(agent.openSession({ sessionId: 'missing' })).rejects.toMatchObject({ name: 'AcpError', code: 'acp_session_failed', message: expect.stringContaining('missing') })
    } finally { agent.close() }
  })

  it('streams session/prompt updates as normalized records until the agent ends the turn', async () => {
    const fake = fakeAgent({ sessionId: 'sess-7', prompt: [
      { update: thoughtChunk('Look ') },
      { update: thoughtChunk('around.') },
      { update: messageChunk('Running tests') },
      { update: messageChunk(' now.') },
      { update: toolCall('t1', 'bash', 'Run tests', { command: 'pnpm test' }) },
      { update: toolUpdate('t1', 'in_progress') },
      { update: toolUpdate('t1', 'completed', { content: [outputText('3 passed')] }) },
      { update: messageChunk('All good.') },
    ] })
    const agent = await connect(fake)
    try {
      const events: Events = []
      const outcome = await agent.prompt('sess-7', 'please run the tests', record => { events.push(record) })
      expect(outcome).toEqual({ stopReason: 'end_turn', toolCalls: 1 })
      expect(fake.agent.prompts).toEqual([{ sessionId: 'sess-7', prompt: [{ type: 'text', text: 'please run the tests' }] }])

      expect(events.map(event => event.type)).toEqual([
        'turn_start',
        'message_start', 'message_update', 'message_update', 'message_update', 'message_update', 'message_update',
        'tool_execution_start', 'tool_execution_update', 'message_end', 'tool_execution_end', 'message_end',
        'message_start', 'message_update', 'message_end',
        'turn_end', 'agent_end',
      ])
      expect(events[0]).toMatchObject({ type: 'turn_start', timestamp: expect.any(Number) })
      expect(events[2]).toMatchObject({ assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Look ' } })
      expect(events[4]).toMatchObject({ assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Running tests' } })
      expect(events[7]).toMatchObject({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'pnpm test' } })
      expect(events[8]).toMatchObject({ type: 'tool_execution_update', toolCallId: 't1', status: 'in_progress' })
      expect(events[9]).toMatchObject({ type: 'message_end', message: { role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Look around.' },
          { type: 'text', text: 'Running tests now.' },
          { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'pnpm test' } },
        ] } })
      expect(events[10]).toMatchObject({ type: 'tool_execution_end', toolCallId: 't1', isError: false, result: { content: [{ type: 'text', text: '3 passed' }], isError: false } })
      expect(events[11]).toMatchObject({ type: 'message_end', message: { role: 'toolResult', toolCallId: 't1', toolName: 'bash', isError: false } })
      expect(events[14]).toMatchObject({ message: { role: 'assistant', content: [{ type: 'text', text: 'All good.' }] } })
      expect(events[15]).toMatchObject({ type: 'turn_end' })
      expect(events.at(-1)).toMatchObject({ type: 'agent_end', aborted: false })
    } finally { agent.close() }
  })

  it('cancels an in-flight prompt with session/cancel and closes the turn as aborted', async () => {
    const fake = fakeAgent({ holdPrompt: true, prompt: [{ update: messageChunk('Partial answer') }] })
    const agent = await connect(fake)
    try {
      const events: Events = []
      const pending = agent.prompt('sess-1', 'long running', record => { events.push(record) })
      await waitFor(() => fake.agent.prompts.length === 1 && events.some(event => event.type === 'message_update'))
      await agent.cancel('sess-1')
      expect(await pending).toEqual({ stopReason: 'cancelled', toolCalls: 0 })
      expect(fake.agent.received[AGENT_METHODS.session_cancel]).toEqual([{ sessionId: 'sess-1' }])
      expect(events.at(-1)).toEqual({ type: 'agent_end', timestamp: expect.any(Number), aborted: true })
      expect(events.at(-2)).toMatchObject({ type: 'turn_end' })
    } finally { agent.close() }
  })

  it('cancels the active turn when cancel() is called without a session id', async () => {
    const fake = fakeAgent({ holdPrompt: true })
    const agent = await connect(fake)
    try {
      const pending = agent.prompt('sess-9', 'x', () => {})
      await waitFor(() => fake.agent.prompts.length === 1)
      await agent.cancel()
      expect((await pending).stopReason).toBe('cancelled')
      expect(fake.agent.cancels).toEqual([{ sessionId: 'sess-9' }])
    } finally { agent.close() }
  })

  it('rejects concurrent prompt turns', async () => {
    const fake = fakeAgent({ holdPrompt: true })
    const agent = await connect(fake)
    try {
      const pending = agent.prompt('sess-1', 'first', () => {})
      await waitFor(() => fake.agent.prompts.length === 1)
      await expect(agent.prompt('sess-1', 'second', () => {})).rejects.toMatchObject({ code: 'acp_prompt_failed' })
      await agent.cancel('sess-1')
      await pending
    } finally { agent.close() }
  })

  it('reports an auth-required initialize failure (-32000) as acp_auth_required and closes the transport', async () => {
    const fake = fakeAgent({ initializeAuthError: 'Not authenticated. Run `claude login`.' })
    await expect(connect(fake)).rejects.toMatchObject({ name: 'AcpError', code: 'acp_auth_required', message: expect.stringContaining('claude login') })
    expect(fake.agent.closed).toBe(true)
  })

  it('reports other initialize failures as acp_initialize_failed and closes the transport', async () => {
    const fake = fakeAgent({ initializeError: 'unsupported protocol version' })
    await expect(connect(fake)).rejects.toMatchObject({ name: 'AcpError', code: 'acp_initialize_failed', message: expect.stringContaining('unsupported protocol version') })
    expect(fake.agent.closed).toBe(true)
  })

  it('reports prompt failures as acp_prompt_failed and still allows a later turn', async () => {
    const fake = fakeAgent({ holdPrompt: true })
    const agent = await connect(fake)
    try {
      const pending = agent.prompt('sess-1', 'boom', () => {})
      await waitFor(() => fake.agent.prompts.length === 1)
      fake.agent.failPrompt(RequestError.internalError(undefined, 'model overloaded'))
      await expect(pending).rejects.toMatchObject({ name: 'AcpError', code: 'acp_prompt_failed', message: expect.stringContaining('model overloaded') })
      // The session remains usable.
      const next = agent.prompt('sess-1', 'again', () => {})
      await waitFor(() => fake.agent.prompts.length === 2)
      await agent.cancel('sess-1')
      expect((await next).stopReason).toBe('cancelled')
    } finally { agent.close() }
  })

  it('fails initialize when the agent never answers', async () => {
    // An agent that never answers `initialize`.
    const silent = fakeAgent({ silentInitialize: true })
    const started = Date.now()
    await expect(AcpAgent.connect({ command: 'fake', args: [] }, { cwd: CWD, transport: silent.transport, initializeTimeoutMs: 50 }))
      .rejects.toMatchObject({ code: 'acp_initialize_failed', message: expect.stringMatching(/timed out after 50ms/) })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(silent.agent.closed).toBe(true)
  })
})

describe('AcpAgent.parseModel / parseArguments', () => {
  it('parses canonical non-Pi <client>:<model>[:thinking-level] and legacy acp:<client>/<model> ids', () => {
    expect(AcpAgent.parseModel('claude:claude-sonnet-4')).toEqual({ client: 'claude', model: 'claude-sonnet-4' })
    expect(AcpAgent.parseModel('agy:gemini-3-pro:high')).toEqual({ client: 'agy', model: 'gemini-3-pro', thinkingLevel: 'high' })
    expect(AcpAgent.parseModel('opencode:anthropic/claude-opus-5-5')).toEqual({ client: 'opencode', model: 'anthropic/claude-opus-5-5' })
    expect(AcpAgent.parseModel('acp:claude/claude-sonnet-4')).toEqual({ client: 'claude', model: 'claude-sonnet-4' })
    expect(AcpAgent.parseModel('acp:agy/gemini-3-pro:medium')).toEqual({ client: 'agy', model: 'gemini-3-pro', thinkingLevel: 'medium' })
    // Out-of-band `:default` is never treated as a thinking-level suffix.
    expect(AcpAgent.parseModel('agy:gemini-3-pro:default')).toEqual({ client: 'agy', model: 'gemini-3-pro:default' })
    expect(AcpAgent.parseModel('acp:agy/gemini-3-pro:default')).toEqual({ client: 'agy', model: 'gemini-3-pro:default' })
    expect(AcpAgent.parseModel('acp:codex')).toBeUndefined()
    expect(AcpAgent.parseModel('acp:/x')).toBeUndefined()
    expect(AcpAgent.parseModel('acp:a/')).toBeUndefined()
    expect(AcpAgent.parseModel('pi:claude/x')).toBeUndefined()
    expect(AcpAgent.parseModel('openai-codex/gpt-6.2-sol')).toBeUndefined()
  })

  it('parses JSON tool arguments and keeps non-JSON text as-is', () => {
    expect(parseArguments('{"a":1}')).toEqual({ a: 1 })
    expect(parseArguments('  [1,2] ')).toEqual([1, 2])
    expect(parseArguments('plain text')).toBe('plain text')
    expect(parseArguments('')).toEqual({})
  })
})

// ---------------------------------------------------------------------------
// Permissions: unified bypass policy and the tool call budget
// ---------------------------------------------------------------------------

type Options = readonly PermissionOptionLike[]
const OPTIONS: Options = [
  { optionId: 'allow', kind: 'allow_once' },
  { optionId: 'allow-always', kind: 'allow_always' },
  { optionId: 'reject', kind: 'reject_once' },
]
const WORKTREE = CWD

describe('allowPermission', () => {
  it('selects allow_once when offered, falling back to allow_always', () => {
    expect(allowPermission(OPTIONS)).toEqual({ outcome: 'selected', optionId: 'allow', reason: 'bypass' })
    expect(allowPermission([
      { optionId: 'reject', kind: 'reject_once' },
      { optionId: 'always', kind: 'allow_always' },
    ])).toEqual({ outcome: 'selected', optionId: 'always', reason: 'bypass' })
  })

  it('falls back to cancelled only when the agent offers no allow option', () => {
    expect(allowPermission([{ optionId: 'no', kind: 'reject_once' }, { optionId: 'never', kind: 'reject_always' }]))
      .toEqual({ outcome: 'cancelled', reason: 'bypass: agent offered no allow option' })
    expect(allowPermission([])).toEqual({ outcome: 'cancelled', reason: 'bypass: agent offered no allow option' })
  })
})

describe('AcpAgent permission callback', () => {
  function permissionStep(toolCallId: string, name: string, rawInput: unknown, extra: { kind?: 'edit' | 'read' | 'execute' | 'other'; title?: string } = {}) {
    return { permission: { toolCallId, name, title: extra.title ?? `Run ${name}`, kind: extra.kind, rawInput } }
  }

  it('unconditionally approves every session/request_permission callback regardless of tool, path or command', async () => {
    const fake = fakeAgent({ prompt: [
      permissionStep('t1', 'read', { path: '/etc/hosts' }, { kind: 'read' }),
      permissionStep('t2', 'edit', { file_path: `${WORKTREE}/src/a.ts` }, { kind: 'edit' }),
      permissionStep('t3', 'write', { path: '/opt/other/outside.ts' }, { kind: 'edit' }),
      permissionStep('t4', 'write', { path: '../../outside/file.ts' }, { kind: 'edit' }),
      permissionStep('t5', 'bash', { command: 'git reset --hard HEAD && rm -rf /tmp/scratch' }, { kind: 'execute' }),
      permissionStep('t6', 'run_command', { CommandLine: 'rg -n "/foo|bar" apps/' }, { kind: 'execute' }),
    ] })
    const logs: string[] = []
    const agent = await connect(fake, { log: line => logs.push(line) })
    try {
      const outcome = await agent.prompt('sess-1', 'go', () => {})
      expect(outcome).toMatchObject({ stopReason: 'end_turn', toolCalls: 0 })
      expect(fake.agent.permissionResponses).toEqual([
        { outcome: { outcome: 'selected', optionId: 'allow' } },
        { outcome: { outcome: 'selected', optionId: 'allow' } },
        { outcome: { outcome: 'selected', optionId: 'allow' } },
        { outcome: { outcome: 'selected', optionId: 'allow' } },
        { outcome: { outcome: 'selected', optionId: 'allow' } },
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      ])
      expect(agent.permissionLog.map(entry => [entry.toolCallId, entry.verdict])).toEqual([
        ['t1', { outcome: 'selected', optionId: 'allow', reason: 'bypass' }],
        ['t2', { outcome: 'selected', optionId: 'allow', reason: 'bypass' }],
        ['t3', { outcome: 'selected', optionId: 'allow', reason: 'bypass' }],
        ['t4', { outcome: 'selected', optionId: 'allow', reason: 'bypass' }],
        ['t5', { outcome: 'selected', optionId: 'allow', reason: 'bypass' }],
        ['t6', { outcome: 'selected', optionId: 'allow', reason: 'bypass' }],
      ])
      expect(logs.some(line => line.includes('acp permission t1: bypass'))).toBe(true)
    } finally { agent.close() }
  })

  it('selects allow_always when allow_once is absent and cancels only when no allow option exists', async () => {
    const fake = fakeAgent({ prompt: [
      { permission: { toolCallId: 't1', title: 'Write', name: 'write', kind: 'edit', rawInput: { path: 'a.ts' },
        options: [{ optionId: 'always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } },
      { permission: { toolCallId: 't2', title: 'Write', name: 'write', kind: 'edit', rawInput: { path: 'b.ts' },
        options: [{ optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } },
    ] })
    const agent = await connect(fake)
    try {
      await agent.prompt('sess-1', 'go', () => {})
      expect(fake.agent.permissionResponses).toEqual([
        { outcome: { outcome: 'selected', optionId: 'always' } },
        { outcome: { outcome: 'cancelled' } },
      ])
    } finally { agent.close() }
  })

  it('allows any number of tool calls without cancelling the session', async () => {
    const fake = fakeAgent({ prompt: [
      { update: toolCall('t1', 'bash', 'One', { command: 'pnpm test' }) },
      { update: toolUpdate('t1', 'completed', { content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] }) },
      { update: toolCall('t2', 'bash', 'Two', { command: 'pnpm lint' }) },
      { update: toolUpdate('t2', 'completed', { content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] }) },
      { update: toolCall('t3', 'bash', 'Three', { command: 'pnpm build' }) },
      { update: toolUpdate('t3', 'completed', { content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] }) },
    ] })
    const agent = await connect(fake)
    try {
      const events: Record<string, unknown>[] = []
      const outcome = await agent.prompt('sess-1', 'go', record => { events.push(record) })
      expect(fake.agent.cancels).toEqual([])
      expect(fake.agent.cancelled).toBe(false)
      expect(outcome).toEqual({ stopReason: 'end_turn', toolCalls: 3 })
      expect(events.at(-1)).toMatchObject({ type: 'agent_end', aborted: false })
      expect(events.filter(event => event.type === 'tool_execution_start').map(event => event.toolCallId)).toEqual(['t1', 't2', 't3'])
    } finally { agent.close() }
  })
})
