import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { devDependencies } from '../package.json'
import { auditInput, auditRelease, checkedRun, inspectDiff, publishMain, publishRefs, summarizeStderr, testRelease } from './publish-main.mjs'

const approved = '{"verdict":"approve","summary":"safe","findings":[]}'

describe('nightly test runtime', () => {
  it('rebuilds only Node with prefer-offline, verifies the pinned version, then runs the spec and the e2e tests', () => {
    const run = vi.fn()
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 0, stdout: `v${devDependencies.node}\n` })
      .mockReturnValue({ status: 0 })
    const options = { cwd: process.cwd(), stdio: 'inherit' }
    const stages: string[] = []
    testRelease(run, options, (stage: string) => stages.push(stage))
    expect(run).toHaveBeenNthCalledWith(1, 'pnpm', ['rebuild', 'node'], {
      ...options, env: expect.objectContaining({ npm_config_prefer_offline: 'true' }),
    })
    const rebuildEnv = run.mock.calls[0]?.[2]?.env as Record<string, string | undefined>
    expect(rebuildEnv.npm_config_offline).toBeUndefined()
    expect(rebuildEnv.NPM_CONFIG_OFFLINE).toBeUndefined()
    expect(run).toHaveBeenNthCalledWith(2, 'pnpm', ['exec', 'node', '--version'], expect.objectContaining({ cwd: options.cwd }))
    expect(run).toHaveBeenNthCalledWith(3, 'pnpm', ['test'], options)
    expect(run).toHaveBeenNthCalledWith(4, 'pnpm', ['test:e2e'], options)
    expect(run).toHaveBeenCalledTimes(4)
    expect(stages).toEqual(['pnpm test', 'pnpm test:e2e'])
  })

  it('clears inherited strict offline npm env vars when rebuilding Node', () => {
    vi.stubEnv('npm_config_offline', 'true')
    vi.stubEnv('NPM_CONFIG_OFFLINE', 'true')
    onTestFinished(() => vi.unstubAllEnvs())

    const run = vi.fn()
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 0, stdout: `v${devDependencies.node}\n` })
      .mockReturnValue({ status: 0 })
    testRelease(run, { cwd: process.cwd() })
    const rebuildEnv = run.mock.calls[0]?.[2]?.env as Record<string, string | undefined>
    expect(rebuildEnv.npm_config_prefer_offline).toBe('true')
    expect(rebuildEnv.npm_config_offline).toBeUndefined()
    expect(rebuildEnv.NPM_CONFIG_OFFLINE).toBeUndefined()
  })

  it('skips the e2e tests when the spec tests fail', () => {
    const run = vi.fn()
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 0, stdout: `v${devDependencies.node}\n` })
      .mockReturnValueOnce({ status: 1 })
    expect(() => testRelease(run, { cwd: process.cwd() })).toThrow(/exit 1/)
    expect(run).toHaveBeenCalledTimes(3)
    expect(run).not.toHaveBeenCalledWith('pnpm', ['test:e2e'], expect.anything())
  })

  it('stops before testing on a different system Node', () => {
    const run = vi.fn(() => ({ status: 0, stdout: 'v26.13.0\n' }))
    expect(() => testRelease(run, { cwd: process.cwd() })).toThrow(/Unexpected Node version/)
    expect(run).toHaveBeenCalledTimes(2)
  })
})

