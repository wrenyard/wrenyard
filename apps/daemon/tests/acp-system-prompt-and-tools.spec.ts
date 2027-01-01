// ACP driver unit tests: first-turn systemPrompt injection, session/load resume deduplication,
// and standard ACP mcpServers bridging for declarative customTools (including worker `evidence`).
import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeAgent, messageChunk, type FakeAgentScript } from '@wrenyard/client-acp/testing'
import type { McpServerStdio } from '@wrenyard/client-acp'
import type { WrenyardServiceConfig } from '../lib/config/types.mts'
import { AgentExecutor, type AgentEvent, type AgentExecutorOptions, type AgentRunSpec } from '../lib/daemon/execution/index.mts'
import { ACP_CUSTOM_TOOLS_MCP_NAME } from '../lib/daemon/execution/drivers/acp/mcp-tool-bridge.mts'
import { createWorkerEvidenceTool } from '../lib/core/router/worker-evidence-tool.mts'
import { workerFiles } from '../lib/core/router/state-store.mts'
import type { RuntimeTodoRecord } from '../lib/core/router/types.mts'
import { startWorker, workerProtocol } from '../lib/core/router/worker-runner.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { runGit } from '../lib/core/vcs/git.mts'

vi.mock('../lib/core/vcs/git.mts', async original => ({ ...await original<object>(), runGit: vi.fn() }))

// Minimal valid 1x1 PNG image.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
  + '0000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
  'hex',
)

let dir: string
let stateRoot: string
const executors: AgentExecutor[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acp-driver-'))
  stateRoot = join(dir, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  vi.stubEnv('WRENYARD_EVIDENCE_HOME', join(dir, 'evidence'))
  vi.mocked(runGit).mockReset().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
})

