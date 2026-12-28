#!/usr/bin/env node
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

// Supply Pi's tool API so the real extensions can execute without a Pi install.
export function createBashTool(cwd, { operations } = {}) {
  return {
    name: 'bash',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' }, timeout: { type: 'number' } },
      required: ['command'],
    },
    async execute(_id, { command, timeout }, signal, update) {
      let stdout = ''
      const onData = data => {
        stdout += data.toString()
        update({ content: [{ type: 'text', text: stdout }] })
      }
      try {
        const { exitCode } = await operations.exec(command, cwd, { timeout, signal, onData, env: process.env })
        return { stdout, exitCode }
      } catch (error) {
        return { stdout, error: error.message }
      }
    },
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@earendil-works/pi-coding-agent') return { url: import.meta.url, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const args = process.argv.slice(2)
const emit = record => console.log(JSON.stringify(record))

async function run() {
  const tools = args[args.indexOf('--tools') + 1].split(',')
  const registry = new Map()
  for (const [index, arg] of args.entries()) {
    if (arg !== '--extension') continue
    const extension = await import(pathToFileURL(args[index + 1]).href)
    extension.default({ registerTool: tool => registry.set(tool.name, tool), on() {} })
  }
  const url = new URL(process.env.MANAGED_BASH_FIXTURE_URL)
  assert.equal(url.hostname, '127.0.0.1')
  const prompt = args.at(-1)
  for (let step = 0; ; step++) {
    const response = await fetch(url, { method: 'POST', body: JSON.stringify({ tools, prompt, step }) })
    assert.ok(response.ok)
    const params = await response.json()
    if (!params) break
    const bash = registry.get('bash')
    assert.ok(bash && tools.includes('bash'), 'Expected an enabled bash extension')
    const call = { toolCallId: `bash-${step}`, toolName: 'bash' }
    emit({ type: 'turn_start' })
    emit({ type: 'tool_execution_start', ...call })
    let result, isError
    try {
      const controller = new AbortController()
      result = await bash.execute(call.toolCallId, params, controller.signal,
        update => {
          if (process.env.MANAGED_BASH_ABORT_ON_OUTPUT && update.content.some(item => item.type === 'text' && item.text === 'started')) controller.abort()
          emit({ type: 'tool_execution_update', ...call, partialResult: update })
        })
      isError = Boolean(result.error || result.exitCode)
    } catch (error) {
      result = { error: error.message }
      isError = true
    }
    emit({ type: 'tool_execution_end', ...call, result: { ...result, isError, details: { ...result, isError } }, isError })
    emit({ type: 'turn_end' })
  }
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Finished.' }] } })
  emit({ type: 'agent_end' })
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