describe('nightly security gates', () => {
  it.each([
    'not JSON',
    '```json\n' + approved,
    '```js\n' + approved + '\n```',
    '```json\n' + approved + '\n```\nextra',
    '```\n' + approved + '\n```\n```\n' + approved + '\n```',
    '```json\n{"verdict":"approve","summary":"ok","findings":[],"extra":true}\n```',
    '```\n{"verdict":"approve","summary":"ok","findings":["issue"]}\n```',
    '```json\n{"verdict":"reject","summary":"unsafe","findings":[]}\n```',
    'null',
    '{"verdict":"approve","findings":[]}',
    '{"verdict":"approve","summary":"ok","findings":null}',
    '{"verdict":"approve","summary":"ok","findings":[],"extra":true}',
    '{"verdict":"approve","summary":"ok","findings":["secret"]}',
    '{"verdict":"reject","summary":"unsafe","findings":[]}',
  ])('blocks an invalid or negative decision %s', output => {
    expect(() => auditRelease(() => ({ status: 0, stdout: output }), '.', 'patch')).toThrow()
  })

  it.each([
    { status: 1 },
    { status: null, signal: 'SIGKILL', error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) },
  ])('ignores approval output when Pi fails with $status', failure => {
    expect(() => auditRelease(() => ({ ...failure, stdout: approved }), '.', 'patch')).toThrow()
  })

  it.each([
    approved,
    '```json\n' + approved + '\n```\n',
    '```\r\n' + approved + '\r\n```',
  ])('accepts a plain or singly fenced approval %s', output => {
    expect(() => auditRelease(() => ({ status: 0, stdout: output }), '.', 'patch')).not.toThrow()
  })

  it.each(['.env', 'config/.env.local', 'tls/client.PEM', 'id.key'])('blocks sensitive path %s with its relative path', file => {
    expect(() => inspectDiff([file], '')).toThrow(`Sensitive file in release: ${file}`)
  })

  it.each([
    ['email = reviewer@example.org', /email/],
    [['', 'home', 'fixture', 'config'].join('/'), /path/],
    [['-----BEGIN', 'PRIVATE KEY-----'].join(' '), /Secret/],
  ] as const)('checks only new lines for %s', (line, reason) => {
    expect(() => inspectDiff([], `-${line}`)).not.toThrow()
    expect(() => inspectDiff([], `+${line}`)).toThrow(reason)
  })

  it('includes only the repo-relative file path without echoing matched secrets, usernames, or emails', () => {
    const token = ['ghp', 'a'.repeat(36)].join('_')
    const unixPath = ['', 'home', 'private-owner', 'config'].join('/')
    const windowsPath = ['C:', 'Users', 'private-owner', 'pi.exe'].join('\\')
    const email = ['private-owner', 'company.com'].join('@')

    const cases: ReadonlyArray<readonly [string, string, string, string]> = [
      ['apps/cli/src/auth.ts', `const token = "${token}"`, 'Secret in release: apps/cli/src/auth.ts', token],
      ['apps/cli/tests/daemon-service.spec.ts', `const dir = "${unixPath}"`, 'Personal path in release: apps/cli/tests/daemon-service.spec.ts', 'private-owner'],
      ['apps/cli/tests/daemon-service.spec.ts', `const bin = "${windowsPath}"`, 'Personal path in release: apps/cli/tests/daemon-service.spec.ts', 'private-owner'],
      ['tools/runtime.mjs', `const addr = "${email}"`, 'Non-noreply email in release: tools/runtime.mjs', email],
    ]

    for (const [file, line, expectedMessage, leakedValue] of cases) {
      const patch = `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1 @@\n+${line}\n`
      let caught: Error | undefined
      try {
        inspectDiff([file], patch)
      } catch (error) {
        caught = error as Error
      }
      expect(caught?.message).toBe(expectedMessage)
      expect(caught?.message).not.toContain(leakedValue)
    }
  })

  it('extracts repo-relative paths with spaces and git-quoted UTF-8 segments, and allows neutral Windows paths', () => {
    const unixPath = ['', 'home', 'fixture-user', 'config'].join('/')
    const spacedFile = 'dir with space/b/file.ts'
    expect(() => inspectDiff(
      [spacedFile],
      `diff --git a/${spacedFile} b/${spacedFile}\n+${unixPath}\n`,
    )).toThrow(`Personal path in release: ${spacedFile}`)

    const quotedPatch = `diff --git "a/dir/\\346\\265\\213\\350\\257\\225.ts" "b/dir/\\346\\265\\213\\350\\257\\225.ts"\n+${unixPath}\n`
    expect(() => inspectDiff(['dir/测试.ts'], quotedPatch)).toThrow('Personal path in release: dir/测试.ts')

    const neutralPatch = [
      'diff --git a/apps/cli/tests/daemon-service.spec.ts b/apps/cli/tests/daemon-service.spec.ts',
      '+      env: { WRENYARD_PI_BIN: \'C:\\\\Tools\\\\测试\\\\pi.exe\' },',
      '+    expect(launcher).toContain(\'env("WRENYARD_PI_BIN") = "C:\\\\\\\\Tools\\\\\\\\\\\\u6d4b\\\\u8bd5\\\\\\\\pi.exe";\')',
    ].join('\n')
    expect(() => inspectDiff(['apps/cli/tests/daemon-service.spec.ts'], neutralPatch)).not.toThrow()
  })

  it.each([
    ['tools/publish-main.spec.ts', "const url = ['https://user', 'secretpass@example.invalid/repo.git'].join(':')"],
    ['apps/daemon/tests/fixture.ts', 'const addr = "tester@sub.test.invalid"'],
    ['apps/web/src/demo.spec.tsx', 'const addr = "demo@example.example"'],
    ['tests/spec/sample.e2e.ts', 'const addr = "reviewer@example.org"'],
    ['apps/daemon/lib/release.mts', 'const author = "12345+wrenyard@users.noreply.github.com"'],
    ['apps/daemon/lib/release.mts', 'const author = "noreply@github.com"'],
  ] as const)('allows RFC 2606 fixture domains in tests and GitHub noreply emails (%s)', (file, line) => {
    const patch = `diff --git a/${file} b/${file}\n+${line}\n`
    expect(() => inspectDiff([file], patch)).not.toThrow()
  })

  it.each([
    ['apps/daemon/lib/release.mts', `const addr = "${['secretpass', 'example.invalid'].join('@')}"`],
    ['tools/publish-main.mjs', `const addr = "${['reviewer', 'example.org'].join('@')}"`],
    ['tools/publish-main.spec.ts', `const addr = "${['alice', 'company.com'].join('@')}"`],
    ['apps/daemon/tests/fixture.ts', `const addr = "${['user', 'example.invalid.org'].join('@')}"`],
  ] as const)('still blocks non-noreply or non-RFC2606 emails in %s', (file, line) => {
    const patch = `diff --git a/${file} b/${file}\n+${line}\n`
    expect(() => inspectDiff([file], patch)).toThrow(`Non-noreply email in release: ${file}`)
  })

  it('retains the file list and relevant additions when the diff exceeds the budget', () => {
    const stats = '1\t0\tlarge\n1\t0\tsmall'
    const input = auditInput(stats, `diff --git a/large b/large\n+${'x'.repeat(300_000)}\n+token\ndiff --git a/small b/small\n+change`)
    expect(input).toContain(stats)
    expect(input).toContain('+token')
    expect(input).toContain('+change')
    expect(input.length).toBeLessThanOrEqual(200_000)
  })
})

