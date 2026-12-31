import { describe, expect, it } from 'vitest'
import {
  DAEMON_BLOCKING_PIPELINE_PHASES,
  daemonBlockingPipelineRunSchema,
  daemonStatusResultSchema,
  PIPELINE_SKIP_EXIT_CODE as ROOT_PIPELINE_SKIP_EXIT_CODE,
  type ProtocolMethods,
} from '../src/index.ts'
import {
  isBareCommitSha,
  isValidLocalBranchName,
  isValidPipelineCheckoutBranch,
  isValidPipelineCheckoutRef,
  parsePipelineKey,
  PIPELINE_COMMAND_STATUSES,
  PIPELINE_NOTIFY_POLICIES,
  PIPELINE_REVIEW_KINDS,
  PIPELINE_RUN_PHASES,
  PIPELINE_RUN_STATUSES,
  PIPELINE_SKIP_EXIT_CODE,
  PIPELINE_SSE_EVENT_KINDS,
  PIPELINE_TRIGGER_TYPES,
  pipelineBranchChangeTriggerSchema,
  pipelineCheckoutSchema,
  pipelineConfigSchema,
  pipelineListParamsSchema,
  pipelineListResultSchema,
  pipelineLogChunkEventSchema,
  pipelineLogsParamsSchema,
  pipelineLogsResultSchema,
  pipelineManualTriggerSchema,
  pipelineReviewVerdictSchema,
  pipelineRunsParamsSchema,
  pipelineRunsResultSchema,
  pipelineRunSummarySchema,
  pipelineRunUpdatedEventSchema,
  pipelineScheduleTriggerSchema,
  pipelineSseEventSchema,
  pipelineStopParamsSchema,
  pipelineStopResultSchema,
  pipelineToggleParamsSchema,
  pipelineToggleResultSchema,
  pipelineTriggerParamsSchema,
  pipelineTriggerResultSchema,
  type PipelineMethods,
  type PipelineTrigger,
} from '../src/pipeline/index.ts'