afterEach(async () => {
  await Promise.all(executors.splice(0).map(executor => executor.shutdown()))
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

async function settle(turns = 20): Promise<void> {
  for (let index = 0; index < turns; index++) await new Promise(resolve => setTimeout(resolve, 2))
}

function createAcpExecutor(script: FakeAgentScript, options: Partial<AgentExecutorOptions> = {}) {
  const fake = fakeAgent({ ...script, holdPrompt: true })
  const config = {
    models: {
      default: { model: 'fake:default-model' },
      worker: { model: 'fake:default-model' },
    },
  } as WrenyardServiceConfig
  const executor = new AgentExecutor({
    readConfig: () => config,
    env: { ...process.env },
    resolveAcpClient: async client => client === 'fake'
      ? { id: 'fake', command: 'fake-agent', args: ['acp'], displayName: 'Fake', source: 'custom' }
      : undefined,
    acpTransport: () => fake.transport(),
    ...options,
  })
  executors.push(executor)
  return { executor, agent: fake.agent }
}

function makeSpec(overrides: Partial<AgentRunSpec> = {}): AgentRunSpec {
  return {
    modelChain: [{ model: 'fake:default-model', reasoningEffort: 'high' }],
    cwd: dir,
    prompt: 'Implement the requested change.',
    retention: 'keep',
    meta: {
      runId: 'run-acp-1',
      owner: { kind: 'session', ref: 'run-acp-1' },
      resultFilePath: join(dir, 'run', 'result.json'),
    },
    ...overrides,
  }
}

function firstPromptText(prompts: readonly { prompt: readonly { type: string; text?: string }[] }[]): string {
  return prompts[0]?.prompt.map(block => block.text ?? '').join('') ?? ''
}

interface McpRpcClient {
  request(method: string, params?: unknown): Promise<Record<string, unknown>>
  notify(method: string, params?: unknown): void
  close(): void
}

async function connectInProcessMcpBridge(scriptPath: string): Promise<McpRpcClient> {
  const mod = await import(`${pathToFileURL(scriptPath).href}?t=${Date.now()}-${Math.random()}`) as {
    runMcpBridge: (input: PassThrough, output: PassThrough, onExit?: () => void) => { shutdown(): void }
  }
  const input = new PassThrough()
  const output = new PassThrough()
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let buffer = ''
  output.on('data', (chunk: Buffer | string) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    for (;;) {
      const idx = buffer.indexOf('\n')
      if (idx === -1) break
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (typeof parsed.id === 'number') {
        const resolve = pending.get(parsed.id)
        if (resolve) {
          pending.delete(parsed.id)
          resolve(parsed)
        }
      }
    }
  })
  const bridge = mod.runMcpBridge(input, output)
  let nextId = 0
  return {
    request(method: string, params?: unknown) {
      const id = ++nextId
      return new Promise<Record<string, unknown>>(resolve => {
        pending.set(id, resolve)
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`)
      })
    },
    notify(method: string, params?: unknown) {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) })}\n`)
    },
    close() {
      bridge.shutdown()
      input.end()
      output.end()
    },
  }
}

describe('ACP driver systemPrompt injection', () => {
  it('prepends spec.systemPrompt on a new session while preserving promptFallbackFile and clean canonical turn prompt', async () => {
    const { executor, agent } = createAcpExecutor({
      sessionId: 'acp-fresh-1',
      prompt: [{ update: messageChunk('Done.') }],
    })
    const events: AgentEvent[] = []
    const fallbackFile = join(dir, 'worker-prompt.md')
    writeFileSync(fallbackFile, 'Full ticket prompt')
    const systemPrompt = [
      'Workspace (read-only): /example/workspace',
      'Before finishing, run `git status --porcelain`.',
      'Commit message hygiene rules.',
    ].join('\n')

    const handle = await executor.run(makeSpec({
      systemPrompt,
      prompt: 'Short ticket summary',
      promptFallbackFile: fallbackFile,
    }), { onEvent: event => events.push(event) })
    await settle()

    expect(agent.received['session/new']).toHaveLength(1)
    const sent = firstPromptText(agent.prompts)
    expect(sent).toContain('<system-instructions>')
    expect(sent).toContain(systemPrompt)
    expect(sent).toContain('</system-instructions>')
    expect(sent).toContain(`Use the read tool to load the complete ticket from this file, then carry out the task.\n${fallbackFile}`)
    expect(sent).toContain('Short ticket summary')
    expect(sent.indexOf(systemPrompt)).toBeLessThan(sent.indexOf('Short ticket summary'))

    agent.finishPrompt()
    expect(await handle.result).toMatchObject({ status: 'completed', exitCode: 0 })
    const turnStarted = events.find(event => event.type === 'turn.started')
    expect(turnStarted).toMatchObject({ type: 'turn.started', prompt: 'Short ticket summary' })
  })

  it('prepends spec.systemPrompt alongside promptFile on a new session and omits wrapper when systemPrompt is blank', async () => {
    const withFile = createAcpExecutor({ sessionId: 'acp-file-1', prompt: [{ update: messageChunk('Ok') }] })
    const promptFile = join(dir, 'fact-pack.json')
    writeFileSync(promptFile, '{}')
    const h1 = await withFile.executor.run(makeSpec({
      systemPrompt: 'Follow reviewer protocol.',
      prompt: 'Review the diff.',
      promptFile,
      meta: { runId: 'run-file-1', resultFilePath: join(dir, 'r1', 'result.json') },
    }))
    await settle()
    expect(firstPromptText(withFile.agent.prompts)).toBe(
      `<system-instructions>\nFollow reviewer protocol.\n</system-instructions>\n\nRead ${promptFile} first, then: Review the diff.`,
    )
    withFile.agent.finishPrompt()
    await h1.result

    const withoutSystem = createAcpExecutor({ sessionId: 'acp-plain-1', prompt: [{ update: messageChunk('Ok') }] })
    const h2 = await withoutSystem.executor.run(makeSpec({
      systemPrompt: '   ',
      prompt: 'Plain prompt only',
      meta: { runId: 'run-plain-1', resultFilePath: join(dir, 'r2', 'result.json') },
    }))
    await settle()
    expect(firstPromptText(withoutSystem.agent.prompts)).toBe('Plain prompt only')
    withoutSystem.agent.finishPrompt()
    await h2.result
  })

  it('does not re-inject spec.systemPrompt when resuming an existing session via session/load', async () => {
    const { executor, agent } = createAcpExecutor({
      loadableSessionId: 'acp-resumed-1',
      sessionId: 'acp-new-unused',
      prompt: [{ update: messageChunk('Continued.') }],
    })
    const systemPrompt = 'STATIC SYSTEM PROTOCOL THAT MUST NOT BE REPEATED ON RESUME'
    const handle = await executor.run(makeSpec({
      sessionHandle: 'acp-resumed-1',
      systemPrompt,
      prompt: 'Continue and fix the failing check.',
    }))
    await settle()

    expect(agent.received['session/load']).toHaveLength(1)
    expect(agent.received['session/new']).toBeUndefined()
    const sent = firstPromptText(agent.prompts)
    expect(sent).toBe('Continue and fix the failing check.')
    expect(sent).not.toContain(systemPrompt)
    expect(sent).not.toContain('<system-instructions>')

    agent.finishPrompt()
    expect(await handle.result).toMatchObject({ status: 'completed', sessionHandle: 'acp-resumed-1' })
  })

  it('injects full worker systemPrompt and bridges evidence when launched through startWorker', async () => {
    const { executor, agent } = createAcpExecutor({
      sessionId: 'acp-worker-1',
      prompt: [{ update: messageChunk('Committed.') }],
    })
    const workspace = join(dir, 'workspace')
    const worktree = join(dir, 'worktree')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    const todoId = '11223344'
    const ticket = TicketBoard.run(workspace, false, board => {
      const created = board.create({
        type: 'task',
        title: 'Add ACP system prompt check',
        project: 'demo',
        description: 'Ensure worker receives protocol and evidence tool.',
        ac: [{ title: 'Screenshot check', description: 'Capture preview screenshot.' }],
      })
      return board.claim(created.key, { todo_id: todoId, worktree_id: todoId, branch: 'main' })
    })
    const todo = {
      id: todoId,
      ticket_key: ticket.key,
      project: 'demo',
      status: 'in_progress',
      attempt: 1,
      worktree_id: todoId,
      worktree_path: worktree,
      branch: 'main',
      base_sha: 'a'.repeat(40),
      candidate_commit: null,
      verified_commit: null,
      merged_commit: null,
      worker: {
        client: 'acp',
        model: 'fake:default-model',
        reasoning_effort: 'high',
        run_id: null,
        pid: null,
        started_at: new Date().toISOString(),
        finished_at: null,
        exit_code: null,
        ...workerFiles(ticket.key, todoId, 1),
      },
      error: null,
      blocked_reason: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as unknown as RuntimeTodoRecord

    await startWorker(workspace, ticket, todo, executor, undefined, undefined, undefined, undefined, undefined, undefined, undefined, [{ model: 'fake:default-model', reasoningEffort: 'high' }])
    await settle()

    const sent = firstPromptText(agent.prompts)
    expect(sent).toContain(workerProtocol)
    expect(sent).toContain(`Workspace (read-only): ${workspace}`)
    expect(sent).toContain('git status --porcelain')

    const newReq = agent.received['session/new']?.[0] as { mcpServers?: McpServerStdio[] } | undefined
    expect(newReq?.mcpServers).toHaveLength(1)
    expect(newReq?.mcpServers?.[0]?.name).toBe(ACP_CUSTOM_TOOLS_MCP_NAME)

    agent.finishPrompt()
    await vi.waitFor(() => expect(existsSync(todo.worker.result_file)).toBe(true))
  })
})

describe('ACP driver customTools MCP server bridge', () => {
  it('omits mcpServers when customTools is absent or empty', async () => {
    const { executor, agent } = createAcpExecutor({ sessionId: 'acp-no-tools', prompt: [{ update: messageChunk('Done') }] })
    const handle = await executor.run(makeSpec({ tools: { builtinTools: ['read'] } }))
    await settle()
    const newReq = agent.received['session/new']?.[0] as { mcpServers?: unknown[] } | undefined
    expect(newReq?.mcpServers).toEqual([])
    agent.finishPrompt()
    await handle.result
  })

  it('exposes evidence custom tool via standard ACP mcpServers, executes it over MCP JSON-RPC, and cleans up after the run', async () => {
    const worktree = join(dir, 'worktree')
    const evidenceDir = join(dir, 'ticket-evidence')
    const tempDir = join(dir, 'worker-tmp')
    mkdirSync(worktree, { recursive: true })
    mkdirSync(evidenceDir, { recursive: true })
    mkdirSync(tempDir, { recursive: true })
    const sourceShot = join(tempDir, 'preview.png')
    writeFileSync(sourceShot, TINY_PNG)

    const evidenceTool = createWorkerEvidenceTool({
      evidenceDir,
      acIds: ['ac1'],
      worktree,
      tempDir,
    })

    const { executor, agent } = createAcpExecutor({
      sessionId: 'acp-mcp-1',
      prompt: [{ update: messageChunk('Submitted evidence.') }],
    })
    const handle = await executor.run(makeSpec({
      cwd: worktree,
      tools: {
        builtinTools: ['read', 'bash'],
        customTools: [evidenceTool],
        // Worker runs set disableMcp: true to suppress ambient user MCP servers; declared customTools must still bridge.
        disableMcp: true,
      },
    }))
    await settle()

    const newReq = agent.received['session/new']?.[0] as { mcpServers?: McpServerStdio[] } | undefined
    expect(newReq?.mcpServers).toHaveLength(1)
    const server = newReq!.mcpServers![0]!
    expect(server.name).toBe(ACP_CUSTOM_TOOLS_MCP_NAME)
    expect(isAbsolute(server.command)).toBe(true)
    expect(server.args).toHaveLength(1)
    expect(server.env).toEqual([])
    const scriptPath = server.args[0]!
    expect(existsSync(scriptPath)).toBe(true)

    const mcp = await connectInProcessMcpBridge(scriptPath)
    try {
      const init = await mcp.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } })
      expect(init.result).toMatchObject({
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: ACP_CUSTOM_TOOLS_MCP_NAME },
      })

      mcp.notify('notifications/initialized')
      expect(await mcp.request('ping')).toEqual({ jsonrpc: '2.0', id: 2, result: {} })

      const listed = await mcp.request('tools/list')
      expect(listed.result).toMatchObject({
        tools: [
          expect.objectContaining({
            name: 'evidence',
            description: evidenceTool.description,
            inputSchema: expect.objectContaining({
              type: 'object',
              required: ['file', 'description'],
            }),
          }),
        ],
      })

      // Successful tool invocation writes archived media + Markdown description.
      const callOk = await mcp.request('tools/call', {
        name: 'evidence',
        arguments: { file: sourceShot, description: 'Verified rendered dashboard state.', ac: 'ac1' },
      })
      expect(callOk.result).toMatchObject({ isError: false })
      const textBlock = ((callOk.result as { content: { type: string; text: string }[] }).content)[0]!
      expect(JSON.parse(textBlock.text)).toMatchObject({ ok: true, ac: 'ac1', name: 'preview.png', bytes: TINY_PNG.length })
      expect(readFileSync(join(evidenceDir, 'ac', 'ac1', 'preview.png'))).toEqual(TINY_PNG)
      expect(readFileSync(join(evidenceDir, 'ac', 'ac1', 'preview.md'), 'utf8')).toBe('Verified rendered dashboard state.\n')

      // Domain validation error returns isError: true with actionable feedback instead of crashing.
      const callErr = await mcp.request('tools/call', {
        name: 'evidence',
        arguments: { file: sourceShot, description: 'Wrong AC.', ac: 'ac999' },
      })
      expect(callErr.result).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: expect.stringContaining('Available AC ids: ac1') }],
      })

      // Unknown tool and unknown method return standard JSON-RPC errors.
      const unknownTool = await mcp.request('tools/call', { name: 'missing_tool', arguments: {} })
      expect(unknownTool.error).toMatchObject({ code: -32602 })
      const unknownMethod = await mcp.request('resources/list')
      expect(unknownMethod.error).toMatchObject({ code: -32601 })
    } finally {
      mcp.close()
    }

    agent.finishPrompt()
    expect(await handle.result).toMatchObject({ status: 'completed', exitCode: 0 })
    // Bridge script temp directory is removed once the run settles.
    expect(existsSync(scriptPath)).toBe(false)
    expect(existsSync(dirname(scriptPath))).toBe(false)
  })

  it('passes mcpServers on session/load resume as well and supports external HTTP tool transports', async () => {
    const receivedCalls: Record<string, unknown>[] = []
    const externalServer = createServer(async (req, res) => {
      if (req.headers.authorization !== 'secret-token') {
        res.writeHead(403).end('forbidden')
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      receivedCalls.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([
        { type: 'text', text: 'Captured image' },
        { type: 'image', data: TINY_PNG.toString('base64'), mimeType: 'image/png' },
      ]))
    })
    externalServer.listen(0, '127.0.0.1')
    await once(externalServer, 'listening')
    const address = externalServer.address() as { port: number }

    try {
      const { executor, agent } = createAcpExecutor({
        loadableSessionId: 'acp-resumed-mcp',
        prompt: [{ update: messageChunk('Resumed with tools.') }],
      })
      const handle = await executor.run(makeSpec({
        sessionHandle: 'acp-resumed-mcp',
        systemPrompt: 'DO NOT REPEAT',
        prompt: 'Continue verification.',
        tools: {
          customTools: [{
            name: 'custom_http_tool',
            description: 'External HTTP custom tool',
            parameters: { type: 'object', properties: { query: { type: 'string' } } },
            transport: { url: `http://127.0.0.1:${address.port}/`, token: 'secret-token' },
          }],
        },
      }))
      await settle()

      const loadReq = agent.received['session/load']?.[0] as { mcpServers?: McpServerStdio[] } | undefined
      expect(loadReq?.mcpServers).toHaveLength(1)
      expect(firstPromptText(agent.prompts)).toBe('Continue verification.')
      // Token must not be leaked into ACP session/load params.
      expect(JSON.stringify(loadReq)).not.toContain('secret-token')

      const mcp = await connectInProcessMcpBridge(loadReq!.mcpServers![0]!.args[0]!)
      try {
        const res = await mcp.request('tools/call', { name: 'custom_http_tool', arguments: { query: 'status' } })
        expect(res.result).toEqual({
          isError: false,
          content: [
            { type: 'text', text: 'Captured image' },
            { type: 'image', data: TINY_PNG.toString('base64'), mimeType: 'image/png' },
          ],
        })
        expect(receivedCalls).toHaveLength(1)
        expect(receivedCalls[0]).toMatchObject({ name: 'custom_http_tool', arguments: JSON.stringify({ query: 'status' }) })
      } finally {
        mcp.close()
      }

      agent.finishPrompt()
      expect(await handle.result).toMatchObject({ status: 'completed', sessionHandle: 'acp-resumed-mcp' })
    } finally {
      externalServer.close()
      externalServer.closeAllConnections()
    }
  })

  it('propagates MCP notifications/cancelled to abort an in-flight in-process custom tool call', async () => {
    let aborted = false
    let started!: () => void
    const toolStarted = new Promise<void>(resolve => { started = resolve })

    const { executor, agent } = createAcpExecutor({
      sessionId: 'acp-cancel-tool',
      prompt: [{ update: messageChunk('Done') }],
    })
    const handle = await executor.run(makeSpec({
      tools: {
        customTools: [{
          name: 'slow_tool',
          description: 'Waits for abort',
          execute: async (_args, { signal }) => {
            started()
            await new Promise<void>(resolve => {
              signal.addEventListener('abort', () => {
                aborted = true
                resolve()
              }, { once: true })
            })
            return { aborted: true }
          },
        }],
      },
    }))
    await settle()

    const newReq = agent.received['session/new']?.[0] as { mcpServers?: McpServerStdio[] } | undefined
    const mcp = await connectInProcessMcpBridge(newReq!.mcpServers![0]!.args[0]!)
    try {
      void mcp.request('tools/call', { name: 'slow_tool', arguments: {} })
      await toolStarted
      mcp.notify('notifications/cancelled', { requestId: 1 })
      await vi.waitFor(() => expect(aborted).toBe(true))
    } finally {
      mcp.close()
    }

    agent.finishPrompt()
    await handle.result
  })

  it('cleans up the temporary MCP bridge directory when session opening fails', async () => {
    let capturedScriptPath: string | undefined
    const fake = fakeAgent({
      loadableSessionId: 'only-this-id',
    }, {
      onSessionLoad: params => {
        const servers = params.mcpServers as McpServerStdio[] | undefined
        capturedScriptPath = servers?.[0]?.args[0]
      },
    })
    const config = {
      models: { default: { model: 'fake:default-model' }, worker: { model: 'fake:default-model' } },
    } as WrenyardServiceConfig
    const executor = new AgentExecutor({
      readConfig: () => config,
      env: { ...process.env },
      resolveAcpClient: async client => client === 'fake'
        ? { id: 'fake', command: 'fake-agent', args: ['acp'], displayName: 'Fake', source: 'custom' }
        : undefined,
      acpTransport: () => fake.transport(),
    })
    executors.push(executor)

    await expect(executor.run(makeSpec({
      sessionHandle: 'missing-session-id',
      tools: {
        customTools: [{
          name: 'noop_tool',
          description: 'Test tool',
          execute: async () => ({ ok: true }),
        }],
      },
    }))).rejects.toThrow()

    expect(capturedScriptPath).toBeTruthy()
    expect(existsSync(capturedScriptPath!)).toBe(false)
    expect(existsSync(dirname(capturedScriptPath!))).toBe(false)
  })
})