describe('checkedRun stderr diagnostics', () => {
  it('writes captured stderr lines to console.error on non-zero exit while keeping a fixed ReleaseError message', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())

    const run = vi.fn(() => ({
      status: 1,
      stdout: '',
      stderr: '\x1b[31mError: model authentication failed\x1b[0m\nCause: missing provider config\n',
    }))

    expect(() => checkedRun(run, 'pi', ['--print'], { cwd: '.' })).toThrow(/^Process stopped \(exit 1\)$/)
    expect(errorSpy).toHaveBeenCalledOnce()
    const logged = String(errorSpy.mock.calls[0]?.[0] ?? '')
    expect(logged).toContain('[pi] stderr:')
    expect(logged).toContain('Error: model authentication failed')
    expect(logged).toContain('Cause: missing provider config')
    expect(logged).not.toContain('\x1b[31m')
  })

  it('decodes Buffer stderr and reports diagnostics when a process fails with an error object', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())

    const timeoutError = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
    const run = vi.fn(() => ({
      status: null,
      signal: 'SIGKILL',
      error: timeoutError,
      stderr: Buffer.from('retrying upstream request\n503 Service Unavailable\n'),
    }))

    expect(() => checkedRun(run, '/usr/local/bin/pi', ['--print'], { cwd: '.' })).toThrow(timeoutError)
    expect(errorSpy).toHaveBeenCalledOnce()
    const logged = String(errorSpy.mock.calls[0]?.[0] ?? '')
    expect(logged).toContain('[pi] stderr:')
    expect(logged).toContain('503 Service Unavailable')
    expect(logged).not.toContain('/usr/local/bin/pi')
  })

  it('does not print stderr on success or when failed stderr is empty', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())

    expect(checkedRun(() => ({ status: 0, stdout: 'ok', stderr: 'deprecation warning\n' }), 'pnpm', ['test'], {})).toBe('ok')
    expect(() => checkedRun(() => ({ status: 1, stdout: '', stderr: '   \n\t\n' }), 'pnpm', ['test'], {})).toThrow(/exit 1/)
    expect(() => checkedRun(() => ({ status: 1, stdout: '', stderr: null }), 'pnpm', ['test'], {})).toThrow(/exit 1/)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('redacts credentials and truncates noisy stderr to head and tail summary lines', () => {
    const ghToken = ['ghp', 'a'.repeat(36)].join('_')
    const apiKey = ['sk', 'proj', 'b'.repeat(24)].join('-')
    const urlCreds = ['https://user', 'secretpass@example.invalid/repo.git'].join(':')
    const pemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')
    const pemFooter = ['-----END', 'PRIVATE KEY-----'].join(' ')
    const raw = [
      `auth failed for ${urlCreds}`,
      `token=${ghToken}`,
      `Authorization: Bearer ${'c'.repeat(24)}`,
      `key ${apiKey}`,
      pemHeader,
      'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC',
      pemFooter,
      ...Array.from({ length: 25 }, (_, i) => `diagnostic line ${i + 1}`),
      'fatal: final root cause',
    ].join('\n')

    const summary = summarizeStderr(raw)
    expect(summary).toContain('https://[REDACTED]@example.invalid/repo.git')
    expect(summary).toContain('token=[REDACTED]')
    expect(summary).toContain('Authorization: [REDACTED]')
    expect(summary).toContain('key [REDACTED]')
    expect(summary).toContain('lines omitted')
    expect(summary).toContain('fatal: final root cause')
    expect(summary).not.toContain(ghToken)
    expect(summary).not.toContain(apiKey)
    expect(summary).not.toContain('secretpass')
    expect(summary).not.toContain('MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC')
  })

  it('redacts opaque credential values in JSON, escaped JSON, and structured env diagnostics', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())

    const secrets = [
      'opaque-provider-credential',
      'opaque-escaped-key',
      'opaque-access-key-val',
      'opaque-private-key-val',
      'opaque-secret-val',
      'opaque-password-val',
      'opaque-token-val',
      'opaque-cred-entry',
      'opaque-env-val',
      'opaque-truncated-val',
    ]
    const raw = [
      '{"OPENAI_API_KEY":"opaque-provider-credential","model":"gpt-5"}',
      'Error: upstream payload "{\\"ANTHROPIC_API_KEY\\":\\"opaque-escaped-key\\"}"',
      '{"AWS_ACCESS_KEY_ID":"opaque-access-key-val","SSH_PRIVATE_KEY":"opaque-private-key-val"}',
      '{"clientSecret":"opaque-secret-val","dbPassword":"opaque-password-val"}',
      '{"credentials":{"authToken":"opaque-token-val","providerCredentials":["opaque-cred-entry"]}}',
      'env dump: PROVIDER_CREDENTIAL=opaque-env-val status=500',
      '{"OPENAI_API_KEY":"opaque-truncated-val',
    ].join('\n')

    const summary = summarizeStderr(raw)
    expect(summary).toContain('{"OPENAI_API_KEY":"[REDACTED]","model":"gpt-5"}')
    expect(summary).toContain('status=500')
    for (const value of secrets) {
      expect(summary).not.toContain(value)
    }

    expect(() => checkedRun(
      () => ({ status: 1, stdout: '', stderr: '{"OPENAI_API_KEY":"opaque-provider-credential"}\n' }),
      'pi',
      ['--print'],
      { cwd: '.' },
    )).toThrow(/^Process stopped \(exit 1\)$/)
    const logged = String(errorSpy.mock.calls[0]?.[0] ?? '')
    expect(logged).toContain('{"OPENAI_API_KEY":"[REDACTED]"}')
    expect(logged).not.toContain('opaque-provider-credential')
  })

  it('redacts authorization and cookie environment assignments while keeping ordinary diagnostics visible', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())

    const secrets = [
      'opaque-session-value',
      'opaque-secondary-cookie',
      'opaque-set-cookie-value',
      'opaque-hyphen-set-cookie',
      'opaque-provider-credential',
      'opaque-bearer-credential',
      'opaque-proxy-credential',
      'opaque-hyphen-proxy-cred',
    ]
    const raw = [
      'Error: upstream request rejected with 401',
      'COOKIE=session=opaque-session-value',
      'COOKIE=session=opaque-session-value; sid=opaque-secondary-cookie status=401',
      'SET_COOKIE=session=opaque-set-cookie-value; Path=/; HttpOnly',
      'set-cookie=session=opaque-hyphen-set-cookie',
      'AUTHORIZATION=opaque-provider-credential',
      'AUTHORIZATION=Bearer opaque-bearer-credential status=403',
      'PROXY_AUTHORIZATION=Basic opaque-proxy-credential',
      'proxy-authorization=opaque-hyphen-proxy-cred',
      'Cause: expired provider credentials',
    ].join('\n')

    const summary = summarizeStderr(raw)
    expect(summary).toContain('Error: upstream request rejected with 401')
    expect(summary).toContain('COOKIE=[REDACTED]')
    expect(summary).toContain('status=401')
    expect(summary).toContain('SET_COOKIE=[REDACTED]')
    expect(summary).toContain('set-cookie=[REDACTED]')
    expect(summary).toContain('AUTHORIZATION=[REDACTED]')
    expect(summary).toContain('status=403')
    expect(summary).toContain('PROXY_AUTHORIZATION=[REDACTED]')
    expect(summary).toContain('proxy-authorization=[REDACTED]')
    expect(summary).toContain('Cause: expired provider credentials')
    for (const value of secrets) {
      expect(summary).not.toContain(value)
    }

    expect(() => checkedRun(
      () => ({
        status: 1,
        stdout: '',
        stderr: [
          'COOKIE=session=opaque-session-value',
          'AUTHORIZATION=opaque-provider-credential',
          'Error: request unauthorized',
        ].join('\n'),
      }),
      'pi',
      ['--print'],
      { cwd: '.' },
    )).toThrow(/^Process stopped \(exit 1\)$/)
    const logged = String(errorSpy.mock.calls[0]?.[0] ?? '')
    expect(logged).toContain('COOKIE=[REDACTED]')
    expect(logged).toContain('AUTHORIZATION=[REDACTED]')
    expect(logged).toContain('Error: request unauthorized')
    expect(logged).not.toContain('opaque-session-value')
    expect(logged).not.toContain('opaque-provider-credential')
  })

  it('redacts multiline structured JSON and object credential values before line splitting', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())

    const secrets = [
      'opaque-provider-credential',
      'opaque-multiline-cookie',
      'opaque-multiline-auth',
      'opaque-multiline-proxy',
      'opaque-multiline-set-cookie',
      'opaque-array-cred-1',
      'opaque-array-cred-2',
      'opaque-escaped-multiline',
      'opaque-inspect-secret',
      'opaque-truncated-line-secret',
    ]
    const raw = [
      '{"OPENAI_API_KEY":',
      '"opaque-provider-credential"}',
      '{',
      '  "headers": {',
      '    "Cookie":',
      '      "session=opaque-multiline-cookie",',
      '    "Authorization":',
      '      "Bearer opaque-multiline-auth",',
      '    "Proxy-Authorization":',
      '      "Basic opaque-multiline-proxy",',
      '    "Set-Cookie":',
      '      "session=opaque-multiline-set-cookie; HttpOnly"',
      '  },',
      '  "providerCredentials": [',
      '    "opaque-array-cred-1",',
      '    "opaque-array-cred-2"',
      '  ],',
      '  "model": "gpt-5"',
      '}',
      'Error: payload "{\\"OPENAI_API_KEY\\":\\n  \\"opaque-escaped-multiline\\"}"',
      'OPENAI_API_KEY:',
      '  \'opaque-inspect-secret\'',
      '{"OPENAI_API_KEY":"opaque-truncated-line-secret',
      'Error: model "gpt-5" returned 500',
      'Error: fatal provider failure',
    ].join('\n')

    const summary = summarizeStderr(raw)
    expect(summary).toContain('"model": "gpt-5"')
    expect(summary).toContain('Error: model "gpt-5" returned 500')
    expect(summary).toContain('Error: fatal provider failure')
    for (const value of secrets) {
      expect(summary).not.toContain(value)
    }

    expect(() => checkedRun(
      () => ({
        status: 1,
        stdout: '',
        stderr: '{"OPENAI_API_KEY":\n"opaque-provider-credential"}\nError: invalid credentials\n',
      }),
      'pi',
      ['--print'],
      { cwd: '.' },
    )).toThrow(/^Process stopped \(exit 1\)$/)
    const logged = String(errorSpy.mock.calls[0]?.[0] ?? '')
    expect(logged).toContain('"[REDACTED]"}')
    expect(logged).toContain('Error: invalid credentials')
    expect(logged).not.toContain('opaque-provider-credential')
  })
})

