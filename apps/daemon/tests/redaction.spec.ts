import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  redactDiagnosticLineAsync,
  redactDiagnosticText,
  redactEvent,
  redactForLog,
  redactJson,
  SENSITIVE_KEYS,
} from '../lib/daemon/execution/index.mts'
import { readPipelineLogPage } from '../lib/daemon/services/pipelines/index.mts'

const tempRoots: string[] = []

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

function buildUrl(scheme: string, userinfo: string, hostAndRest: string): string {
  return `${scheme}://${userinfo}@${hostAndRest}`
}

describe('diagnostic redaction — sensitive keys, Cookie/Set-Cookie headers, and URI userinfo', () => {
  it('registers cookie and connection-string sensitive keys without adding bare session or url', () => {
    for (const key of [
      'cookie',
      'passphrase',
      'session_key',
      'signing_key',
      'encryption_key',
      'master_key',
      'database_url',
      'redis_url',
      'mongodb_uri',
      'connection_string',
      'conn_str',
    ]) {
      expect(SENSITIVE_KEYS).toContain(key)
    }
    expect(SENSITIVE_KEYS).not.toContain('session')
    expect(SENSITIVE_KEYS).not.toContain('url')

    const pgUrl = buildUrl('postgresql', ['dbuser', 'fixture123'].join(':'), 'db.example/app')
    const redisUrl = buildUrl('redis', ['', 'redisFixture456'].join(':'), 'cache.example:6379')
    const mongoUri = buildUrl('mongodb+srv', ['admin', 'mongoFixture789'].join(':'), 'cluster.example.net/app')

    const record = {
      cookie: 'sid=cookieFixtureVal; theme=dark',
      'Set-Cookie': 'sid=setCookieFixtureVal; HttpOnly',
      passphrase: 'passphraseFixtureVal',
      session_key: 'sessionKeyFixtureVal',
      signingKey: 'signingKeyFixtureVal',
      encryption_key: 'encKeyFixtureVal',
      masterKey: 'masterKeyFixtureVal',
      DATABASE_URL: pgUrl,
      redis_url: redisUrl,
      mongodbUri: mongoUri,
      CONNECTION_STRING: 'Server=db.example;Password=connFixtureVal',
      conn_str: 'connStrFixtureVal',
      // Non-sensitive structured fields must remain intact.
      sessionId: 'sess-keep-001',
      piSessionId: 'pi-sess-keep-002',
      session: 'session-keep-003',
      localUrl: 'http://127.0.0.1:4321/api',
      publicUrl: 'https://example.com/@alice',
      inputTokens: 120,
      tokenScope: 'turn',
      firstTokenAtMs: 1700000000000,
    }

    for (const redacted of [
      redactJson(record) as Record<string, unknown>,
      redactForLog(record) as Record<string, unknown>,
      redactEvent('custom', record) as Record<string, unknown>,
    ]) {
      expect(redacted.cookie).toBe('[REDACTED]')
      expect(redacted['Set-Cookie']).toBe('[REDACTED]')
      expect(redacted.passphrase).toBe('[REDACTED]')
      expect(redacted.session_key).toBe('[REDACTED]')
      expect(redacted.signingKey).toBe('[REDACTED]')
      expect(redacted.encryption_key).toBe('[REDACTED]')
      expect(redacted.masterKey).toBe('[REDACTED]')
      expect(redacted.DATABASE_URL).toBe('[REDACTED]')
      expect(redacted.redis_url).toBe('[REDACTED]')
      expect(redacted.mongodbUri).toBe('[REDACTED]')
      expect(redacted.CONNECTION_STRING).toBe('[REDACTED]')
      expect(redacted.conn_str).toBe('[REDACTED]')

      expect(redacted.sessionId).toBe('sess-keep-001')
      expect(redacted.piSessionId).toBe('pi-sess-keep-002')
      expect(redacted.session).toBe('session-keep-003')
      expect(redacted.localUrl).toBe('http://127.0.0.1:4321/api')
      expect(redacted.publicUrl).toBe('https://example.com/@alice')
      expect(redacted.inputTokens).toBe(120)
      expect(redacted.tokenScope).toBe('turn')
      expect(redacted.firstTokenAtMs).toBe(1700000000000)
    }
  })

  it.each(['Pwd', 'pWD', 'Password', 'PASSword'])('redacts %s in unquoted connection strings', async (key) => {
    const prefix = `CONNECTION_STRING=Server=db.example.invalid;Uid=fixture;${key}=`
    const input = `${prefix}fixtureValue;Token=fixtureToken;Pooling=true`
    const expected = `${prefix}[REDACTED];Token=[REDACTED];Pooling=true`
    const pad = 'x'.repeat(64 * 1024) + ' '
    expect(redactDiagnosticText(input)).toBe(expected)
    expect(await redactDiagnosticLineAsync(input)).toBe(expected)
    expect(await redactDiagnosticLineAsync(pad + input)).toBe(pad + expected)
  })

  it('redacts Cookie and Set-Cookie headers across sync and >64 KiB async paths while preserving non-sensitive fields', async () => {
    const cookieVal1 = ['fixtureCookie', 'Alpha123'].join('_')
    const cookieVal2 = ['fixtureCookie', 'Beta456'].join('_')
    const setCookieVal = ['opaqueSid', 'Gamma789'].join('_')
    const kvCookieSecret = ['kvCookie', 'Delta000'].join('_')

    const cases: Array<{
      name: string
      input: string
      expected: string
      secrets: string[]
    }> = [
      {
        name: 'start-of-line Cookie header with multiple semicolon-separated pairs',
        input: `Cookie: session=${cookieVal1}; theme=dark; csrf=${cookieVal2}`,
        expected: 'Cookie: [REDACTED]',
        secrets: [cookieVal1, cookieVal2, 'theme=dark'],
      },
      {
        name: 'start-of-line Set-Cookie header with attributes and Expires comma',
        input: `Set-Cookie: sid=${setCookieVal}; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; Secure`,
        expected: 'Set-Cookie: [REDACTED]',
        secrets: [setCookieVal, 'HttpOnly'],
      },
      {
        name: 'case-insensitive lowercase cookie header',
        input: `cookie: sid=${cookieVal1}; theme=1`,
        expected: 'cookie: [REDACTED]',
        secrets: [cookieVal1, 'theme=1'],
      },
      {
        name: 'case-insensitive uppercase SET-COOKIE header',
        input: `SET-COOKIE: session=${setCookieVal}; Path=/; HttpOnly`,
        expected: 'SET-COOKIE: [REDACTED]',
        secrets: [setCookieVal],
      },
      {
        name: 'log prefix followed by Cookie header',
        input: `2026-12-30T10:00:00Z INFO req Cookie: session=${cookieVal1}; theme=dark`,
        expected: '2026-12-30T10:00:00Z INFO req Cookie: [REDACTED]',
        secrets: [cookieVal1, 'theme=dark'],
      },
      {
        name: 'curl verbose wire markers before Cookie and Set-Cookie',
        input: `< Set-Cookie: sid=${setCookieVal}; HttpOnly`,
        expected: '< Set-Cookie: [REDACTED]',
        secrets: [setCookieVal],
      },
      {
        name: 'single-quoted Cookie header preserves closing quote and trailing URL',
        input: `curl -H 'Cookie: session=${cookieVal1}; theme=dark' https://example.com/@user`,
        expected: "curl -H 'Cookie: [REDACTED]' https://example.com/@user",
        secrets: [cookieVal1, 'theme=dark'],
      },
      {
        name: 'double-quoted Set-Cookie header preserves closing quote and trailing fields',
        input: `curl -H "Set-Cookie: sid=${setCookieVal}; HttpOnly" sessionId=sess-keep-001`,
        expected: 'curl -H "Set-Cookie: [REDACTED]" sessionId=sess-keep-001',
        secrets: [setCookieVal],
      },
      {
        name: 'backtick-quoted Cookie header preserves closing backtick',
        input: `\`Cookie: session=${cookieVal1}; theme=dark\` piSessionId=pi-keep-002`,
        expected: '`Cookie: [REDACTED]` piSessionId=pi-keep-002',
        secrets: [cookieVal1, 'theme=dark'],
      },
      {
        name: 'multiple quoted Cookie and Set-Cookie headers on one line',
        input: `curl -H 'Cookie: a=${cookieVal1}; b=2' -H "Set-Cookie: c=${setCookieVal}; HttpOnly" https://example.com`,
        expected: `curl -H 'Cookie: [REDACTED]' -H "Set-Cookie: [REDACTED]" https://example.com`,
        secrets: [cookieVal1, setCookieVal],
      },
      {
        name: 'outer single-quoted log message containing Cookie header preserves closing quote',
        input: `msg='req Cookie: session=${cookieVal1}; theme=dark' status=200`,
        expected: "msg='req Cookie: [REDACTED]' status=200",
        secrets: [cookieVal1, 'theme=dark'],
      },
      {
        name: 'outer double-quoted log message containing Set-Cookie header preserves closing quote',
        input: `msg="resp Set-Cookie: sid=${setCookieVal}; Path=/" status=200`,
        expected: 'msg="resp Set-Cookie: [REDACTED]" status=200',
        secrets: [setCookieVal],
      },
      {
        name: 'array and paren wrapped quoted Cookie headers preserve closing quotes and brackets',
        input: `['Cookie: session=${cookieVal1}; theme=dark'] ('Set-Cookie: sid=${setCookieVal}; HttpOnly')`,
        expected: `['Cookie: [REDACTED]'] ('Set-Cookie: [REDACTED]')`,
        secrets: [cookieVal1, setCookieVal],
      },
      {
        name: 'unquoted Cookie header containing internal RFC 6265 quoted value redacts entire line',
        input: `Cookie: sid="${cookieVal1}; inner"; theme=${cookieVal2}`,
        expected: 'Cookie: [REDACTED]',
        secrets: [cookieVal1, cookieVal2],
      },
      {
        name: 'unquoted Cookie header with quoted whole value preserves trailing status field',
        input: `Cookie: "session=${cookieVal1}; theme=dark" status=200`,
        expected: 'Cookie: [REDACTED] status=200',
        secrets: [cookieVal1, 'theme=dark'],
      },
      {
        name: 'unquoted Cookie header with quoted first pair followed by semicolon redacts full header',
        input: `Cookie: "session=${cookieVal1}"; theme=${cookieVal2}`,
        expected: 'Cookie: [REDACTED]',
        secrets: [cookieVal1, cookieVal2],
      },
      {
        name: 'cookie key=value pairs redact values without touching sessionId or piSessionId',
        input: `cookie=${kvCookieSecret} sessionId=sess-keep-001 piSessionId=pi-keep-002 localUrl=http://127.0.0.1:4321`,
        expected: 'cookie=[REDACTED] sessionId=sess-keep-001 piSessionId=pi-keep-002 localUrl=http://127.0.0.1:4321',
        secrets: [kvCookieSecret],
      },
      {
        name: 'already redacted Cookie header remains idempotent',
        input: 'Cookie: [REDACTED]',
        expected: 'Cookie: [REDACTED]',
        secrets: [],
      },
      {
        name: 'already redacted quoted Cookie header remains idempotent',
        input: "'Cookie: [REDACTED]' status=200",
        expected: "'Cookie: [REDACTED]' status=200",
        secrets: [],
      },
      {
        name: 'already redacted Cookie prefix followed by semicolon still redacts trailing secret',
        input: `Cookie: [REDACTED]; sid=${cookieVal1}`,
        expected: 'Cookie: [REDACTED]',
        secrets: [cookieVal1],
      },
    ]

    const pad = 'p'.repeat(70_000)
    for (const tc of cases) {
      const syncOut = redactDiagnosticText(tc.input)
      const shortAsyncOut = await redactDiagnosticLineAsync(tc.input)
      expect(syncOut, `sync: ${tc.name}`).toBe(tc.expected)
      expect(shortAsyncOut, `short async: ${tc.name}`).toBe(tc.expected)
      for (const secret of tc.secrets) {
        expect(syncOut, `sync leaked ${secret}`).not.toContain(secret)
        expect(shortAsyncOut, `short async leaked ${secret}`).not.toContain(secret)
      }

      const longInput = `INFO pad=${pad} ${tc.input}`
      const longExpected = `INFO pad=${pad} ${tc.expected}`
      expect(longInput.length).toBeGreaterThan(64 * 1024)
      const longAsyncOut = await redactDiagnosticLineAsync(longInput)
      expect(longAsyncOut, `long async: ${tc.name}`).toBe(longExpected)
      for (const secret of tc.secrets) {
        expect(longAsyncOut, `long async leaked ${secret}`).not.toContain(secret)
      }
    }

    // Valid JSON lines containing Cookie/Set-Cookie headers (unescaped, escaped, and multiline) on <= 64 KiB and > 64 KiB lines.
    const shortJson = `{"header":"Cookie: session=${cookieVal1}; theme=dark","escaped":"Set-Cookie:\\u0020sid=${setCookieVal};\\u0020HttpOnly","multiline":"GET / HTTP/1.1\\nCookie: sid=${cookieVal2}; theme=dark\\nHost: example.com","sessionId":"sess-keep-001","piSessionId":"pi-keep-002","localUrl":"http://127.0.0.1:4321"}`
    const longJson = `{"pad":"${pad}","header":"Cookie: session=${cookieVal1}; theme=dark","escaped":"Set-Cookie:\\u0020sid=${setCookieVal};\\u0020HttpOnly","multiline":"GET / HTTP/1.1\\nCookie: sid=${cookieVal2}; theme=dark\\nHost: example.com","sessionId":"sess-keep-001","piSessionId":"pi-keep-002","localUrl":"http://127.0.0.1:4321"}`
    expect(longJson.length).toBeGreaterThan(64 * 1024)

    for (const redacted of [
      redactDiagnosticText(shortJson),
      await redactDiagnosticLineAsync(shortJson),
      await redactDiagnosticLineAsync(longJson),
    ]) {
      expect(redacted).not.toContain(cookieVal1)
      expect(redacted).not.toContain(cookieVal2)
      expect(redacted).not.toContain(setCookieVal)
      expect(redacted).toContain('"header":"Cookie: [REDACTED]"')
      expect(redacted).toContain('"escaped":"Set-Cookie: [REDACTED]"')
      expect(redacted).toContain('"multiline":"GET / HTTP/1.1\\nCookie: [REDACTED]\\nHost: example.com"')
      expect(redacted).toContain('"sessionId":"sess-keep-001"')
      expect(redacted).toContain('"piSessionId":"pi-keep-002"')
      expect(redacted).toContain('"localUrl":"http://127.0.0.1:4321"')
    }
  })

  it('redacts arbitrary URI authority userinfo across sync and >64 KiB async paths without harming path or query @', async () => {
    const pgPass = ['pgPass', 'Fixture123'].join('_')
    const redisPass = ['redisPass', 'Fixture456'].join('_')
    const tokenUser = ['tokUser', 'Fixture789'].join('_')
    const atPass = ['p@ss', 'w@rd', 'Fixture000'].join('@')
    const ipv6Pass = ['ipv6Pass', 'Fixture111'].join('_')
    const queryTok = ['queryTok', 'Fixture222'].join('_')
    const parenPass = ['alpha', '(beta)'].join('')
    const closeParenPass = ['alpha', ')beta'].join('')
    const apostrophePass = ['a', "'b"].join('')
    const commaPass = ['a', ',b'].join('')
    const semicolonPass = ['a', ';b'].join('')
    const atAndParenPass = ['p@ss', '(beta)'].join('')
    const atAndCloseParenPass = ['p@ss', ')beta'].join('')
    const atAndApostrophePass = ['p@ss', "'beta"].join('')
    const atAndCommaPass = ['p@ss', ',beta'].join('')
    const atAndSemicolonPass = ['p@ss', ';beta'].join('')
    const atAndSemiParenPass = ['p@ss', ';beta(gamma)'].join('')
    const numericSemiParenPass = ['1234', ';beta(gamma)'].join('')
    const percentPass = ['a%28b', '%29c'].join('')
    const userSoftPass = ['fixturePass', 'UserSoft1'].join('_')
    const apostropheUser = ['fix', "'ture"].join('')
    const parenUser = ['user', '(name)'].join('')
    const closeParenUser = ['user', ')name'].join('')
    const commaUser = ['user', ',name'].join('')
    const semicolonUser = ['user', ';name'].join('')
    const dottedApostropheUser = ['jane.doe', "'1"].join('')
    const dottedParenUser = ['jane.doe', '(ops)'].join('')

    const pgUrl = buildUrl('postgresql', ['dbuser', pgPass].join(':'), 'db.example/app')
    const pgApostropheUserUrl = buildUrl('postgresql', [apostropheUser, userSoftPass].join(':'), 'db.example.invalid/app')
    const pgParenUserUrl = buildUrl('postgresql', [parenUser, userSoftPass].join(':'), 'host/db')
    const pgCloseParenUserUrl = buildUrl('postgresql', [closeParenUser, userSoftPass].join(':'), 'host/db')
    const pgCommaUserUrl = buildUrl('postgresql', [commaUser, userSoftPass].join(':'), 'host/db')
    const pgSemicolonUserUrl = buildUrl('postgresql', [semicolonUser, userSoftPass].join(':'), 'host/db')
    const pgApostropheUserBareHostUrl = buildUrl('postgresql', [apostropheUser, userSoftPass].join(':'), 'db.example.invalid')
    const pgParenUserBareHostUrl = buildUrl('postgresql', [parenUser, userSoftPass].join(':'), 'db.example.invalid')
    const pgApostropheUserIpv6Url = buildUrl('postgresql', [apostropheUser, userSoftPass].join(':'), '[::1]:5432/app')
    const pgParenUserAtParenPassUrl = buildUrl('postgresql', [parenUser, atAndParenPass].join(':'), 'db.example.invalid/app')
    const pgDottedApostropheUserUrl = buildUrl('postgresql', [dottedApostropheUser, userSoftPass].join(':'), 'db.example.invalid/app')
    const pgDottedParenUserUrl = buildUrl('postgresql', [dottedParenUser, userSoftPass].join(':'), 'db.example.invalid/app')
    const pgPlainCredUrl = buildUrl('postgresql', ['user', userSoftPass].join(':'), 'db.example.invalid/app')
    const bareCredFragment = `${['user', userSoftPass].join(':')}@db.example.invalid/app`
    const pgParenUrl = buildUrl('postgresql', ['fixture', parenPass].join(':'), 'db.example.invalid/app')
    const pgCloseParenUrl = buildUrl('postgresql', ['fixture', closeParenPass].join(':'), 'db.example.invalid/app')
    const pgApostropheUrl = buildUrl('postgresql', ['fixture', apostrophePass].join(':'), 'host/db')
    const pgCommaUrl = buildUrl('postgresql', ['fixture', commaPass].join(':'), 'host/db')
    const pgSemicolonUrl = buildUrl('postgresql', ['fixture', semicolonPass].join(':'), 'host/db')
    const pgAtParenUrl = buildUrl('postgresql', ['fixture', atAndParenPass].join(':'), 'db.example.invalid/app')
    const pgAtCloseParenUrl = buildUrl('postgresql', ['fixture', atAndCloseParenPass].join(':'), 'db.example.invalid/app')
    const pgAtApostropheUrl = buildUrl('postgresql', ['fixture', atAndApostrophePass].join(':'), 'db.example.invalid/app')
    const pgAtCommaUrl = buildUrl('postgresql', ['fixture', atAndCommaPass].join(':'), 'db.example.invalid/app')
    const pgAtSemicolonUrl = buildUrl('postgresql', ['fixture', atAndSemicolonPass].join(':'), 'db.example.invalid/app')
    const pgAtSemiParenBareHostUrl = buildUrl('postgresql', ['fixture', atAndSemiParenPass].join(':'), 'db.example.invalid')
    const pgDottedUserNumericPassBareHostUrl = buildUrl('postgresql', ['jane.doe', numericSemiParenPass].join(':'), 'db.example.invalid')
    const pgPercentUrl = buildUrl('postgresql', ['fixture', percentPass].join(':'), 'db.example.invalid/app')
    const redisParenUrl = buildUrl('redis', ['', parenPass].join(':'), 'host:6379')
    const ipv6ParenUrl = buildUrl('http', ['user', parenPass].join(':'), '[::1]:8080/path')
    const userPassHostUrl = buildUrl('https', ['user', pgPass].join(':'), 'host')
    const userPassHostPortUrl = buildUrl('https', ['user', pgPass].join(':'), 'host:8080')
    const pgParenBareHostUrl = buildUrl('postgresql', ['fixture', parenPass].join(':'), 'db.example.invalid')
    const redisUrl = buildUrl('redis', ['', redisPass].join(':'), 'host:6379')
    const httpsTokenUrl = buildUrl('https', tokenUser, 'host/path')
    const mongoAtPassUrl = buildUrl('mongodb+srv', ['admin', atPass].join(':'), 'cluster.example.net/db?retryWrites=true')
    const ipv6Url = buildUrl('http', ['user', ipv6Pass].join(':'), '[::1]:8080/path')
    const jdbcUrl = `jdbc:${buildUrl('postgresql', ['dbuser', pgPass].join(':'), 'db.example:5432/app')}`
    const queryUrl = buildUrl('https', ['token', pgPass].join(':'), `api.example.com/v1?token=${queryTok}&ok=1`)
    const redirectUrl = `https://example.com/?next=${buildUrl('https', tokenUser, 'other.example/app')}`
    const wsUrl = buildUrl('ws', tokenUser, 'stream.example/ws')
    const scheme32 = 'a'.repeat(32)
    const scheme32Url = buildUrl(scheme32, tokenUser, 'host/path')
    const scheme33 = 'a'.repeat(33)
    const scheme33Url = buildUrl(scheme33, tokenUser, 'host/path')
    const scheme1Url = buildUrl('a', tokenUser, 'host/path')
    const digitSchemeUrl = buildUrl('1http', tokenUser, 'host/path')

    const cases: Array<{
      name: string
      input: string
      expected: string
      secrets: string[]
    }> = [
      {
        name: 'postgresql user:pass@host/app',
        input: `connecting ${pgUrl}`,
        expected: 'connecting postgresql://[REDACTED]@db.example/app',
        secrets: [pgPass, 'dbuser'],
      },
      {
        name: 'bare postgresql URL with apostrophe in username',
        input: pgApostropheUserUrl,
        expected: 'postgresql://[REDACTED]@db.example.invalid/app',
        secrets: [userSoftPass, apostropheUser],
      },
      {
        name: 'bare postgresql URL with parentheses in username',
        input: pgParenUserUrl,
        expected: 'postgresql://[REDACTED]@host/db',
        secrets: [userSoftPass, parenUser],
      },
      {
        name: 'bare postgresql URL with closing parenthesis in username',
        input: pgCloseParenUserUrl,
        expected: 'postgresql://[REDACTED]@host/db',
        secrets: [userSoftPass, closeParenUser],
      },
      {
        name: 'bare postgresql URL with comma in username',
        input: pgCommaUserUrl,
        expected: 'postgresql://[REDACTED]@host/db',
        secrets: [userSoftPass, commaUser],
      },
      {
        name: 'bare postgresql URL with semicolon in username',
        input: pgSemicolonUserUrl,
        expected: 'postgresql://[REDACTED]@host/db',
        secrets: [userSoftPass, semicolonUser],
      },
      {
        name: 'bare postgresql URLs with a dotted username before a comma or semicolon',
        input: ['build.bot,prod', 'build.bot;prod'].map((user) =>
          buildUrl('postgresql', `${user}:${userSoftPass}`, 'db.example.invalid/app'),
        ).join(' '),
        expected: 'postgresql://[REDACTED]@db.example.invalid/app postgresql://[REDACTED]@db.example.invalid/app',
        secrets: ['build.bot', userSoftPass],
      },
      {
        name: 'bare postgresql URLs with soft punctuation in username followed by IPv6, @/paren password, dotted username, or trailing email',
        input: [
          pgApostropheUserIpv6Url,
          pgParenUserAtParenPassUrl,
          pgDottedApostropheUserUrl,
          pgDottedParenUserUrl,
          `${pgApostropheUserBareHostUrl},admin@example.com`,
          `(${pgParenUserBareHostUrl})admin@example.com`,
        ].join(' '),
        expected: [
          'postgresql://[REDACTED]@[::1]:5432/app',
          'postgresql://[REDACTED]@db.example.invalid/app',
          'postgresql://[REDACTED]@db.example.invalid/app',
          'postgresql://[REDACTED]@db.example.invalid/app',
          ['postgresql://[REDACTED]@db.example.invalid', 'admin@example.com'].join(','),
          ['(postgresql://[REDACTED]@db.example.invalid)', 'admin@example.com'].join(''),
        ].join(' '),
        secrets: [userSoftPass, atAndParenPass, apostropheUser, parenUser, dottedApostropheUser, dottedParenUser],
      },
      {
        name: 'DATABASE_URL assignment with apostrophe in username redacts full value',
        input: `DATABASE_URL=${pgApostropheUserUrl} sessionId=sess-keep-001`,
        expected: 'DATABASE_URL=[REDACTED] sessionId=sess-keep-001',
        secrets: [userSoftPass, apostropheUser, 'db.example.invalid'],
      },
      {
        name: 'bare postgresql URL with parentheses in password',
        input: pgParenUrl,
        expected: 'postgresql://[REDACTED]@db.example.invalid/app',
        secrets: [parenPass, 'alpha', 'beta', 'fixture'],
      },
      {
        name: 'bare postgresql URL with closing parenthesis in password',
        input: pgCloseParenUrl,
        expected: 'postgresql://[REDACTED]@db.example.invalid/app',
        secrets: [closeParenPass, 'alpha', 'beta', 'fixture'],
      },
      {
        name: 'bare postgresql URL with apostrophe in password',
        input: pgApostropheUrl,
        expected: 'postgresql://[REDACTED]@host/db',
        secrets: [apostrophePass, 'fixture'],
      },
      {
        name: 'bare postgresql URL with comma in password',
        input: pgCommaUrl,
        expected: 'postgresql://[REDACTED]@host/db',
        secrets: [commaPass, 'fixture'],
      },
      {
        name: 'bare postgresql URL with semicolon in password',
        input: pgSemicolonUrl,
        expected: 'postgresql://[REDACTED]@host/db',
        secrets: [semicolonPass, 'fixture'],
      },
      {
        name: 'bare postgresql URL with @ and parentheses in password',
        input: pgAtParenUrl,
        expected: 'postgresql://[REDACTED]@db.example.invalid/app',
        secrets: [atAndParenPass, 'p@ss', 'beta', 'fixture'],
      },
      {
        name: 'bare postgresql URL with @ before closing paren, apostrophe, comma, or semicolon in password',
        input: `${pgAtCloseParenUrl} ${pgAtApostropheUrl} ${pgAtCommaUrl} ${pgAtSemicolonUrl}`,
        expected: [
          'postgresql://[REDACTED]@db.example.invalid/app',
          'postgresql://[REDACTED]@db.example.invalid/app',
          'postgresql://[REDACTED]@db.example.invalid/app',
          'postgresql://[REDACTED]@db.example.invalid/app',
        ].join(' '),
        secrets: [atAndCloseParenPass, atAndApostrophePass, atAndCommaPass, atAndSemicolonPass, 'p@ss', 'beta'],
      },
      {
        name: 'bare postgresql URL with @ before soft punctuation ending at bare host',
        input: pgAtSemiParenBareHostUrl,
        expected: 'postgresql://[REDACTED]@db.example.invalid',
        secrets: [atAndSemiParenPass, 'p@ss', 'beta', 'gamma', 'fixture'],
      },
      {
        name: 'bare postgresql URL with dotted username and numeric password prefix before soft punctuation ending at bare host',
        input: pgDottedUserNumericPassBareHostUrl,
        expected: 'postgresql://[REDACTED]@db.example.invalid',
        secrets: [numericSemiParenPass, '1234', 'beta', 'gamma', 'jane.doe'],
      },
      {
        name: 'bare postgresql URL with percent-encoded password',
        input: pgPercentUrl,
        expected: 'postgresql://[REDACTED]@db.example.invalid/app',
        secrets: [percentPass, 'fixture'],
      },
      {
        name: 'redis empty-user URL with parentheses in password',
        input: `cache=${redisParenUrl}`,
        expected: 'cache=redis://[REDACTED]@host:6379',
        secrets: [parenPass, 'alpha', 'beta'],
      },
      {
        name: 'IPv6 bracketed host with parentheses in password preserves host brackets',
        input: `proxy=${ipv6ParenUrl}`,
        expected: 'proxy=http://[REDACTED]@[::1]:8080/path',
        secrets: [parenPass, 'alpha', 'beta'],
      },
      {
        name: 'DATABASE_URL assignment with parentheses in password redacts full value',
        input: `DATABASE_URL=${pgParenUrl} sessionId=sess-keep-001`,
        expected: 'DATABASE_URL=[REDACTED] sessionId=sess-keep-001',
        secrets: [parenPass, 'fixture', 'db.example.invalid'],
      },
      {
        name: 'DATABASE_URL key=value redacts entire connection string value',
        input: `DATABASE_URL=${pgUrl} sessionId=sess-keep-001`,
        expected: 'DATABASE_URL=[REDACTED] sessionId=sess-keep-001',
        secrets: [pgPass, 'dbuser', 'db.example'],
      },
      {
        name: 'REDIS_URL key=value redacts entire connection string value',
        input: `REDIS_URL=${redisUrl}`,
        expected: 'REDIS_URL=[REDACTED]',
        secrets: [redisPass],
      },
      {
        name: 'MONGODB_URI key=value redacts entire connection string value',
        input: `MONGODB_URI=${mongoAtPassUrl}`,
        expected: 'MONGODB_URI=[REDACTED]',
        secrets: [atPass],
      },
      {
        name: 'redis :pass@host:6379 without username',
        input: `cache=${redisUrl}`,
        expected: 'cache=redis://[REDACTED]@host:6379',
        secrets: [redisPass],
      },
      {
        name: 'https token@host/path',
        input: `curl ${httpsTokenUrl}`,
        expected: 'curl https://[REDACTED]@host/path',
        secrets: [tokenUser],
      },
      {
        name: 'mongodb+srv with @ characters inside password',
        input: `dsn=${mongoAtPassUrl}`,
        expected: 'dsn=mongodb+srv://[REDACTED]@cluster.example.net/db?retryWrites=true',
        secrets: [atPass, 'p@ss', 'w@rd', 'Fixture000'],
      },
      {
        name: 'IPv6 bracketed host literal preserves host brackets',
        input: `proxy=${ipv6Url}`,
        expected: 'proxy=http://[REDACTED]@[::1]:8080/path',
        secrets: [ipv6Pass],
      },
      {
        name: 'jdbc:postgresql prefix extracts postgresql scheme and redacts userinfo',
        input: `jdbc=${jdbcUrl}`,
        expected: 'jdbc=jdbc:postgresql://[REDACTED]@db.example:5432/app',
        secrets: [pgPass],
      },
      {
        name: 'URL with sensitive-named username and sensitive query parameter preserves host/path',
        input: `localUrl=${queryUrl}`,
        expected: 'localUrl=https://[REDACTED]@api.example.com/v1?token=[REDACTED]',
        secrets: [pgPass, queryTok],
      },
      {
        name: 'nested redirect URL in query parameter redacts nested userinfo',
        input: `redirect=${redirectUrl}`,
        expected: 'redirect=https://example.com/?next=https://[REDACTED]@other.example/app',
        secrets: [tokenUser],
      },
      {
        name: '2-char scheme ws:// is valid',
        input: `socket=${wsUrl}`,
        expected: 'socket=ws://[REDACTED]@stream.example/ws',
        secrets: [tokenUser],
      },
      {
        name: '32-char scheme is valid',
        input: `custom=${scheme32Url}`,
        expected: `custom=${scheme32}://[REDACTED]@host/path`,
        secrets: [tokenUser],
      },
      {
        name: '33-char scheme, 1-char scheme, and digit-leading scheme are ignored',
        input: `${scheme33Url} ${scheme1Url} ${digitSchemeUrl}`,
        expected: `${scheme33Url} ${scheme1Url} ${digitSchemeUrl}`,
        secrets: [],
      },
      {
        name: 'URL path @ is never redacted',
        input: 'localUrl=https://example.com/@user',
        expected: 'localUrl=https://example.com/@user',
        secrets: [],
      },
      {
        name: 'URL query and fragment @ are never redacted',
        input: 'https://example.com?email=user@example.com https://example.com#section@1',
        expected: 'https://example.com?email=user@example.com https://example.com#section@1',
        secrets: [],
      },
      {
        name: 'authority delimiter stops before later email addresses',
        input: '"https://example.com", (https://example.com) <https://example.com>;email=admin@example.com',
        expected: '"https://example.com", (https://example.com) <https://example.com>;email=admin@example.com',
        secrets: [],
      },
      {
        name: 'URL immediately followed by semicolon and email is not redacted',
        input: 'https://example.com;email=admin@example.com',
        expected: 'https://example.com;email=admin@example.com',
        secrets: [],
      },
      {
        name: 'URL immediately followed by comma and email is not redacted',
        input: 'https://example.com,admin@example.com',
        expected: 'https://example.com,admin@example.com',
        secrets: [],
      },
      {
        name: 'URL immediately followed by closing paren or apostrophe and email is not redacted',
        input: "(https://example.com)admin@example.com (https://example.com),admin@example.com (https://example.com);email=admin@example.com 'https://example.com',admin@example.com",
        expected: "(https://example.com)admin@example.com (https://example.com),admin@example.com (https://example.com);email=admin@example.com 'https://example.com',admin@example.com",
        secrets: [],
      },
      {
        name: 'single-label bare host followed by soft punctuation and email or @scope package is not redacted',
        input: "https://host,admin@example.com https://host;email=admin@example.com 'https://host',admin@example.com (https://host)admin@example.com https://host,pkg=@scope/name",
        expected: "https://host,admin@example.com https://host;email=admin@example.com 'https://host',admin@example.com (https://host)admin@example.com https://host,pkg=@scope/name",
        secrets: [],
      },
      {
        name: 'bare host followed by soft punctuation and non-URI credentials does not swallow preceding host',
        input: [
          ['https://example.com', bareCredFragment].join(','),
          ['https://example.com', bareCredFragment].join(';'),
          ["'https://example.com'", bareCredFragment].join(','),
          ['(https://example.com)', bareCredFragment].join(''),
          ['http://localhost', bareCredFragment].join(','),
        ].join(' '),
        expected: [
          ['https://example.com', bareCredFragment].join(','),
          ['https://example.com', bareCredFragment].join(';'),
          ["'https://example.com'", bareCredFragment].join(','),
          ['(https://example.com)', bareCredFragment].join(''),
          ['http://localhost', bareCredFragment].join(','),
        ].join(' '),
        secrets: [],
      },
      {
        name: 'bare host followed by comma and credentialed URI redacts only the trailing URI userinfo',
        input: [
          ['https://example.com', pgPlainCredUrl].join(','),
          ['https://example.com', pgApostropheUserUrl].join(','),
        ].join(' '),
        expected: [
          ['https://example.com', 'postgresql://[REDACTED]@db.example.invalid/app'].join(','),
          ['https://example.com', 'postgresql://[REDACTED]@db.example.invalid/app'].join(','),
        ].join(' '),
        secrets: [userSoftPass, apostropheUser],
      },
      {
        name: 'IPv6 host without credentials followed by comma and email is not redacted',
        input: ['http://[::1]:8080/path http://[::1]', 'admin@example.com'].join(','),
        expected: ['http://[::1]:8080/path http://[::1]', 'admin@example.com'].join(','),
        secrets: [],
      },
      {
        name: 'bare token userinfo before host:port and trailing comma email preserves host and email',
        input: `${buildUrl('https', tokenUser, 'host:8080')},admin@example.com`,
        expected: ['https://[REDACTED]@host:8080', 'admin@example.com'].join(','),
        secrets: [tokenUser],
      },
      {
        name: 'user:pass URL followed by comma and email preserves host and email',
        input: `${userPassHostUrl},admin@example.com`,
        expected: ['https://[REDACTED]@host', 'admin@example.com'].join(','),
        secrets: [pgPass],
      },
      {
        name: 'user:pass URL followed by semicolon and email preserves host and email',
        input: `${userPassHostUrl};email=admin@example.com`,
        expected: ['https://[REDACTED]@host', 'email=admin@example.com'].join(';'),
        secrets: [pgPass],
      },
      {
        name: 'user:pass URL wrapped in parens followed by email preserves host and email',
        input: `(${userPassHostUrl})admin@example.com (${userPassHostUrl}),admin@example.com (${userPassHostUrl});email=admin@example.com`,
        expected: [
          ['(https://[REDACTED]@host)', 'admin@example.com'].join(''),
          ['(https://[REDACTED]@host)', 'admin@example.com'].join(','),
          ['(https://[REDACTED]@host)', 'email=admin@example.com'].join(';'),
        ].join(' '),
        secrets: [pgPass],
      },
      {
        name: 'user:pass URL with port or paren password followed by trailing punctuation and email preserves host and email',
        input: `${userPassHostPortUrl},admin@example.com ${pgParenBareHostUrl};email=admin@example.com (${pgParenBareHostUrl})admin@example.com`,
        expected: [
          ['https://[REDACTED]@host:8080', 'admin@example.com'].join(','),
          ['postgresql://[REDACTED]@db.example.invalid', 'email=admin@example.com'].join(';'),
          ['(postgresql://[REDACTED]@db.example.invalid)', 'admin@example.com'].join(''),
        ].join(' '),
        secrets: [pgPass, parenPass, 'fixture'],
      },
      {
        name: 'host:port URL without credentials followed by comma, semicolon, or paren and email is not redacted',
        input: [
          ['https://example.com:8080', 'admin@example.com'].join(','),
          ['https://example.com:8080', 'email=admin@example.com'].join(';'),
          ['(https://example.com:8080)', 'admin@example.com'].join(''),
          ['https://host:8080', 'admin@example.com'].join(','),
          ['https://host:8080', 'email=admin@example.com'].join(';'),
          ['(https://host:8080)', 'admin@example.com'].join(''),
        ].join(' '),
        expected: [
          ['https://example.com:8080', 'admin@example.com'].join(','),
          ['https://example.com:8080', 'email=admin@example.com'].join(';'),
          ['(https://example.com:8080)', 'admin@example.com'].join(''),
          ['https://host:8080', 'admin@example.com'].join(','),
          ['https://host:8080', 'email=admin@example.com'].join(';'),
          ['(https://host:8080)', 'admin@example.com'].join(''),
        ].join(' '),
        secrets: [],
      },
      {
        name: 'already redacted URL userinfo remains idempotent',
        input: 'postgresql://[REDACTED]@db.example/app',
        expected: 'postgresql://[REDACTED]@db.example/app',
        secrets: [],
      },
    ]

    const pad = 'u'.repeat(70_000)
    for (const tc of cases) {
      const syncOut = redactDiagnosticText(tc.input)
      const shortAsyncOut = await redactDiagnosticLineAsync(tc.input)
      expect(syncOut, `sync: ${tc.name}`).toBe(tc.expected)
      expect(shortAsyncOut, `short async: ${tc.name}`).toBe(tc.expected)
      for (const secret of tc.secrets) {
        expect(syncOut, `sync leaked ${secret}`).not.toContain(secret)
        expect(shortAsyncOut, `short async leaked ${secret}`).not.toContain(secret)
      }

      const longInput = `INFO pad=${pad} ${tc.input}`
      const longExpected = `INFO pad=${pad} ${tc.expected}`
      expect(longInput.length).toBeGreaterThan(64 * 1024)
      const longAsyncOut = await redactDiagnosticLineAsync(longInput)
      expect(longAsyncOut, `long async: ${tc.name}`).toBe(longExpected)
      for (const secret of tc.secrets) {
        expect(longAsyncOut, `long async leaked ${secret}`).not.toContain(secret)
      }
    }

    // Valid JSON lines with unescaped and escaped URL userinfo on <= 64 KiB and > 64 KiB lines.
    const escapedDsn = `postgresql:\\/\\/dbuser:${pgPass.replace('_', '\\u0040')}@db.example\\/app`
    const shortJson = `{"dsn":"${pgUrl}","parenDsn":"${pgParenUrl}","apostropheUserDsn":"${pgApostropheUserUrl}","escapedDsn":"${escapedDsn}","publicUrl":"https://example.com/@user","sessionId":"sess-keep-001","piSessionId":"pi-keep-002"}`
    const longJson = `{"pad":"${pad}","dsn":"${pgUrl}","parenDsn":"${pgParenUrl}","apostropheUserDsn":"${pgApostropheUserUrl}","escapedDsn":"${escapedDsn}","publicUrl":"https://example.com/@user","sessionId":"sess-keep-001","piSessionId":"pi-keep-002"}`
    expect(longJson.length).toBeGreaterThan(64 * 1024)

    for (const redacted of [
      redactDiagnosticText(shortJson),
      await redactDiagnosticLineAsync(shortJson),
      await redactDiagnosticLineAsync(longJson),
    ]) {
      expect(redacted).not.toContain(pgPass)
      expect(redacted).not.toContain(parenPass)
      expect(redacted).not.toContain(userSoftPass)
      expect(redacted).not.toContain(apostropheUser)
      expect(redacted).not.toContain('Fixture123')
      expect(redacted).toContain('"dsn":"postgresql://[REDACTED]@db.example/app"')
      expect(redacted).toContain('"parenDsn":"postgresql://[REDACTED]@db.example.invalid/app"')
      expect(redacted).toContain('"apostropheUserDsn":"postgresql://[REDACTED]@db.example.invalid/app"')
      expect(redacted).toContain('"escapedDsn":"postgresql://[REDACTED]@db.example/app"')
      expect(redacted).toContain('"publicUrl":"https://example.com/@user"')
      expect(redacted).toContain('"sessionId":"sess-keep-001"')
      expect(redacted).toContain('"piSessionId":"pi-keep-002"')
    }
  })

  it('redacts cookies, connection strings and URL userinfo in paginated short and >64 KiB pipeline logs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wrenyard-redaction-log-'))
    tempRoots.push(root)
    const runsDir = join(root, 'runs')
    await mkdir(runsDir, { recursive: true })
    const logPath = join(runsDir, 'pl-cookie-url-redaction.log')

    const cookieSecret = ['logCookie', 'SecretAlpha1'].join('_')
    const setCookieSecret = ['logSetCookie', 'SecretBeta2'].join('_')
    const dbPass = ['logDbPass', 'SecretGamma3'].join('_')
    const redisPass = ['logRedisPass', 'SecretDelta4'].join('_')
    const connPass = ['logConnPass', 'Fixture5'].join('_')
    const pad = 'x'.repeat(70_000)

    const pgUrl = buildUrl('postgresql', ['admin', dbPass].join(':'), 'db.example/app')
    const conn = `CONNECTION_STRING=Server=db.example.invalid;Uid=fixture;Pwd=${connPass}`
    const redisUrl = buildUrl('redis', ['', redisPass].join(':'), 'cache.example:6379')

    const rawLog = [
      `Cookie: session=${cookieSecret}; theme=dark`,
      `Set-Cookie: sid=${setCookieSecret}; Path=/; HttpOnly`,
      `DATABASE_URL=${pgUrl}`,
      conn,
      `INFO pad=${pad} ${conn}`,
      `INFO pad=${pad} Cookie: session=${cookieSecret}; theme=dark`,
      `INFO pad=${pad} Set-Cookie: sid=${setCookieSecret}; HttpOnly`,
      `INFO pad=${pad} connect=${redisUrl} sessionId=sess-keep-001`,
    ].join('\n') + '\n'

    await writeFile(logPath, rawLog, 'utf8')
    const rawBuf = Buffer.from(rawLog, 'utf8')

    for (const secret of [cookieSecret, setCookieSecret, dbPass, redisPass, connPass]) {
      const firstOffset = rawBuf.indexOf(secret)
      const lastOffset = rawBuf.lastIndexOf(secret)
      expect(firstOffset).toBeGreaterThan(0)
      for (const offset of new Set([firstOffset, lastOffset])) {
        const page = await readPipelineLogPage(logPath, {
          runId: 'pl-cookie-url-redaction',
          offset,
          limit: 64,
          isTerminal: true,
        })
        expect(page.content).not.toContain(secret)
      }
    }

    const tail = await readPipelineLogPage(logPath, {
      runId: 'pl-cookie-url-redaction',
      tailLines: 1,
      limit: 128,
      isTerminal: true,
    })
    expect(tail.content).toContain('connect=redis://[REDACTED]@cache.example:6379 sessionId=sess-keep-001\n')
    expect(tail.content).not.toContain(redisPass)
  })
})
