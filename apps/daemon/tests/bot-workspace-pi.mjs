#!/usr/bin/env node
// Script the Pi host at its extension API. The generated extension, daemon
// transport, guard and workspace I/O all run against the launched turn.
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const allowed = args[args.indexOf('--tools') + 1].split(',')
const extension = args.find((arg, i) => args[i - 1] === '--extension' && arg.endsWith('tools.mjs'))
const { default: register } = await import(pathToFileURL(extension).href)
const hooks = new Map(), tools = new Map()
let active = allowed
register({
  registerTool: tool => tools.set(tool.name, tool),
  on: (event, handler) => hooks.set(event, handler),
  getActiveTools: () => active,
  setActiveTools: names => { active = names.filter(name => allowed.includes(name)) },
})
await hooks.get('session_start')()
const results = []
for (const { name, input } of JSON.parse(readFileSync('calls.json', 'utf8'))) {
  if (!active.includes(name)) throw new Error(`Inactive tool: ${name}`)
  const decision = await hooks.get('tool_call')({ toolName: name, input })
  if (decision?.block) {
    results.push(decision)
    continue
  }
  const tool = tools.get(name)
  if (tool) {
    const { content } = await tool.execute(crypto.randomUUID(), input)
    results.push(JSON.parse(content[0].text))
  } else if (name === 'read') {
    results.push(readFileSync(input.path, 'utf8'))
  } else if (name === 'edit') {
    const [{ oldText, newText }] = input.edits
    writeFileSync(input.path, readFileSync(input.path, 'utf8').replace(oldText, newText))
    results.push(null)
  } else if (name === 'write') {
    writeFileSync(input.path, input.content)
    results.push(null)
  } else throw new Error(`Unknown tool: ${name}`)
}
writeFileSync('results.json', JSON.stringify(results))
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(results) }] } }))