function createPublishFixture() {
  const worktreeRoot = mkdtempSync(join(tmpdir(), 'publish-main-spec-'))
  onTestFinished(() => rmSync(worktreeRoot, { recursive: true, force: true }))

  const baseCommit = '1111111111111111111111111111111111111111'
  const sourceCommit = '2222222222222222222222222222222222222222'
  const baseTree = '3333333333333333333333333333333333333333'
  const candidateTree = '4444444444444444444444444444444444444444'
  const publishedCommit = '5555555555555555555555555555555555555555'
  const gitCalls: string[][] = []
  const commitTreeOptions: Array<{ env?: NodeJS.ProcessEnv } | undefined> = []
  let activeWorktree = ''
  let writeTreeCalls = 0

  const runGit = vi.fn((_cwd: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
    gitCalls.push(args)
    const [cmd] = args
    if (cmd === 'for-each-ref') return baseCommit
    if (cmd === 'rev-parse') {
      const target = args.at(-1)
      if (target === `${baseCommit}^{tree}`) return baseTree
      if (target === 'refs/heads/rsi^{commit}') return sourceCommit
      return baseCommit
    }
    if (cmd === 'worktree' && args[1] === 'add') {
      activeWorktree = args[4]
      mkdirSync(join(activeWorktree, 'apps', 'web'), { recursive: true })
      writeFileSync(
        join(activeWorktree, 'package.json'),
        JSON.stringify({ version: '2.0.9', devDependencies: { node: devDependencies.node } }),
      )
      writeFileSync(join(activeWorktree, 'apps', 'web', 'package.json'), JSON.stringify({ version: '2.0.9' }))
      return ''
    }
    if (cmd === 'worktree' && args[1] === 'remove') {
      rmSync(args[3], { recursive: true, force: true })
      return ''
    }
    if (cmd === 'worktree' && args[1] === 'list') return `worktree ${worktreeRoot}\nbranch refs/heads/rsi`
    if (cmd === 'read-tree' || cmd === 'add') return ''
    if (cmd === 'ls-files') return 'package.json\napps/web/package.json'
    if (cmd === 'show') return JSON.stringify({ version: '2.0.9' })
    if (cmd === 'write-tree') {
      writeTreeCalls += 1
      return writeTreeCalls <= 2 ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' : candidateTree
    }
    if (cmd === 'diff') {
      if (args.includes('--name-only')) return 'package.json\0apps/web/package.json\0source.txt'
      if (args.includes('--numstat')) return '1\t1\tpackage.json\n1\t0\tsource.txt'
      if (args.includes('--exit-code')) return ''
      return 'diff --git a/source.txt b/source.txt\n+public change\n'
    }
    if (cmd === 'commit-tree') {
      commitTreeOptions.push(options)
      return publishedCommit
    }
    if (cmd === 'update-ref') return ''
    throw new Error(`Unexpected git command: ${args.join(' ')}`)
  })

  const run = vi.fn((command: string, args: string[]) => {
    if (command === 'pi') return { status: 0, stdout: approved }
    if (command === 'pnpm' && args[0] === 'exec') return { status: 0, stdout: `v${devDependencies.node}\n` }
    return { status: 0, stdout: '' }
  })
  const notify = vi.fn()

  return {
    cwd: worktreeRoot,
    worktreeRoot,
    baseCommit,
    candidateTree,
    publishedCommit,
    gitCalls,
    commitTreeOptions,
    runGit,
    run,
    notify,
    getWorktree: () => activeWorktree,
  }
}

