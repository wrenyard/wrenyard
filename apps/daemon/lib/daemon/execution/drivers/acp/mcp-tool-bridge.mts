/**
 * Zero-dependency stdio MCP bridge for ACP custom tools.
 *
 * Translates declarative `AgentToolDefinition`s into a single standard ACP
 * `McpServerStdio` entry backed by a temporary self-contained Node ESM script
 * (works identically from source and from the single-file bundled daemon).
 * In-process `execute` handlers are served over a per-run authenticated
 * localhost HTTP bridge and torn down when the ACP run finishes or fails.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServerStdio } from '@wrenyard/client-acp'
import type { AgentToolDefinition } from '../../contract.mts'
import { openInProcessToolBridge, type InProcessToolBridge } from '../../in-process-tool-bridge.mts'

export const ACP_CUSTOM_TOOLS_MCP_NAME = 'wrenyard'

interface BridgedMcpTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
  readonly transport?: {
    readonly url: string
    readonly token?: string
  }
}

export interface AcpMcpToolBridge {
  readonly server: McpServerStdio
  readonly scriptPath: string
  close(): Promise<void>
}

function normalizeInputSchema(parameters: Readonly<Record<string, unknown>> | undefined): Readonly<Record<string, unknown>> {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return { type: 'object', properties: {} }
  }
  return {
    type: 'object',
    ...parameters,
  }
}

/**
 * Render a self-contained Node ESM script implementing MCP JSON-RPC 2.0 over
 * newline-delimited stdio (`initialize`, `ping`, `tools/list`, `tools/call`,
 * `notifications/initialized`, `notifications/cancelled`).
 */
