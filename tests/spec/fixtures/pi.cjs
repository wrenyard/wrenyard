#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const { join } = require('node:path')
const argv = process.argv.slice(2)
if (argv.includes('--version')) {
  console.log('1.0.0')
} else {
  appendFileSync(join(__dirname, 'pi.jsonl'), JSON.stringify({ argv }) + '\n')
  const model = argv[argv.indexOf('--model') + 1]
  const message = model === 'unconfigured-test-model'
    ? { stopReason: 'error', content: [], errorMessage: `Provider unavailable for ${model}` }
    : { stopReason: 'stop', content: [{ type: 'text', text: 'The request completed.' }] }
  console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', ...message } }))
  console.log(JSON.stringify({ type: 'agent_end' }))
  if (message.stopReason === 'error') process.exitCode = 1
}
