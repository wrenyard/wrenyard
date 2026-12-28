#!/usr/bin/env node
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { appendFileSync, copyFileSync, mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

const args = process.argv.slice(2)
if (args[0] === '--list-models') process.exit(0)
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

async function inspectPreview(key) {
  const scope = key ? { key } : {}
  const { attachments } = JSON.parse(await callTool('ticket_attachments_list', scope))
  const image = attachments.find(file => file.ac_id === 'ac1')
  assert.ok(image)
  const result = await callTool('ticket_attachments_view', { ...scope, id: image.id })
  assert.match(result, /Gallery preview visible/)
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
  if (batch) {
    appendFileSync(join(__dirname, `${process.env.WRENYARD_TICKET_KEY}.turns`), batch.triggers.map(item => item.kind).join(',') + '\n')
    assert.doesNotMatch(JSON.stringify(batch), /"(?:candidate_commit|candidate|todoId)":/)
  }
  const text = batch?.triggers.find(trigger => trigger.kind === 'human.message')?.message.text ?? prompt
  if (text.startsWith(releaseReference)) return text.slice(releaseReference.length)
  if (batch && text.includes('must choose CSV or JSON')) {
    await callTool('message', { to: '@formats-bot', text: 'The project owner must choose CSV or JSON before work can proceed.', category: 'product_decision' })
    return 'I asked the project owner to choose a format.'
  }
  const report = /\[report from #(\S+)\]/.exec(prompt)
  if (!batch && report && /Waive preview evidence|Abandon preview/.test(prompt)) {
    assert.doesNotMatch(prompt, /candidate/)
    await callTool('load_tools', { groups: ['ticket_write'] })
    const key = report[1]
    const result = prompt.includes('Abandon preview')
      ? await callTool('ticket_close', { key, reason: 'Preview withdrawn.' })
      : await callTool('ticket_deliver', { key, ignore_checks: true, reason: 'Preview evidence waived.' })
    assert.doesNotMatch(result, /candidate_commit/)
    return JSON.parse(result).status
  }
  const story = /\[story.ac_verify\] Execution ticket (\S+) is done.*on Story (\S+): ac1\./.exec(prompt)
  if (story) {
    await inspectPreview(story[1])
    await callTool('ticket_ac_mark', { key: story[2], id: 'ac1', status: 'passed', note: 'Verified gallery preview.' })
    return 'Verified gallery preview.'
  }
  if (args.includes('--tools') && args[args.indexOf('--tools') + 1].split(',').includes('intent_sync_plan')) {
    const { target } = JSON.parse(require('node:fs').readFileSync(args.find(arg => arg.startsWith('@')).slice(1)))
    await callTool('intent_sync_plan', { key: target.key, summary: 'Verify preview.', tasks: [{ title: 'Deliver preview',
      story_ac_ids: ['ac1'], ac: [{ title: 'Gallery screenshot', story_ac_id: 'ac1' }] }] })
    return 'Planned gallery preview.'
  }
  if (!batch && report && prompt.includes('must choose CSV or JSON')) {
    await callTool('message', { to: `#${report[1]}`, text: 'Use CSV.' })
    return 'The format is settled.'
  }
  const failure = batch?.triggers.find(trigger => trigger.kind === 'gate.failed')?.failure
  if (failure?.code === 'acceptance_failed' && batch.factPack.sections.ticket.content.title === 'Waive preview evidence') {
    assert.match(failure.detail, /fresh product screenshots or video/)
    await callTool('message', { to: '@previews-bot', text: 'Waive preview evidence', category: 'product_decision' })
    return 'Reported missing evidence.'
  }
  if (failure) {
    const repairs = { failed_spec_tests: 'Copy release.txt to published.txt and commit.' }
    assert.ok(Object.hasOwn(repairs, failure.code))
    await callTool('agent_session', { op: 'resume', prompt: repairs[failure.code] })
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
  const preview = /^# .*?(Deliver preview|Waive preview evidence|Abandon preview)/.exec(prompt)
  if (preview && !WRENYARD_BOT_TOOL_URL) {
    if (preview[1] !== 'Waive preview evidence') {
      const dir = join(WRENYARD_EVIDENCE_DIR, 'ac', 'ac1')
      mkdirSync(dir, { recursive: true })
      copyFileSync('gallery.png', join(dir, 'preview.png'))
      writeFileSync(join(dir, 'preview.md'), 'Gallery preview visible.')
    }
    writeFileSync('preview.txt', preview[1])
    commit('preview.txt', 'feat: update preview')
    return preview[1]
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
    if (title === 'Deliver preview') {
      await inspectPreview()
      await callTool('ticket_ac_mark', { id: 'ac1', status: 'passed', note: 'Verified the preview.' })
      await callTool('ticket_deliver', { whatChanged: title, whatVerified: 'Verified the preview.', reason: 'Gallery visible.' })
      return 'Delivered preview.'
    }
    if (title === 'Abandon preview') {
      await callTool('message', { to: '@previews-bot', text: title, category: 'product_decision' })
      return 'Reported to the project owner.'
    }
    if (title === 'Publish the release reference' || title === 'Count the records') {
      await callTool('ticket_deliver', { whatChanged: title, whatVerified: 'Reviewed the worktree.', reason: 'Ready for automated checks.' })
      return 'Delivered the verified work.'
    }
    assert.equal(title, 'Prepare the gallery for visual sign-off')
    assert.ok(commits.content.text.includes('feat: add gallery caption') && spec_tests.length && spec_tests.every(spec => spec.status === 'pending'))
    assert.ok(JSON.parse(evidence.content.text.split('\n')[0]).kind === 'screenshot')
    const review = { whatChanged: title, whatVerified: 'Reviewed the gallery preview.', reason: 'The gallery needs visual approval.' }
    await callTool('message', { to: '@gallery-bot', text: review.reason, review, category: 'product_decision' })
    return 'Recorded the review verdict.'
  }
  const reviewRequest = /^Ticket (\S+) requests a decision/m.exec(prompt)
  if (reviewRequest && WRENYARD_BOT_TOOL_URL) {
    const [, ticketKey] = reviewRequest
    await callTool('message', { text: 'Please confirm whether the gallery caption is visible.', cards: [{ kind: 'decision', ticketKey, prompt: 'Is the gallery caption visible?',
      options: [{ id: 'approve', label: 'Accept' }, { id: 'rework', label: 'Rework' }] }] })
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