export function renderAcpMcpBridgeScript(tools: readonly BridgedMcpTool[]): string {
  const serializedTools = JSON.stringify(tools)
  return [
    "import { realpathSync } from 'node:fs'",
    "import { request as httpRequest } from 'node:http'",
    "import { request as httpsRequest } from 'node:https'",
    "import { StringDecoder } from 'node:string_decoder'",
    "import { fileURLToPath } from 'node:url'",
    '',
    `const TOOLS = ${serializedTools}`,
    'const TOOL_MAP = new Map(TOOLS.map((tool) => [tool.name, tool]))',
    '',
    'function postToolCall(transport, payload, signal) {',
    '  const target = new URL(transport.url)',
    "  const sendRequest = target.protocol === 'https:' ? httpsRequest : httpRequest",
    "  const headers = { 'content-type': 'application/json' }",
    '  if (transport.token) headers.authorization = transport.token',
    '  return new Promise((resolve, reject) => {',
    "    const req = sendRequest(target, { method: 'POST', headers, signal }, (response) => {",
    '      const chunks = []',
    '      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)))',
    '      response.on("end", () => {',
    '        const text = Buffer.concat(chunks).toString("utf8")',
    '        resolve({ statusCode: response.statusCode ?? 500, headers: response.headers, text })',
    '      })',
    '      response.on("error", reject)',
    '    })',
    '    req.on("error", reject)',
    '    req.end(JSON.stringify(payload))',
    '  })',
    '}',
    '',
    'function parseToolContent(text, headers) {',
    "  const contentType = typeof headers['content-type'] === 'string' ? headers['content-type'] : ''",
    "  if (contentType.includes('application/json')) {",
    '    try {',
    '      const parsed = JSON.parse(text)',
    '      if (Array.isArray(parsed)) {',
    '        const blocks = parsed.filter((block) =>',
    "          block && typeof block === 'object' && (",
    "            (block.type === 'text' && typeof block.text === 'string')",
    "            || (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string')",
    '          ),',
    '        )',
    '        if (blocks.length > 0) return blocks',
    '      }',
    '    } catch {',
    '      // Fall back to a plain text block.',
    '    }',
    '  }',
    "  return [{ type: 'text', text }]",
    '}',
    '',
    'export function runMcpBridge(input, output, onExit = () => {}) {',
    '  const decoder = new StringDecoder("utf8")',
    '  const inFlight = new Map()',
    '  let buffer = ""',
    '  let closed = false',
    '',
    '  function send(message) {',
    '    if (closed || output.destroyed || output.writableEnded) return',
    '    output.write(JSON.stringify(message) + "\\n")',
    '  }',
    '',
    '  function shutdown() {',
    '    if (closed) return',
    '    closed = true',
    '    for (const controller of inFlight.values()) controller.abort()',
    '    inFlight.clear()',
    '    onExit()',
    '  }',
    '',
    '  async function handleToolCall(id, params) {',
    '    if (!params || typeof params !== "object" || Array.isArray(params) || typeof params.name !== "string") {',
    '      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid tool call params" } })',
    '      return',
    '    }',
    '    const tool = TOOL_MAP.get(params.name)',
    '    if (!tool) {',
    '      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool: " + params.name } })',
    '      return',
    '    }',
    '    if (params.arguments !== undefined && (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))) {',
    '      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Tool arguments must be an object" } })',
    '      return',
    '    }',
    '    if (!tool.transport?.url) {',
    '      send({',
    '        jsonrpc: "2.0",',
    '        id,',
    '        result: {',
    '          content: [{ type: "text", text: "Tool " + tool.name + " has no execution transport." }],',
    '          isError: true,',
    '        },',
    '      })',
    '      return',
    '    }',
    '    const controller = new AbortController()',
    '    inFlight.set(id, controller)',
    '    try {',
    '      const args = params.arguments ?? {}',
    '      const response = await postToolCall(',
    '        tool.transport,',
    '        { id: String(id), name: tool.name, arguments: JSON.stringify(args), acceptsImages: true },',
    '        controller.signal,',
    '      )',
    '      if (controller.signal.aborted) return',
    '      if (response.statusCode !== 200) {',
    '        send({',
    '          jsonrpc: "2.0",',
    '          id,',
    '          result: {',
    '            content: [{ type: "text", text: response.text || "Tool execution failed" }],',
    '            isError: true,',
    '          },',
    '        })',
    '        return',
    '      }',
    '      send({',
    '        jsonrpc: "2.0",',
    '        id,',
    '        result: {',
    '          content: parseToolContent(response.text, response.headers),',
    '          isError: false,',
    '        },',
    '      })',
    '    } catch (error) {',
    '      if (controller.signal.aborted) return',
    '      send({',
    '        jsonrpc: "2.0",',
    '        id,',
    '        result: {',
    '          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],',
    '          isError: true,',
    '        },',
    '      })',
    '    } finally {',
    '      inFlight.delete(id)',
    '    }',
    '  }',
    '',
    '  function handleMessage(msg) {',
    '    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {',
    '      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } })',
    '      return',
    '    }',
    '    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined',
    '    if (typeof msg.method !== "string") {',
    '      if (hasId) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Invalid Request" } })',
    '      return',
    '    }',
    '    if (!hasId) {',
    '      if (msg.method === "notifications/cancelled" && msg.params && typeof msg.params === "object") {',
    '        const requestId = msg.params.requestId',
    '        const active = inFlight.get(requestId)',
    '        if (active) active.abort()',
    '      }',
    '      return',
    '    }',
    '    switch (msg.method) {',
    '      case "initialize": {',
    '        const requested = typeof msg.params?.protocolVersion === "string" && msg.params.protocolVersion.trim()',
    '          ? msg.params.protocolVersion.trim()',
    '          : "2025-03-26"',
    '        send({',
    '          jsonrpc: "2.0",',
    '          id: msg.id,',
    '          result: {',
    '            protocolVersion: requested,',
    '            capabilities: { tools: {} },',
    `            serverInfo: { name: ${JSON.stringify(ACP_CUSTOM_TOOLS_MCP_NAME)}, version: "1.0.0" },`,
    '          },',
    '        })',
    '        return',
    '      }',
    '      case "ping":',
    '        send({ jsonrpc: "2.0", id: msg.id, result: {} })',
    '        return',
    '      case "tools/list":',
    '        send({',
    '          jsonrpc: "2.0",',
    '          id: msg.id,',
    '          result: {',
    '            tools: TOOLS.map((tool) => ({',
    '              name: tool.name,',
    '              description: tool.description,',
    '              inputSchema: tool.inputSchema,',
    '            })),',
    '          },',
    '        })',
    '        return',
    '      case "tools/call":',
    '        void handleToolCall(msg.id, msg.params)',
    '        return',
    '      default:',
    '        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } })',
    '    }',
    '  }',
    '',
    '  function handleLine(line) {',
    '    let parsed',
    '    try {',
    '      parsed = JSON.parse(line)',
    '    } catch {',
    '      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })',
    '      return',
    '    }',
    '    handleMessage(parsed)',
    '  }',
    '',
    '  output.on("error", () => shutdown())',
    '  input.on("data", (chunk) => {',
    '    if (closed) return',
    '    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk)',
    '    for (;;) {',
    '      const newline = buffer.indexOf("\\n")',
    '      if (newline === -1) break',
    '      const line = buffer.slice(0, newline).replace(/\\r$/, "")',
    '      buffer = buffer.slice(newline + 1)',
    '      if (line.trim()) handleLine(line)',
    '    }',
    '  })',
    '  input.on("end", () => {',
    '    buffer += decoder.end()',
    '    const tail = buffer.replace(/\\r$/, "")',
    '    buffer = ""',
    '    if (tail.trim()) handleLine(tail)',
    '    shutdown()',
    '  })',
    '  input.on("close", () => shutdown())',
    '  return { shutdown }',
    '}',
    '',
    'function isMainEntry() {',
    '  if (!process.argv[1]) return false',
    '  try {',
    '    const self = realpathSync(fileURLToPath(import.meta.url))',
    '    const entry = realpathSync(process.argv[1])',
    '    return process.platform === "win32" ? self.toLowerCase() === entry.toLowerCase() : self === entry',
    '  } catch {',
    '    const self = fileURLToPath(import.meta.url)',
    '    return process.platform === "win32" ? self.toLowerCase() === process.argv[1].toLowerCase() : self === process.argv[1]',
    '  }',
    '}',
    '',
    'if (isMainEntry()) {',
    '  const bridge = runMcpBridge(process.stdin, process.stdout, () => process.exit(0))',
    '  process.once("SIGTERM", () => bridge.shutdown())',
    '  process.once("SIGINT", () => bridge.shutdown())',
    '}',
    '',
  ].join('\n')
}

