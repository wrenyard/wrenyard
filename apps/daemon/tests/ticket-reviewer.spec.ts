import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TICKET_REVIEW_FOCUSES, ticketSessionTitle } from '@wrenyard/protocol/common'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import {
  failedReview, isReviewFocus, normalizeReviewFocus, parseReviewerReport, readReviewerOutcome, reviewerPrompt, reviewerSystemPrompt,
} from '../lib/daemon/services/ticket-reviewer.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

describe('reviewer prompt', () => {
  it('states read-only constraints without any tool call count limit', () => {
    const prompt = reviewerSystemPrompt()

    expect(prompt).toContain('independent read-only reviewer')
    expect(prompt).toContain('Do not run tests or commands.')
    expect(prompt).not.toMatch(/tool calls?/i)
    expect(prompt).not.toContain('reviewerMaxToolCalls')
    expect(prompt).not.toContain('hard limit')
  })

  it('validates and normalizes single and combined review focuses with backward compatibility', () => {
    expect(TICKET_REVIEW_FOCUSES).toEqual(['code', 'alignment', 'evidence', 'security', 'privacy'])
    for (const focus of ['code', 'alignment', 'evidence', 'security', 'privacy'] as const) {
      expect(isReviewFocus(focus)).toBe(true)
      expect(normalizeReviewFocus(focus)).toBe(focus)
    }
    expect(isReviewFocus(['security', 'privacy'])).toBe(true)
    expect(normalizeReviewFocus(['security', 'privacy'])).toEqual(['security', 'privacy'])
    expect(normalizeReviewFocus(['security'])).toBe('security')
    expect(normalizeReviewFocus(['security', 'privacy', 'security'])).toEqual(['security', 'privacy'])

    for (const invalid of [undefined, null, '', 'unknown', [], ['security', 'unknown'], [123], { focus: 'security' }]) {
      expect(isReviewFocus(invalid)).toBe(false)
      expect(normalizeReviewFocus(invalid)).toBeUndefined()
    }

    expect(ticketSessionTitle({ kind: 'reviewer', focus: 'code', sessionId: 'r1' })).toBe('代码评审')
    expect(ticketSessionTitle({ kind: 'reviewer', focus: 'security', sessionId: 'r2' })).toBe('安全评审')
    expect(ticketSessionTitle({ kind: 'reviewer', focus: 'privacy', sessionId: 'r3' })).toBe('隐私评审')
    expect(ticketSessionTitle({ kind: 'reviewer', focus: ['security', 'privacy'], sessionId: 'r4' })).toBe('安全、隐私评审')
  })

  // ST-1: 安全与隐私 focus 校验及提示词清单注入
  it('injects the falsifiable security checklist for focus security without privacy checklist items', () => {
    const prompt = reviewerPrompt('security', 'Audit the new auth endpoint.', '/tmp/facts.json')

    expect(prompt).toContain('Fact pack: /tmp/facts.json')
    expect(prompt).toContain('Review focus: security')
    expect(prompt).toContain('Hardcoded secrets/tokens/credentials')
    expect(prompt).toContain('Command injection')
    expect(prompt).toContain('Dangerous permissions or boundary escapes')
    expect(prompt).toContain('Sensitive configuration leakage')
    expect(prompt).toContain('Distinguish direct unredacted exposure from synthetic syntax edge cases in an existing defense-in-depth free-text redactor')
    expect(prompt).toContain('redaction.mts')
    expect(prompt).toContain('Pwd={...}')
    expect(prompt).toContain('non-blocking `minor` suggestions and must still return `verdict: "pass"`')
    expect(prompt).not.toContain('Privacy checklist')
    expect(prompt).toContain('Audit the new auth endpoint.')
  })

  it('injects the falsifiable privacy checklist for focus privacy without security checklist items', () => {
    const prompt = reviewerPrompt('privacy', 'Audit public release docs.')

    expect(prompt).toContain('Review focus: privacy')
    expect(prompt).toContain('Personal local paths')
    expect(prompt).toContain('Real personal identifiers (PII)')
    expect(prompt).toContain('*@users.noreply.github.com')
    expect(prompt).toContain('noreply@github.com')
    expect(prompt).toContain('*.invalid')
    expect(prompt).toContain('Intranet or private network addresses')
    expect(prompt).toContain('Synthetic RFC 1918 IP fixtures')
    expect(prompt).toContain('10.0.1.5')
    expect(prompt).toContain('192.168.8.2')
    expect(prompt).toContain('Internal workspace docs or ticket keys in public artifacts')
    expect(prompt).not.toContain('Security checklist')
    expect(prompt).toContain('Audit public release docs.')
  })

  it('injects both security and privacy checklists for combined focus ["security", "privacy"]', () => {
    const prompt = reviewerPrompt(['security', 'privacy'], 'Audit before public release.', '/tmp/facts.json')

    expect(prompt).toContain('Fact pack: /tmp/facts.json')
    expect(prompt).toContain('Review focus: security, privacy')
    expect(prompt).toContain('Return JSON field "focus" as ["security","privacy"].')
    expect(prompt).toContain('[security]')
    expect(prompt).toContain('Hardcoded secrets/tokens/credentials')
    expect(prompt).toContain('Command injection')
    expect(prompt).toContain('Dangerous permissions or boundary escapes')
    expect(prompt).toContain('Sensitive configuration leakage')
    expect(prompt).toContain('Distinguish direct unredacted exposure from synthetic syntax edge cases in an existing defense-in-depth free-text redactor')
    expect(prompt).toContain('non-blocking `minor` suggestions and must still return `verdict: "pass"`')
    expect(prompt).toContain('[privacy]')
    expect(prompt).toContain('Personal local paths')
    expect(prompt).toContain('Real personal identifiers (PII)')
    expect(prompt).toContain('Intranet or private network addresses')
    expect(prompt).toContain('Internal workspace docs or ticket keys in public artifacts')
    expect(prompt).toContain('Audit before public release.')
  })

  it('rejects invalid focus values in reviewerPrompt, parseReviewerReport, and failedReview', () => {
    expect(() => reviewerPrompt([] as never, 'Check')).toThrow(/Invalid review focus/)
    expect(() => reviewerPrompt('unknown' as never, 'Check')).toThrow(/Invalid review focus/)
    expect(() => parseReviewerReport([] as never, 'text')).toThrow(/Invalid review focus/)
    expect(() => failedReview(['security', 'unknown'] as never, 'boom', 'run-1')).toThrow(/Invalid review focus/)
  })
})

