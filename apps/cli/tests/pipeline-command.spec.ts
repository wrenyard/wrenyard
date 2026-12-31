import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  PipelineListResult,
  PipelineLogsResult,
  PipelineStopResult,
  PipelineToggleResult,
  PipelineTriggerResult,
} from '@wrenyard/protocol/pipeline'
import { runWrenyardCli } from '../src/index.mts'

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('@wrenyard/daemon/control/ipc-client', () => ({ connectIpcWrenyardClient: connect }))

afterEach(() => {
  vi.restoreAllMocks()
  connect.mockReset()
})

function mockPipelineClient(overrides: Partial<{
  list: ReturnType<typeof vi.fn>
  runs: ReturnType<typeof vi.fn>
  logs: ReturnType<typeof vi.fn>
  trigger: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  toggle: ReturnType<typeof vi.fn>
}> = {}) {
  const pipeline = {
    list: overrides.list ?? vi.fn(),
    runs: overrides.runs ?? vi.fn(),
    logs: overrides.logs ?? vi.fn(),
    trigger: overrides.trigger ?? vi.fn(),
    stop: overrides.stop ?? vi.fn(),
    toggle: overrides.toggle ?? vi.fn(),
  }
  const close = vi.fn()
  connect.mockResolvedValue({ pipeline, close })
  return { pipeline, close }
}

const sampleListResult: PipelineListResult = {
  pipelines: [
    {
      project: 'demo',
      config: {
        id: 'build',
        name: 'Local Build',
        env: 'mac-studio',
        enabled: true,
        trigger: { kind: 'branch_change', branch: 'main', on_rewrite: 'run' },
        review: ['security'],
        command: 'pnpm build',
        detached: false,
        notify: 'failure',
      },
      local: true,
      enabled: true,
      pendingCoalesce: false,
      lastRun: {
        runId: 'run-local-1',
        project: 'demo',
        pipelineId: 'build',
        pipelineName: 'Local Build',
        env: 'mac-studio',
        status: 'succeeded',
        triggerType: 'branch_change',
        triggerSource: 'watch',
        triggerReason: 'main updated',
        detached: false,
        createdAt: '2026-12-25T10:00:00.000Z',
      },
    },
    {
      project: 'gol/arts',
      config: {
        id: 'gpu-train',
        name: 'GPU Train',
        env: 'linux-gpu',
        enabled: true,
        trigger: { kind: 'manual' },
        review: [],
        command: 'python train.py',
        detached: true,
        notify: 'always',
      },
      local: false,
      enabled: false,
      pendingCoalesce: false,
    },
  ],
}

const sampleTriggerResult: PipelineTriggerResult = {
  run: {
    runId: 'run-99',
    project: 'gol/arts',
    pipelineId: 'gpu-train',
    pipelineName: 'GPU Train',
    env: 'linux-gpu',
    status: 'queued',
    triggerType: 'manual',
    triggerSource: 'manual',
    triggerReason: 'cli deploy',
    detached: true,
    createdAt: '2026-12-25T11:00:00.000Z',
  },
}

const sampleLogsResult: PipelineLogsResult = {
  runId: 'run-99',
  content: 'step 1 ok\nstep 2 ok\n',
  offset: 128,
  nextOffset: 148,
  truncated: false,
  eof: true,
  review: {
    status: 'passed',
    checks: ['security', 'privacy'],
    summary: 'All checks passed',
    findings: [],
    reviewedAt: '2026-12-25T11:00:01.000Z',
  },
}

