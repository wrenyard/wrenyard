/**
 * Run Git with captured output and hidden Windows console windows.
 * A non-zero exit is returned to the caller.
 */

import { execFile, type ExecFileException } from 'node:child_process'
import { execBatchFile, type BatchExecOptions } from '@wrenyard/execution'
import { withCheckoutWorkersLimit } from './git-args.mts'

export { withCheckoutWorkersLimit } from './git-args.mts'

/** Captured result of one `git` invocation. */
export interface GitRunResult {
  stdout: string
  stderr: string
  code: number
  /** Why a run without a process exit code failed: its timeout, its output buffer or its cancel signal. */
  failure?: 'timeout' | 'overflow' | 'aborted'
}

/**
 * Run `git` with an explicit `cwd` and argument vector. Resolves with the
 * process exit code and captured streams; `code` is `0` on success and the
 * process exit code otherwise.
 */
export async function runGit(
  cwd: string,
  args: readonly string[],
  opts?: Omit<BatchExecOptions, 'cwd'> & { gitBin?: string; work?: 'git' },
): Promise<GitRunResult> {
  const gitArgs = withCheckoutWorkersLimit(args)
  if (opts?.work) {
    try {
      const output = await execBatchFile(opts.gitBin ?? 'git', gitArgs, { ...opts, cwd, maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024 }, opts.work)
      return { ...output, code: 0 }
    } catch (error) {
      const { code, stdout, stderr } = error as ExecFileException & Partial<GitRunResult>
      // The exit code is a number; a timeout, an exceeded buffer and a cancel surface as error codes instead.
      const reason = (error as { code?: unknown }).code
      const failure = opts?.signal?.aborted ? 'aborted' : reason === 'ETIMEDOUT' ? 'timeout' : reason === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'overflow' : undefined
      return { code: typeof code === 'number' ? code : 1, stdout: stdout ?? '', stderr: stderr ?? '', ...(failure && { failure }) }
    }
  }
  return new Promise((resolve) => {
    const child = execFile(
      opts?.gitBin ?? 'git',
      gitArgs,
      {
        cwd,
        encoding: 'utf8',
        env: opts?.env,
        timeout: opts?.timeout,
        killSignal: opts?.killSignal,
        signal: opts?.signal,
        maxBuffer: opts?.maxBuffer ?? 64 * 1024 * 1024,
        windowsHide: true,
      },
      (error: ExecFileException | null, stdout: string, stderr: string) => {
        let code = 0
        if (error) {
          const rawCode = (error as { code?: unknown }).code
          code = typeof rawCode === 'number' ? rawCode : 1
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code })
      },
    )
    if (opts?.input !== undefined) {
      child.stdin?.on('error', () => { /* The exit status reports a command that closed stdin early. */ })
      child.stdin?.end(opts.input)
    }
  })
}
