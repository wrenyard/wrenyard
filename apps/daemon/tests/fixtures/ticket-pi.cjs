#!/usr/bin/env node
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { copyFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

const args = process.argv.slice(2)
const prompt = args.at(-1)
const emit = record => console.log(JSON.stringify(record))
const { WRENYARD_BOT_TOOL_URL, WRENYARD_BOT_TOOL_TOKEN, WRENYARD_EVIDENCE_DIR } = process.env

async function callTool(name, params) {
  const tools = args[args.indexOf('--tools') + 1].split(',')
  assert.ok(tools.includes(name), `Tool not offered: ${name}`)
  const url = new URL(WRENYARD_BOT_TOOL_URL)
  assert.equal(url.hostname, '127.0.0.1')
  const response = await fetch(url, { method: 'POST', headers: { authorization: WRENYARD_BOT_TOOL_TOKEN },
    body: JSON.stringify({ id: name, name, arguments: JSON.stringify(params) }) })
  const result = await response.text()
  assert.ok(response.ok, `${name}: ${result}`)
  return result
}

// The daemon embeds the approved instruction bodies in a Pi extension; a real Worker would call its `instruction` tool.
async function readInstruction(name) {
  const extension = args.find(arg => arg.endsWith('.instructions.mjs'))
  assert.ok(extension, 'Expected the instruction tool extension')
  assert.ok(args[args.indexOf('--tools') + 1].split(',').includes('instruction'), 'Tool not offered: instruction')
  assert.ok(args.includes('--no-skills'), 'Expected Pi skill discovery to be off')
  const tools = {}
  const { default: register } = await import(pathToFileURL(extension).href)
  register({ registerTool: tool => { tools[tool.name] = tool } })
  const { content } = await tools.instruction.execute('instruction', { name })
  return content[0].text
}

function commit(file, subject) {
  execFileSync('git', ['add', '--', file])
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-qm', subject])
}

async function runTurn() {
  const releaseReference = 'Reply with the full release reference: '
  const triggerData = '\nTicket event data: '
  if (prompt.includes(triggerData)) {
    const [instruction, payload] = prompt.split(triggerData)
    const { ticketKey, report } = JSON.parse(payload)
    if (instruction.includes('[ticket.chat.report]')) {
      assert.ok(report)
      return `Release report: ${report}`
    }
    assert.ok(instruction.includes(ticketKey), 'Expected the trigger to interpolate the ticket key')
    return `Ticket update: ${ticketKey}`
  }
  const batch = prompt.startsWith('[ticket-trigger-batch ') ? JSON.parse(prompt.split('\n')[1]) : undefined
  const text = batch?.triggers.find(trigger => trigger.kind === 'human.message')?.message.text ?? prompt
  if (text.startsWith(releaseReference)) return text.slice(releaseReference.length)
  if (prompt.includes('must choose CSV or JSON')) {
    await callTool('message', { to: '#formats', text: 'The project owner must choose CSV or JSON before work can proceed.', category: 'product_decision' })
    return 'I asked the project owner to choose a format.'
  }
  const failure = batch?.triggers.find(trigger => trigger.kind === 'gate.failed')?.failure
  if (failure) {
    const repairs = { failed_spec_tests: 'Copy release.txt to published.txt and commit.' }
    assert.ok(Object.hasOwn(repairs, failure.code))
    await callTool('pi_session', { op: 'resume', prompt: repairs[failure.code] })
    return 'The main Worker will continue.'
  }
  if (prompt.includes('Copy release.txt to published.txt and commit.') && !WRENYARD_BOT_TOOL_URL) {
    copyFileSync('release.txt', 'published.txt')
    commit('published.txt', 'feat: publish release reference')
    return 'Committed the published reference.'
  }
  // The retained dirty worktree no longer blocks dispatch: the first Worker run commits the uncommitted change it describes.
  if (prompt.includes('Preserve release.txt verbatim and commit the change.') && prompt.startsWith('# ') && !WRENYARD_BOT_TOOL_URL) {
    commit('release.txt', 'feat: retain release reference')
    return 'Committed the retained reference.'
  }
  if (prompt.includes('Prepare the gallery for visual sign-off') && prompt.startsWith('# ')) {
    const instructions = await readInstruction('gallery')
    assert.match(instructions, /copy gallery\.png to the evidence directory as preview\.png/)
    assert.match(instructions, /Record the first ticket label verbatim in caption\.txt/)
    const [label] = JSON.parse(process.env.WRENYARD_LABELS)
    assert.ok(label)
    copyFileSync('gallery.png', join(WRENYARD_EVIDENCE_DIR, 'preview.png'))
    writeFileSync(join(WRENYARD_EVIDENCE_DIR, 'preview.md'), 'Gallery screenshot for human visual approval.\n')
    writeFileSync('caption.txt', `${label}\n`)
    commit('caption.txt', 'feat: add gallery caption')
    return 'Committed the caption and saved the screenshot.'
  }
  if (prompt.includes('Count the records') && prompt.startsWith('# ')) {
    const count = execFileSync('awk', ['END { print NR }', 'records'], { encoding: 'utf8' })
    writeFileSync('count.txt', count)
    commit('count.txt', 'feat: record line count')
    return 'Committed the record count.'
  }
  if (batch?.triggers.some(trigger => trigger.kind === 'worker.finished')) {
    const { ticket, evidence, commits } = batch.factPack.sections
    const { title, spec_tests } = ticket?.content ?? JSON.parse(await callTool('ticket_inspect', {}))
    // The Router runs the checks once the review is approved.
    if (title === 'Publish the release reference' || title === 'Count the records') {
      await callTool('ticket_approve_done', { whatChanged: title, whatVerified: 'Reviewed the candidate.', reason: 'Ready for automated checks.' })
      return 'Approved the mechanically verified candidate.'
    }
    assert.equal(title, 'Prepare the gallery for visual sign-off')
    assert.ok(commits.content.candidate && spec_tests.length && spec_tests.every(spec => spec.status === 'pending'))
    assert.ok(JSON.parse(evidence.content.text.split('\n')[0]).kind === 'screenshot')
    const review = { whatChanged: title, whatVerified: 'Reviewed the gallery preview.', reason: 'The gallery needs visual approval.' }
    await callTool('message', { to: '#gallery', text: review.reason, review, category: 'product_decision' })
    return 'Recorded the review verdict.'
  }
  const reviewRequest = /^Ticket (\S+) requests a decision/m.exec(prompt)
  if (reviewRequest && WRENYARD_BOT_TOOL_URL) {
    const [, ticketKey] = reviewRequest
    const channelId = /^Channel ([^,\s]+)/.exec(prompt)[1]
    await callTool('channel_post_card', { channelId, card: { kind: 'decision', ticketKey, decisionId: 'gallery-review',
      prompt: 'Is the gallery caption visible?', options: [{ id: 'approve', label: 'Accept', action: { type: 'ticket.instruct', kind: 'approve' } },
        { id: 'rework', label: 'Rework' }] } })
    return 'I posted the gallery review for human approval.'
  }
  if (WRENYARD_BOT_TOOL_URL) return 'Received the ticket update.'
  throw new Error(`Unexpected ticket Pi prompt: ${prompt.slice(0, 300)}`)
}

if (args.includes('--version')) {
  console.log('1.0.0')
} else {
  runTurn().then(answer => {
    if (!process.env.WRENYARD_TICKET_BOT_CONTEXT) emit({ type: 'session', version: 3, id: `ticket-fixture-${process.pid}`, cwd: process.cwd() })
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: answer }] } })
    emit({ type: 'agent_end' })
  }).catch(error => {
    emit({ type: 'error', message: error.message })
    console.error(error)
    process.exitCode = 1
  })
}