describe('reviewer report parsing and outcome persistence', () => {
  const fence = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```'

  // ST-2: 单 focus 与组合 focus 结构化审查结论解析
  it('parses and restores pass/fail reports with file paths and line numbers for security, privacy, and combined focuses', () => {
    const securityFail = {
      focus: 'security' as const,
      verdict: 'fail' as const,
      findings: [
        { severity: 'blocker' as const, file: 'apps/daemon/lib/auth.mts', line: 42, summary: 'Hardcoded bearer token in source.' },
        { severity: 'major' as const, file: 'apps/daemon/lib/shell.mts', line: '88-95', summary: 'Unsanitized input interpolated into shell command.' },
      ],
      summary: 'Found hardcoded credentials and command injection risk.',
    }
    const privacyPass = {
      focus: 'privacy' as const,
      verdict: 'pass' as const,
      findings: [],
      summary: 'No personal paths, PII, intranet addresses, or internal references found.',
    }
    const combinedFail = {
      focus: ['security', 'privacy'] as const,
      verdict: 'fail' as const,
      findings: [
        { severity: 'blocker' as const, file: 'config/client.ts', line: 17, summary: 'Private API secret exposed in client bundle.' },
        { severity: 'major' as const, file: 'docs/README.md', line: '104-108', summary: 'Personal home directory path and internal ticket key PROJ-123 leaked in public doc.' },
      ],
      summary: 'Security and privacy violations require fixes before release.',
    }

    expect(parseReviewerReport('security', fence(securityFail))).toEqual(securityFail)
    expect(readReviewerOutcome({ ...securityFail, run: 'run-sec-1' })).toEqual({ report: securityFail, run: 'run-sec-1' })

    expect(parseReviewerReport('privacy', fence(privacyPass))).toEqual(privacyPass)
    expect(readReviewerOutcome({ ...privacyPass, run: 'run-priv-1' })).toEqual({ report: privacyPass, run: 'run-priv-1' })

    expect(parseReviewerReport(['security', 'privacy'], fence(combinedFail))).toEqual(combinedFail)
    expect(readReviewerOutcome({ ...combinedFail, run: 'run-comb-1' })).toEqual({ report: combinedFail, run: 'run-comb-1' })

    // Reordered focus array returned by the reviewer still matches and canonicalizes to the requested order.
    const reordered = { ...combinedFail, focus: ['privacy', 'security'] }
    expect(parseReviewerReport(['security', 'privacy'], 'Audit complete.\n' + fence(reordered))).toEqual(combinedFail)

    // Partial focus match does not satisfy a combined review and falls back to concerns.
    const partialText = fence({ ...securityFail, focus: 'security' })
    expect(parseReviewerReport(['security', 'privacy'], partialText)).toEqual({
      focus: ['security', 'privacy'],
      verdict: 'concerns',
      findings: [],
      summary: partialText,
    })
  })

  it('builds and restores failedReview outcomes for single and combined focuses and rejects invalid stored focuses', () => {
    const failedCombined = failedReview(['security', 'privacy'], 'Reviewer timed out.', 'run-err-1')
    expect(failedCombined).toEqual({
      report: { focus: ['security', 'privacy'], verdict: 'concerns', findings: [], summary: 'Reviewer timed out.' },
      error: 'Reviewer timed out.',
      run: 'run-err-1',
    })
    expect(readReviewerOutcome({ ...failedCombined.report, error: failedCombined.error, run: failedCombined.run })).toEqual(failedCombined)

    expect(readReviewerOutcome({ focus: [], verdict: 'pass', findings: [], summary: 'empty', run: 'run-bad-1' })).toBeUndefined()
    expect(readReviewerOutcome({ focus: ['security', 'unknown'], verdict: 'pass', findings: [], summary: 'bad', run: 'run-bad-2' })).toBeUndefined()
  })
})

describe('reviewer session persistence and RPC parameter validation', () => {
  it('persists and reloads single and combined reviewer focuses on the ticket board while rejecting invalid values', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'reviewer-focus-board-'))
    try {
      const created = await TicketBoard.mutateAsync(workspace, board => board.create({ title: 'Audit release' }))
      await TicketBoard.mutateAsync(workspace, board => {
        board.addSession(created.key, { sessionId: 'rev-legacy', kind: 'reviewer', focus: 'code', model: 'm/1' }, 'session')
        board.addSession(created.key, { sessionId: 'rev-sec', kind: 'reviewer', focus: 'security', model: 'm/1' }, 'session')
        board.addSession(created.key, { sessionId: 'rev-priv', kind: 'reviewer', focus: 'privacy', model: 'm/1' }, 'session')
        board.addSession(created.key, { sessionId: 'rev-both', kind: 'reviewer', focus: ['security', 'privacy'], model: 'm/1' }, 'session')
        board.addSession(created.key, { sessionId: 'rev-dedup', kind: 'reviewer', focus: ['privacy', 'privacy'], model: 'm/1' }, 'session')
      })

      const reloaded = await TicketBoard.readLatest(workspace, board => board.view(created.key))
      expect(reloaded.sessions?.map(ref => [ref.sessionId, ref.focus])).toEqual([
        ['rev-legacy', 'code'],
        ['rev-sec', 'security'],
        ['rev-priv', 'privacy'],
        ['rev-both', ['security', 'privacy']],
        ['rev-dedup', 'privacy'],
      ])

      await expect(TicketBoard.mutateAsync(workspace, board => {
        board.addSession(created.key, { sessionId: 'rev-empty', kind: 'reviewer', focus: [] as never, model: 'm/1' }, 'session')
      })).rejects.toThrow(/review focus/i)
      await expect(TicketBoard.mutateAsync(workspace, board => {
        board.addSession(created.key, { sessionId: 'rev-bad', kind: 'reviewer', focus: ['security', 'unknown'] as never, model: 'm/1' }, 'session')
      })).rejects.toThrow(/review focus/i)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('validates single and combined focus schemas on ticket.session.start', async () => {
    const rpc = new RpcRouter()
    const now = new Date().toISOString()
    rpc.register('ticket.session.start', async params => ({
      sessionId: 'rev-1',
      kind: 'reviewer',
      model: 'm/1',
      status: 'running',
      ...(params.focus !== undefined && { focus: params.focus }),
      createdAt: now,
      updatedAt: now,
    }))

    await expect(rpc.invoke('ticket.session.start', { key: 'TKT-1', role: 'reviewer', focus: 'security', message: 'Check security' }))
      .resolves.toMatchObject({ focus: 'security' })
    await expect(rpc.invoke('ticket.session.start', { key: 'TKT-1', role: 'reviewer', focus: 'privacy', message: 'Check privacy' }))
      .resolves.toMatchObject({ focus: 'privacy' })
    await expect(rpc.invoke('ticket.session.start', { key: 'TKT-1', role: 'reviewer', focus: ['security', 'privacy'], message: 'Check both' }))
      .resolves.toMatchObject({ focus: ['security', 'privacy'] })
    await expect(rpc.invoke('ticket.session.start', { key: 'TKT-1', role: 'reviewer', focus: [], message: 'Empty' }))
      .rejects.toThrow()
    await expect(rpc.invoke('ticket.session.start', { key: 'TKT-1', role: 'reviewer', focus: ['security', 'unknown'], message: 'Bad item' }))
      .rejects.toThrow()
  })
})