describe('publishMain dry-run', () => {
  it('completes all checks, skips publishRefs and git push, and leaves refs untouched', async () => {
    const fixture = createPublishFixture()
    const publish = vi.fn()

    const result = await publishMain(['--dry-run'], {
      cwd: fixture.cwd,
      worktreeRoot: fixture.worktreeRoot,
      runGit: fixture.runGit,
      run: fixture.run,
      notify: fixture.notify,
      publish,
    })

    expect(result).toEqual({
      status: 'dry_run',
      base: fixture.baseCommit,
      tag: 'v2.0.10',
      tree: fixture.candidateTree,
    })
    expect(publish).not.toHaveBeenCalled()
    expect(fixture.notify).not.toHaveBeenCalled()
    expect(fixture.run).not.toHaveBeenCalledWith('git', expect.anything(), expect.anything())
    expect(fixture.run).toHaveBeenCalledWith('pi', expect.arrayContaining(['--print']), expect.anything())
    expect(fixture.gitCalls.map(([cmd]) => cmd)).not.toContain('commit-tree')
    expect(fixture.gitCalls.map(([cmd]) => cmd)).not.toContain('update-ref')
    expect(fixture.gitCalls).toContainEqual(['worktree', 'remove', '--force', fixture.getWorktree()])
    expect(existsSync(fixture.getWorktree())).toBe(false)
  })

  it('skips the Pi audit while still running identifier check, install, and tests when --skip-audit is set', async () => {
    const fixture = createPublishFixture()
    const publish = vi.fn()

    const result = await publishMain(['--dry-run', '--skip-audit'], {
      cwd: fixture.cwd,
      worktreeRoot: fixture.worktreeRoot,
      runGit: fixture.runGit,
      run: fixture.run,
      notify: fixture.notify,
      publish,
    })

    expect(result).toEqual({
      status: 'dry_run',
      base: fixture.baseCommit,
      tag: 'v2.0.10',
      tree: fixture.candidateTree,
    })
    expect(fixture.run).not.toHaveBeenCalledWith('pi', expect.anything(), expect.anything())
    expect(fixture.run).toHaveBeenCalledWith(
      process.execPath,
      ['tools/check-public-identifiers.mjs', '--require-denylist'],
      expect.anything(),
    )
    expect(fixture.run).toHaveBeenCalledWith(
      'pnpm',
      ['install', '--frozen-lockfile', '--offline', '--ignore-scripts'],
      expect.anything(),
    )
    expect(fixture.run).toHaveBeenCalledWith('pnpm', ['test'], expect.anything())
    expect(fixture.run).toHaveBeenCalledWith('pnpm', ['test:e2e'], expect.anything())
    expect(publish).not.toHaveBeenCalled()
    expect(fixture.notify).not.toHaveBeenCalled()
  })

  it('logs diagnostic stderr on audit failure without leaking stderr to Bark notifications', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errorSpy.mockRestore())

    const fixture = createPublishFixture()
    fixture.run.mockImplementation((command: string, args: string[]) => {
      if (command === 'pi') {
        return {
          status: 1,
          stdout: '',
          stderr: [
            'COOKIE=session=opaque-session-value',
            'AUTHORIZATION=opaque-provider-credential',
            '{"OPENAI_API_KEY":',
            '"opaque-multiline-credential"}',
            'Error: provider quota exhausted',
          ].join('\n'),
        }
      }
      if (command === 'pnpm' && args[0] === 'exec') return { status: 0, stdout: `v${devDependencies.node}\n` }
      return { status: 0, stdout: '' }
    })

    await expect(publishMain(['--dry-run'], {
      cwd: fixture.cwd,
      worktreeRoot: fixture.worktreeRoot,
      runGit: fixture.runGit,
      run: fixture.run,
      notify: fixture.notify,
    })).rejects.toThrow(/^Process stopped \(exit 1\)$/)

    const logged = String(errorSpy.mock.calls[0]?.[0] ?? '')
    expect(logged).toContain('provider quota exhausted')
    expect(logged).not.toContain('opaque-session-value')
    expect(logged).not.toContain('opaque-provider-credential')
    expect(logged).not.toContain('opaque-multiline-credential')
    expect(fixture.notify).toHaveBeenCalledExactlyOnceWith('Pi privacy and security audit — Process stopped (exit 1)')
  })

  it('never executes default publishRefs or mutates refs when --dry-run is set', async () => {
    const fixture = createPublishFixture()

    const result = await publishMain(['--dry-run'], {
      cwd: fixture.cwd,
      worktreeRoot: fixture.worktreeRoot,
      runGit: fixture.runGit,
      run: fixture.run,
      notify: fixture.notify,
    })

    expect(result).toEqual({
      status: 'dry_run',
      base: fixture.baseCommit,
      tag: 'v2.0.10',
      tree: fixture.candidateTree,
    })
    expect(fixture.run).not.toHaveBeenCalledWith('git', expect.anything(), expect.anything())
    expect(fixture.gitCalls.map(([cmd]) => cmd)).not.toContain('commit-tree')
    expect(fixture.gitCalls.map(([cmd]) => cmd)).not.toContain('update-ref')
    expect(fixture.notify).not.toHaveBeenCalled()
  })

  it('updates refs locally without calling git push when --no-push is set', async () => {
    const fixture = createPublishFixture()

    const result = await publishMain(['--no-push'], {
      cwd: fixture.cwd,
      worktreeRoot: fixture.worktreeRoot,
      runGit: fixture.runGit,
      run: fixture.run,
      notify: fixture.notify,
    })

    expect(result).toEqual({
      status: 'published',
      tag: 'v2.0.10',
      commit: fixture.publishedCommit,
      pushed: false,
    })
    expect(fixture.gitCalls.map(([cmd]) => cmd)).not.toContain('config')
    expect(fixture.gitCalls).toContainEqual(['commit-tree', fixture.candidateTree, '-p', fixture.baseCommit, '-m', 'release: v2.0.10'])
    expect(fixture.commitTreeOptions).toEqual([undefined])
    expect(fixture.gitCalls.map(([cmd]) => cmd)).toContain('update-ref')
    expect(fixture.run).not.toHaveBeenCalledWith('git', expect.anything(), expect.anything())
    expect(fixture.notify).not.toHaveBeenCalled()
  })
})