describe('ST-2: wrenyard pipeline CLI commands', () => {
  it('prints pipeline usage in top-level --help and subcommand --help without connecting', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await runWrenyardCli(['--help'])).toBe(0)
    expect(await runWrenyardCli(['pipeline', '--help'])).toBe(0)
    expect(await runWrenyardCli(['pipeline', 'list', '--help'])).toBe(0)
    expect(await runWrenyardCli(['pipeline', 'run', '--help'])).toBe(0)
    expect(await runWrenyardCli(['pipeline', 'logs', '--help'])).toBe(0)
    const rendered = out.mock.calls.flat().join('\n')
    expect(rendered).toContain('wrenyard pipeline list')
    expect(rendered).toContain('wrenyard pipeline run <project>:<id>')
    expect(rendered).toContain('wrenyard pipeline logs <runId>')
    expect(connect).not.toHaveBeenCalled()
  })

  it('parses wrenyard pipeline list in text and --json modes with optional filters', async () => {
    const list = vi.fn().mockResolvedValue(sampleListResult)
    const { close } = mockPipelineClient({ list })
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(await runWrenyardCli(['pipeline', 'list', '--project', 'demo', '--env', 'mac-studio', '--config', 'test.json'])).toBe(0)
    expect(list).toHaveBeenLastCalledWith({ project: 'demo', env: 'mac-studio' })
    const text = String(out.mock.calls[0]?.[0])
    expect(text).toContain('demo:build')
    expect(text).toContain('mac-studio (local)')
    expect(text).toContain('gol/arts:gpu-train')
    expect(text).toContain('succeeded (run-local-1)')
    expect(close).toHaveBeenCalledTimes(1)

    expect(await runWrenyardCli(['pipeline', 'list', '--config', 'test.json', '--json'])).toBe(0)
    expect(list).toHaveBeenLastCalledWith({})
    expect(JSON.parse(String(out.mock.calls[1]?.[0]))).toEqual(sampleListResult)
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('parses wrenyard pipeline run <project>:<id> and formats text and --json output', async () => {
    const trigger = vi.fn().mockResolvedValue(sampleTriggerResult)
    const { close } = mockPipelineClient({ trigger })
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(await runWrenyardCli(['pipeline', 'run', 'gol/arts:gpu-train', '--reason', 'cli deploy', '--config', 'test.json'])).toBe(0)
    expect(trigger).toHaveBeenLastCalledWith({
      project: 'gol/arts',
      pipelineId: 'gpu-train',
      reason: 'cli deploy',
    })
    const text = String(out.mock.calls[0]?.[0])
    expect(text).toContain('Triggered gol/arts:gpu-train on linux-gpu')
    expect(text).toContain('runId: run-99')
    expect(close).toHaveBeenCalledTimes(1)

    expect(await runWrenyardCli(['pipeline', 'run', 'gol/arts:gpu-train', '--config', 'test.json', '--json'])).toBe(0)
    expect(trigger).toHaveBeenLastCalledWith({
      project: 'gol/arts',
      pipelineId: 'gpu-train',
    })
    expect(JSON.parse(String(out.mock.calls[1]?.[0]))).toEqual(sampleTriggerResult)
  })

  it('parses wrenyard pipeline logs <runId> with --offset/--limit and formats text and --json output', async () => {
    const logs = vi.fn().mockResolvedValue(sampleLogsResult)
    const { close } = mockPipelineClient({ logs })
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(await runWrenyardCli([
      'pipeline', 'logs', 'run-99', '--offset', '128', '--limit', '4096', '--config', 'test.json',
    ])).toBe(0)
    expect(logs).toHaveBeenLastCalledWith({
      runId: 'run-99',
      offset: 128,
      limit: 4096,
    })
    const text = String(out.mock.calls[0]?.[0])
    expect(text).toContain('step 1 ok\nstep 2 ok')
    expect(text).toContain('[review=passed checks=security,privacy - All checks passed]')
    expect(text).toContain('[runId=run-99 offset=128 nextOffset=148 eof=true]')
    expect(close).toHaveBeenCalledTimes(1)

    expect(await runWrenyardCli([
      'pipeline', 'logs', 'run-99', '--offset', '0', '--tail', '20', '--project', 'gol/arts', '--pipeline', 'gpu-train', '--config', 'test.json', '--json',
    ])).toBe(0)
    expect(logs).toHaveBeenLastCalledWith({
      runId: 'run-99',
      offset: 0,
      tailLines: 20,
      project: 'gol/arts',
      pipelineId: 'gpu-train',
    })
    expect(JSON.parse(String(out.mock.calls[1]?.[0]))).toEqual(sampleLogsResult)
  })

  it('supports stop and toggle lightweight passthrough commands in text and --json modes', async () => {
    const stopResult: PipelineStopResult = {
      run: { ...sampleTriggerResult.run, status: 'cancelled' },
      stopped: true,
    }
    const toggleResult: PipelineToggleResult = {
      pipeline: { ...sampleListResult.pipelines[1]!, enabled: true },
    }
    const stop = vi.fn().mockResolvedValue(stopResult)
    const toggle = vi.fn().mockResolvedValue(toggleResult)
    mockPipelineClient({ stop, toggle })
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(await runWrenyardCli(['pipeline', 'stop', 'run-99', '--config', 'test.json'])).toBe(0)
    expect(stop).toHaveBeenCalledExactlyOnceWith({ runId: 'run-99' })
    expect(String(out.mock.calls[0]?.[0])).toContain('Stopped run-99')

    expect(await runWrenyardCli(['pipeline', 'toggle', 'gol/arts:gpu-train', 'on', '--config', 'test.json', '--json'])).toBe(0)
    expect(toggle).toHaveBeenCalledExactlyOnceWith({
      project: 'gol/arts',
      pipelineId: 'gpu-train',
      enabled: true,
    })
    expect(JSON.parse(String(out.mock.calls[1]?.[0]))).toEqual(toggleResult)
  })

  it('remains compatible when pipelines declare checkout isolation fields in list and trigger payloads', async () => {
    const checkoutList: PipelineListResult = {
      pipelines: [
        {
          ...sampleListResult.pipelines[0]!,
          config: {
            ...sampleListResult.pipelines[0]!.config,
            checkout: { ref: 'integration' },
          },
          lastRun: {
            ...sampleListResult.pipelines[0]!.lastRun!,
            worktreeId: 'a1b2c3d4',
            checkoutBranch: 'wrenyard/a1b2c3d4',
            checkoutRef: 'integration',
            checkoutSha: 'a'.repeat(40),
            commandStatus: 'succeeded',
          },
        },
      ],
    }
    const list = vi.fn().mockResolvedValue(checkoutList)
    mockPipelineClient({ list })
    const out = vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(await runWrenyardCli(['pipeline', 'list', '--config', 'test.json'])).toBe(0)
    expect(String(out.mock.calls[0]?.[0])).toContain('demo:build')
    expect(await runWrenyardCli(['pipeline', 'list', '--config', 'test.json', '--json'])).toBe(0)
    expect(JSON.parse(String(out.mock.calls[1]?.[0]))).toEqual(checkoutList)
  })

  it.each([
    [['pipeline']],
    [['pipeline', 'unknown-sub']],
    [['pipeline', 'list', 'unexpected-arg']],
    [['pipeline', 'list', '--unknown-flag']],
    [['pipeline', 'run']],
    [['pipeline', 'run', 'missing-colon']],
    [['pipeline', 'run', ':no-project']],
    [['pipeline', 'run', 'no-id:']],
    [['pipeline', 'run', 'a:b:c']],
    [['pipeline', 'run', 'demo:build', 'extra']],
    [['pipeline', 'logs']],
    [['pipeline', 'logs', 'run-1', '--offset', '-1']],
    [['pipeline', 'logs', 'run-1', '--offset', '1.5']],
    [['pipeline', 'logs', 'run-1', '--offset', 'abc']],
    [['pipeline', 'logs', 'run-1', '--limit', '0']],
    [['pipeline', 'logs', 'run-1', '--limit', '2000000']],
    [['pipeline', 'logs', 'run-1', '--tail', '0']],
    [['pipeline', 'stop']],
    [['pipeline', 'toggle', 'demo:build']],
    [['pipeline', 'toggle', 'demo:build', 'maybe']],
    [['pipeline', 'toggle', 'badtarget', 'on']],
  ])('rejects invalid args %j with non-zero exit code before connecting to IPC', async (argv) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await runWrenyardCli(argv)).toBe(1)
    expect(err).toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
  })
})