/**
 * Open a per-run stdio MCP tool bridge for the given custom tool definitions.
 * Call `close()` when the ACP run ends to tear down the localhost HTTP bridge
 * and remove the temporary script directory.
 */
export async function openAcpMcpToolBridge(
  customTools: readonly AgentToolDefinition[],
  env: NodeJS.ProcessEnv,
): Promise<AcpMcpToolBridge> {
  const inProcessTools = customTools.filter(tool => !tool.transport && tool.execute)
  let inProcessBridge: InProcessToolBridge | undefined
  let tempDir: string | undefined

  try {
    if (inProcessTools.length > 0) {
      inProcessBridge = await openInProcessToolBridge(inProcessTools)
    }
    const envTransport = env.WRENYARD_BOT_TOOL_URL
      ? {
          url: env.WRENYARD_BOT_TOOL_URL,
          ...(env.WRENYARD_BOT_TOOL_TOKEN ? { token: env.WRENYARD_BOT_TOOL_TOKEN } : {}),
        }
      : undefined
    const bridgedTools: BridgedMcpTool[] = customTools.map(tool => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: normalizeInputSchema(tool.parameters),
      ...(tool.transport
        ? { transport: tool.transport }
        : tool.execute && inProcessBridge
          ? { transport: inProcessBridge.transport }
          : envTransport
            ? { transport: envTransport }
            : {}),
    }))

    tempDir = mkdtempSync(join(tmpdir(), 'wrenyard-acp-mcp-'))
    const scriptPath = join(tempDir, 'mcp-bridge.mjs')
    writeFileSync(scriptPath, renderAcpMcpBridgeScript(bridgedTools), { mode: 0o600 })

    let closed = false
    return {
      server: {
        name: ACP_CUSTOM_TOOLS_MCP_NAME,
        command: process.execPath,
        args: [scriptPath],
        env: [],
      },
      scriptPath,
      async close() {
        if (closed) return
        closed = true
        const httpBridge = inProcessBridge
        inProcessBridge = undefined
        if (httpBridge) await httpBridge.close()
        const dir = tempDir
        tempDir = undefined
        if (dir) rmSync(dir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    if (inProcessBridge) await inProcessBridge.close().catch(() => {})
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
    throw error
  }
}