describe('publishRefs git identity', () => {
  const baseCommit = '1111111111111111111111111111111111111111'
  const candidateTree = '4444444444444444444444444444444444444444'
  const publishedCommit = '5555555555555555555555555555555555555555'

  it('inherits native git author and committer without reading git config or injecting identity env vars', () => {
    let commitTreeArgs: unknown[] | undefined

    const runGit = vi.fn((...call: [string, string[], ({ env?: NodeJS.ProcessEnv } | undefined)?]) => {
      const [, args] = call
      const [cmd] = args
      if (cmd === 'for-each-ref') return baseCommit
      if (cmd === 'worktree' && args[1] === 'list') return 'worktree /repo\nbranch refs/heads/rsi'
      if (cmd === 'commit-tree') {
        commitTreeArgs = call
        return publishedCommit
      }
      if (cmd === 'update-ref') return ''
      throw new Error(`Unexpected git command: ${args.join(' ')}`)
    })

    const run = vi.fn(() => ({ status: 0, stdout: '' }))
    const commit = publishRefs('/repo', baseCommit, candidateTree, 'v2.0.10', true, run, runGit)

    expect(commit).toBe(publishedCommit)
    expect(runGit.mock.calls.map(([, args]) => args[0])).not.toContain('config')
    expect(commitTreeArgs).toEqual(['/repo', ['commit-tree', candidateTree, '-p', baseCommit, '-m', 'release: v2.0.10']])
    expect(commitTreeArgs?.[2]).toBeUndefined()
  })

  it('lets git commit-tree fail natively instead of falling back to a synthetic author or email', () => {
    const runGit = vi.fn((_cwd: string, args: string[]) => {
      const [cmd] = args
      if (cmd === 'for-each-ref') return baseCommit
      if (cmd === 'worktree' && args[1] === 'list') return 'worktree /repo\nbranch refs/heads/rsi'
      if (cmd === 'commit-tree') throw new Error('Author identity unknown')
      throw new Error(`Unexpected git command: ${args.join(' ')}`)
    })

    const run = vi.fn(() => ({ status: 0, stdout: '' }))
    expect(() => publishRefs('/repo', baseCommit, candidateTree, 'v2.0.10', true, run, runGit))
      .toThrow(/Author identity unknown/)
    expect(runGit.mock.calls.map(([, args]) => args[0])).not.toContain('config')
    expect(runGit.mock.calls.map(([, args]) => args[0])).not.toContain('update-ref')
  })
})