describe('@wrenyard/protocol/pipeline', () => {
  it.each(['main', 'develop', 'release/v1.2', 'feat/my_branch-01', 'v2.0.0'])(
    'accepts valid local branch name %j',
    (branch) => {
      expect(isValidLocalBranchName(branch)).toBe(true)
    },
  )

  it.each([
    '',
    'origin/main',
    'refs/heads/main',
    '-bad',
    'HEAD',
    '@',
    'a..b',
    'a@{0}',
    'a//b',
    '/main',
    'main/',
    'main.',
    'main.lock',
    'release/.hidden',
    'release/v1.lock',
    'has space',
    'has~tilde',
    'has^caret',
    'has:colon',
    'has?q',
    'has*star',
    'has[bracket',
    'has\\slash',
  ])('rejects invalid or non-local branch name %j', (branch) => {
    expect(isValidLocalBranchName(branch)).toBe(false)
  })

  it('exports all pipeline enums, 6 RPC schemas, and 2 SSE event schemas', () => {
    expect(PIPELINE_TRIGGER_TYPES).toEqual(['branch_change', 'schedule', 'manual'])
    expect(PIPELINE_REVIEW_KINDS).toEqual(['security', 'privacy'])
    expect(PIPELINE_NOTIFY_POLICIES).toEqual(['failure', 'always', 'none'])
    expect(PIPELINE_RUN_STATUSES).toContain('skipped')
    expect(PIPELINE_RUN_STATUSES).toContain('blocked')
    expect(PIPELINE_SKIP_EXIT_CODE).toBe(78)
    expect(ROOT_PIPELINE_SKIP_EXIT_CODE).toBe(78)
    expect(PIPELINE_SSE_EVENT_KINDS).toEqual(['pipeline.run.updated', 'pipeline.log.chunk'])

    const schemas = [
      pipelineConfigSchema,
      pipelineReviewVerdictSchema,
      pipelineRunSummarySchema,
      pipelineListParamsSchema,
      pipelineListResultSchema,
      pipelineRunsParamsSchema,
      pipelineRunsResultSchema,
      pipelineLogsParamsSchema,
      pipelineLogsResultSchema,
      pipelineTriggerParamsSchema,
      pipelineTriggerResultSchema,
      pipelineStopParamsSchema,
      pipelineStopResultSchema,
      pipelineToggleParamsSchema,
      pipelineToggleResultSchema,
      pipelineRunUpdatedEventSchema,
      pipelineLogChunkEventSchema,
      pipelineSseEventSchema,
    ]
    for (const schema of schemas) {
      expect(schema).toBeTypeOf('object')
    }

    // Trigger schemas discriminate on `kind` and reject additional properties.
    const triggers: PipelineTrigger[] = [
      { kind: 'branch_change', branch: 'rsi', on_rewrite: 'run' },
      { kind: 'schedule', cron: '0 9 * * 1-5' },
      { kind: 'manual' },
    ]
    expect(triggers.map(t => t.kind)).toEqual(['branch_change', 'schedule', 'manual'])
    expect(pipelineBranchChangeTriggerSchema.required).toEqual(['kind', 'branch', 'on_rewrite'])
    expect(pipelineBranchChangeTriggerSchema.additionalProperties).toBe(false)
    expect(pipelineBranchChangeTriggerSchema.properties.kind).toEqual({ const: 'branch_change' })
    expect(pipelineScheduleTriggerSchema.required).toEqual(['kind'])
    expect(pipelineScheduleTriggerSchema.additionalProperties).toBe(false)
    expect(pipelineScheduleTriggerSchema.properties.kind).toEqual({ const: 'schedule' })
    expect(pipelineManualTriggerSchema.required).toEqual(['kind'])
    expect(pipelineManualTriggerSchema.additionalProperties).toBe(false)
    expect(pipelineManualTriggerSchema.properties.kind).toEqual({ const: 'manual' })

    // pipelineConfigSchema optionally allows boolean escalate_on_failure.
    expect(pipelineConfigSchema.required).not.toContain('escalate_on_failure')
    expect(pipelineConfigSchema.properties.escalate_on_failure).toEqual({ type: 'boolean' })

    // pipeline.logs result schema optionally includes pre-execution review verdict.
    expect(pipelineLogsResultSchema.required).not.toContain('review')
    expect(pipelineLogsResultSchema.properties.review).toBe(pipelineReviewVerdictSchema)

    // Type-level check: all 6 pipeline.* methods are composed into ProtocolMethods.
    const methodNames: (keyof PipelineMethods & keyof ProtocolMethods)[] = [
      'pipeline.list',
      'pipeline.runs',
      'pipeline.logs',
      'pipeline.trigger',
      'pipeline.stop',
      'pipeline.toggle',
    ]
    expect(methodNames).toHaveLength(6)
  })

  it('parses valid <project>:<pipelineId> keys and rejects malformed values', () => {
    expect(parsePipelineKey('suite:nightly')).toEqual({ project: 'suite', pipelineId: 'nightly' })
    expect(parsePipelineKey('suite/portal:portal-ci')).toEqual({ project: 'suite/portal', pipelineId: 'portal-ci' })
    expect(parsePipelineKey('  suite/a/b:build_1  ')).toEqual({ project: 'suite/a/b', pipelineId: 'build_1' })

    for (const invalid of ['', 'missing-colon', ':id', 'proj:', 'a:b:c', 'a b:ci', 'proj:id with space', '../evil:ci', 'proj/:ci', '/proj:ci']) {
      expect(parsePipelineKey(invalid)).toBeNull()
    }
  })

  it('ST-1: exports checkout schema, detached exclusion, new run summary fields, and daemon.status blockers', () => {
    expect(PIPELINE_RUN_STATUSES).toEqual([
      'queued',
      'reviewing',
      'running',
      'succeeded',
      'failed',
      'blocked',
      'cancelled',
      'skipped',
    ])
    expect(PIPELINE_RUN_PHASES).toEqual([
      'project_queue',
      'waiting_worktree',
      'preparing',
      'releasing',
    ])
    expect(DAEMON_BLOCKING_PIPELINE_PHASES).toEqual([
      'project_queue',
      'waiting_worktree',
      'preparing',
      'releasing',
      'reviewing',
      'running',
    ])
    expect(PIPELINE_COMMAND_STATUSES).toEqual(['succeeded', 'failed', 'cancelled', 'skipped'])

    expect(isBareCommitSha('a'.repeat(40))).toBe(true)
    expect(isBareCommitSha('b'.repeat(64))).toBe(true)
    expect(isBareCommitSha('main')).toBe(false)
    expect(isValidPipelineCheckoutRef('release/v1.2')).toBe(true)
    expect(isValidPipelineCheckoutRef('origin/main')).toBe(false)
    expect(isValidPipelineCheckoutRef('refs/heads/main')).toBe(false)
    expect(isValidPipelineCheckoutRef('HEAD')).toBe(false)
    expect(isValidPipelineCheckoutRef('a'.repeat(40))).toBe(false)
    expect(isValidPipelineCheckoutBranch('release/v1.2')).toBe(true)
    expect(isValidPipelineCheckoutBranch('wrenyard/ephemeral')).toBe(false)

    expect(pipelineCheckoutSchema.oneOf).toHaveLength(3)
    expect(pipelineConfigSchema.properties.checkout).toBe(pipelineCheckoutSchema)
    expect(pipelineConfigSchema.not).toEqual({
      required: ['checkout'],
      properties: { detached: { const: true } },
    })
    expect(pipelineRunSummarySchema.properties.phase).toEqual({ type: 'string', enum: PIPELINE_RUN_PHASES })
    expect(pipelineRunSummarySchema.properties.commandStatus).toEqual({ type: 'string', enum: PIPELINE_COMMAND_STATUSES })
    for (const field of ['worktreeId', 'checkoutBranch', 'checkoutRef', 'checkoutSha', 'cleanupError'] as const) {
      expect(pipelineRunSummarySchema.properties[field]).toBeDefined()
    }
    expect(daemonBlockingPipelineRunSchema.required).toEqual([
      'runId',
      'project',
      'pipelineId',
      'phase',
      'durationMs',
      'checkout',
      'drainExempt',
    ])
    expect(daemonStatusResultSchema.properties.blockingPipelines).toEqual({
      type: 'array',
      items: daemonBlockingPipelineRunSchema,
    })
  })
})
