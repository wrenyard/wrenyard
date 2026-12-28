// Source: multi-device environment management spec, D2; allowlist, stash and
// workspace.sync cases: single-owner workspace sync spec (2026-12-14).
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { WORKSPACE_SYNC_MAX_FILE_BYTES, WorkspaceSync, type WorkspaceSyncLog } from '../lib/daemon/services/workspace-sync.mts'
import { getWrenyardEventBus } from '../lib/events/event-bus.mts'
import { registerCoreHandlers } from '../lib/server/handlers/core.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let root: string, remote: string, local: string, peer: string, trace: string
let sync: WorkspaceSync
let log: Mock<WorkspaceSyncLog>
const device = 'Atlas'
const subject = `chore(workspace): sync from ${device}`

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TRACE2_EVENT: '' } }).trim()
}

function gitCommands(): string[][] {
  if (!existsSync(trace)) return []
  return readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(event => event.event === 'start' && Array.isArray(event.argv)).map(event => event.argv)
}

function makeSync(workspaceSync: unknown, workspaceRoot = local) {
  const config = normalizeWrenyardServiceConfig({ envName: device, workspaceSync, workspace: { root: workspaceRoot } }, { configDir: root })
  return new WorkspaceSync(workspaceRoot, () => config, { log })
}

function writeTree(cwd: string, files: Record<string, string | Buffer>) {
  for (const [file, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), contents)
  }
}

const committed = (cwd: string, rev = 'HEAD') => git(cwd, 'diff-tree', '--no-commit-id', '--name-only', '-r', rev).split('\n').sort()
const changes = (cwd: string) => git(cwd, 'status', '--porcelain').split('\n').map(line => line.trim()).sort()
const stashes = (cwd: string) => git(cwd, 'stash', 'list', '--format=%H %gs')

function commitFile(cwd: string, file: string, contents: string) {
  writeFileSync(join(cwd, file), contents)
  git(cwd, 'add', '--', file)
  git(cwd, 'commit', '-qm', `Update ${file}`)
  return head(cwd)
}

const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD')
const status = (cwd: string) => git(cwd, 'status', '--porcelain')
const pushPeer = () => git(peer, 'push', 'origin', 'main')
const lockFiles = () => readdirSync(join(local, 'tickets')).filter(name => /^\.lock(?:$|-)/.test(name))

function recordLockInHook(name: string) {
  writeFileSync(join(local, '.git', 'hooks', name), `#!/bin/sh\ntest -d tickets/.lock && touch ../${name}-locked\n`, { mode: 0o700 })
}

async function duringTransport(phase: 'fetch' | 'push', action: () => void) {
  // Hold the local transport before handing off to the real remote-side Git process.
  const [setting, program] = phase === 'fetch' ? ['uploadpack', 'git-upload-pack'] : ['receivepack', 'git-receive-pack']
  writeFileSync(join(root, 'pause-transport.sh'), '#!/bin/sh\ntouch ../transport-entered\nwhile [ ! -f ../transport-release ]; do sleep 0.05; done\nexec "$@"\n')
  git(local, 'config', `remote.origin.${setting}`, `sh ../pause-transport.sh ${program}`)
  const round = sync.run()
  try {
    await vi.waitFor(() => expect(existsSync(join(root, 'transport-entered'))).toBe(true), { timeout: 3000 })
    expect(sync.run()).toBe(round)
    action()
  } finally {
    writeFileSync(join(root, 'transport-release'), '')
    await round
  }
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-sync-')))
  remote = join(root, 'origin.git')
  local = join(root, 'local')
  peer = join(root, 'peer')
  trace = join(root, 'git-trace.jsonl')
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'))
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.stubEnv('GIT_TRACE2_EVENT', trace)
  git(root, 'init', '-q', '--bare', '-b', 'main', remote)
  git(root, 'clone', '-q', remote, local)
  git(local, 'config', 'user.name', 'Fixture')
  git(local, 'config', 'user.email', 'noreply@example.org')
  mkdirSync(join(local, 'tickets'))
  writeFileSync(join(local, 'tickets', 'ledger.txt'), 'base\n')
  commitFile(local, 'notes.txt', 'base\n')
  git(local, 'add', '--', 'tickets/ledger.txt')
  git(local, 'commit', '-qm', 'Initialize ticket ledger')
  git(local, 'push', 'origin', 'main')
  git(root, 'clone', '-q', remote, peer)
  git(peer, 'config', 'user.name', 'Fixture')
  git(peer, 'config', 'user.email', 'noreply@example.org')
  log = vi.fn<WorkspaceSyncLog>()
  sync = makeSync({ enabled: true })
})

afterEach(async () => {
  try {
    await sync.stop()
    expect(lockFiles()).toEqual([])
    for (const command of gitCommands().filter(args => args.includes('push'))) {
      expect(command).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(?:--force|--mirror$|-f$|\+refs\/)/)]))
    }
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})

it('runs no Git commands when sync is absent or explicitly disabled', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  for (const config of [undefined, { enabled: false }]) {
    sync = makeSync(config)
    sync.start(() => true)
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    await sync.run()
    await sync.stop()
    expect(sync.status).toEqual({ enabled: false })
  }
  expect(gitCommands()).toEqual([])
})

it.each([[undefined, 300_000], [90_000, 90_000], [5_000, 60_000]])('serializes timer rounds and enforces the effective interval for %s', async (intervalMs, effectiveMs) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  sync = makeSync({ enabled: true, intervalMs })
  const rpc = new RpcRouter()
  registerCoreHandlers(rpc, { workspaceRoot: local, startedAt: Date.now(), envName: device, workspaceSyncStatus: () => sync.status })
  sync.start(() => true)
  vi.advanceTimersByTime(effectiveMs - 1)
  expect(sync.active).toBe(false)
  expect(gitCommands()).toEqual([])
  vi.advanceTimersByTime(effectiveMs + 1)
  expect(sync.active).toBe(true)
  await sync.stop()
  expect(gitCommands().filter(args => args.includes('fetch'))).toHaveLength(1)
  expect(await rpc.invoke('daemon.status', {})).toMatchObject({ envName: device,
    workspaceSync: { enabled: true, lastRunAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/), result: 'up_to_date', reason: expect.any(String) } })
})

it('commits and pushes every allowlisted path while non-allowlisted edits and files stay local', async () => {
  const newTicket = TicketBoard.run(local, false, board => board.create({ title: 'Publish work', env: device }))
  rmSync(join(local, 'tickets', 'ledger.txt'))
  const official = {
    'bots/helper/IDENTITY.md': 'helper\n', 'docs/specs/plan.md': 'plan\n', 'memories/topic.md': 'memory\n',
    'MEMORY.md': '- [topic](memories/topic.md)\n', 'instructions/guide.md': 'guide\n', 'projects/demo/AGENTS.md': 'demo\n',
    'AGENTS.md': 'root rules\n', '.gitignore': '.wrangler/\n',
  }
  writeTree(local, { ...official, 'notes.txt': 'private edit\n', 'scratch.txt': 'untracked draft\n', 'tmp/build.log': 'log\n' })
  await sync.run()
  expect(sync.status.result).toBe('synced')
  expect(head(remote)).toBe(head(local))
  expect(git(local, 'log', '-1', '--format=%s')).toBe(subject)
  expect(committed(local)).toEqual([`tickets/${newTicket.key}.json`, 'tickets/ledger.txt', ...Object.keys(official)].sort())
  expect(readFileSync(join(local, 'notes.txt'), 'utf8')).toBe('private edit\n')
  expect(readFileSync(join(local, 'scratch.txt'), 'utf8')).toBe('untracked draft\n')
  expect(git(local, 'diff', '--cached')).toBe('')
  expect(changes(local)).toEqual(['?? scratch.txt', '?? tmp/', 'M notes.txt'])
})

it('skips new and modified allowlisted files above 10 MB with a warning and commits the rest', async () => {
  const limit = WORKSPACE_SYNC_MAX_FILE_BYTES
  writeTree(local, { 'docs/at-limit.bin': Buffer.alloc(limit), 'docs/huge.bin': Buffer.alloc(limit + 1), 'docs/note.md': 'note\n' })
  await sync.run()
  expect(sync.status).toMatchObject({ result: 'synced', reason: expect.stringContaining('larger than 10 MB: docs/huge.bin') })
  expect(committed(remote)).toEqual(['docs/at-limit.bin', 'docs/note.md'])
  expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('large file'), expect.objectContaining({ path: 'docs/huge.bin' }))
  writeFileSync(join(local, 'docs', 'at-limit.bin'), Buffer.alloc(limit + 2))
  writeFileSync(join(local, 'docs', 'note.md'), 'note again\n')
  await sync.run()
  expect(committed(remote)).toEqual(['docs/note.md'])
  expect(changes(local)).toEqual(['?? docs/huge.bin', 'M docs/at-limit.bin'])
})

it('commits new, changed, and deleted bot data with tickets before rebasing and pushing', async () => {
  mkdirSync(join(local, 'bots', 'memory'), { recursive: true })
  writeFileSync(join(local, 'bots', 'memory', 'changed.md'), 'base memory\n')
  writeFileSync(join(local, 'bots', 'memory', 'deleted.md'), 'deleted memory\n')
  git(local, 'add', '--', 'bots/')
  git(local, 'commit', '-qm', 'Initialize bot memory')
  git(local, 'push', 'origin', 'main')
  git(peer, 'pull', '-q', '--ff-only')
  const upstream = commitFile(peer, 'peer.txt', 'peer content\n')
  pushPeer()
  const newTicket = TicketBoard.run(local, false, board => board.create({ title: 'Publish bot memory', env: device }))
  writeFileSync(join(local, 'bots', 'memory', 'changed.md'), 'changed memory\n')
  writeFileSync(join(local, 'bots', 'memory', 'created.md'), 'created memory\n')
  rmSync(join(local, 'bots', 'memory', 'deleted.md'))
  await sync.run()
  expect(sync.status.result).toBe('synced')
  expect(head(remote)).toBe(head(local))
  expect(git(local, 'rev-parse', 'HEAD^')).toBe(upstream)
  expect(git(local, 'log', '-1', '--format=%s')).toBe(subject)
  expect(git(local, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').split('\n').sort()).toEqual([
    `tickets/${newTicket.key}.json`, 'bots/memory/changed.md', 'bots/memory/created.md', 'bots/memory/deleted.md',
  ].sort())
  expect(readFileSync(join(local, 'bots', 'memory', 'changed.md'), 'utf8')).toBe('changed memory\n')
  expect(readFileSync(join(local, 'bots', 'memory', 'created.md'), 'utf8')).toBe('created memory\n')
  expect(existsSync(join(local, 'bots', 'memory', 'deleted.md'))).toBe(false)
  expect(git(remote, 'ls-tree', '--name-only', 'HEAD:bots/memory').split('\n').sort()).toEqual(['changed.md', 'created.md'])
  expect(status(local)).toBe('')
})

it('commits tracked bot deletions when the bots directory is absent', async () => {
  mkdirSync(join(local, 'bots', 'memory'), { recursive: true })
  commitFile(local, 'bots/memory/deleted.md', 'deleted memory\n')
  rmSync(join(local, 'bots'), { recursive: true })
  const newTicket = TicketBoard.run(local, false, board => board.create({ title: 'Publish bot cleanup', env: device }))
  await sync.run()
  expect(sync.status.result).toBe('synced')
  expect(head(remote)).toBe(head(local))
  expect(git(local, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').split('\n').sort()).toEqual([
    `tickets/${newTicket.key}.json`, 'bots/memory/deleted.md',
  ].sort())
  expect(existsSync(join(local, 'bots'))).toBe(false)
  expect(git(remote, 'ls-tree', '--name-only', 'HEAD')).not.toContain('bots')
  expect(status(local)).toBe('')
})

// Regression: workspace sync leaves the ticket board available during remote transport (ST-1).
it('allows board reads and writes during fetch and keeps the new ticket across the rebase', async () => {
  const before = commitFile(local, 'local.txt', 'local content\n')
  const upstream = commitFile(peer, 'peer.txt', 'peer content\n')
  pushPeer()
  const title = 'Created while fetching'
  await duringTransport('fetch', () => {
    const ticket = TicketBoard.run(local, false, board => board.create({ title }))
    expect(TicketBoard.run(local, true, board => board.view(ticket.key)).title).toBe(title)
    expect(lockFiles()).toEqual([])
  })
  expect(sync.status.result).toBe('synced')
  expect(git(local, 'rev-parse', 'HEAD^')).toBe(upstream)
  expect(git(local, 'log', '-1', '--format=%s')).toBe('Update local.txt')
  expect(head(remote)).toBe(head(local))
  expect(head(local)).not.toBe(before)
  expect(stashes(local)).toBe('')
  expect(TicketBoard.run(local, true, board => board.list({}))).toEqual([expect.objectContaining({ title })])
})

// Regression: workspace sync releases the local integration lock before pushing (ST-1).
it('allows board reads and writes during push and leaves the new ticket pending for the next round', async () => {
  recordLockInHook('pre-commit')
  const published = TicketBoard.run(local, false, board => board.create({ title: 'Ready to publish' }))
  const upstream = commitFile(peer, 'peer.txt', 'peer content\n')
  pushPeer()
  const title = 'Created while pushing'
  await duringTransport('push', () => {
    expect(existsSync(join(root, 'pre-commit-locked'))).toBe(true)
    expect(TicketBoard.run(local, true, board => board.view(published.key)).title).toBe(published.title)
    const ticket = TicketBoard.run(local, false, board => board.create({ title }))
    expect(TicketBoard.run(local, true, board => board.view(ticket.key)).title).toBe(title)
    expect(lockFiles()).toEqual([])
  })
  expect(sync.status.result).toBe('synced')
  expect(head(remote)).toBe(head(local))
  expect(git(local, 'rev-parse', 'HEAD^')).toBe(upstream)
  expect(git(remote, 'ls-tree', '--name-only', 'HEAD:tickets')).toBe(`${published.key}.json\nledger.txt`)
  expect(TicketBoard.run(local, true, board => board.list({}))).toEqual(expect.arrayContaining([expect.objectContaining({ title })]))
})

it('preserves a pre-existing index and leaves pending ticket edits uncommitted', async () => {
  const original = head(local)
  writeFileSync(join(local, 'notes.txt'), 'human staged edit\n')
  git(local, 'add', 'notes.txt')
  const staged = git(local, 'diff', '--cached')
  mkdirSync(join(local, 'bots'))
  writeFileSync(join(local, 'bots', 'pending.md'), 'pending bot edit\n')
  writeFileSync(join(local, 'tickets', 'ledger.txt'), 'pending ticket edit\n')
  await sync.run()
  expect(sync.status).toMatchObject({ result: 'up_to_date', reason: expect.stringContaining('index already contained staged changes') })
  expect(head(local)).toBe(original)
  expect(head(remote)).toBe(original)
  expect(git(local, 'diff', '--cached')).toBe(staged)
  expect(readFileSync(join(local, 'tickets', 'ledger.txt'), 'utf8')).toBe('pending ticket edit\n')
  expect(readFileSync(join(local, 'bots', 'pending.md'), 'utf8')).toBe('pending bot edit\n')
})

it('fast-forwards a behind branch and the next board read sees the fetched ticket', async () => {
  const ticket = TicketBoard.run(peer, false, board => board.create({ title: 'Work from peer', env: 'Boreal' }))
  git(peer, 'add', '--', 'tickets/')
  git(peer, 'commit', '-qm', 'Publish peer ticket')
  pushPeer()
  writeFileSync(join(local, 'notes.txt'), 'unrelated edit\n')
  expect(TicketBoard.run(local, true, board => board.findView(ticket.key))).toBeUndefined()
  recordLockInHook('post-merge')
  const refresh = vi.fn(() => TicketBoard.run(local, true, board => board.view(ticket.key)))
  const unsubscribe = getWrenyardEventBus().subscribe({ handle(event) {
    if (event.kind === 'ticket.board_changed' && event.data?.workspace === local) refresh()
  } })
  try {
    await sync.run()
    expect(refresh).toHaveReturnedWith(expect.objectContaining({ key: ticket.key }))
  } finally { unsubscribe() }
  expect(existsSync(join(root, 'post-merge-locked'))).toBe(true)
  expect(sync.status).toMatchObject({ result: 'synced', reason: expect.stringContaining('fast-forwarded') })
  expect(head(local)).toBe(head(peer))
  expect(readFileSync(join(local, 'notes.txt'), 'utf8')).toBe('unrelated edit\n')
  expect(TicketBoard.run(local, true, board => board.view(ticket.key))).toHaveProperty('env', 'Boreal')
})

it('keeps the index, HEAD and files when Git refuses a dirty fast-forward', async () => {
  commitFile(peer, 'notes.txt', 'remote notes\n')
  pushPeer()
  writeFileSync(join(local, 'notes.txt'), 'local notes\n')
  git(local, 'add', 'notes.txt')
  writeFileSync(join(local, 'notes.txt'), 'local unstaged notes\n')
  const original = head(local)
  const staged = git(local, 'diff', '--cached')
  await sync.run()
  expect(sync.status.result).toBe('blocked_dirty')
  expect(head(local)).toBe(original)
  expect(git(local, 'diff', '--cached')).toBe(staged)
  expect(readFileSync(join(local, 'notes.txt'), 'utf8')).toBe('local unstaged notes\n')
})

it('rebases a clean diverged branch and pushes on top of the remote commit', async () => {
  const before = commitFile(local, 'local.txt', 'local content\n')
  const upstream = commitFile(peer, 'peer.txt', 'peer content\n')
  pushPeer()
  recordLockInHook('pre-rebase')
  await sync.run()
  expect(existsSync(join(root, 'pre-rebase-locked'))).toBe(true)
  expect(sync.status.result).toBe('synced')
  expect(head(local)).not.toBe(before)
  expect(head(remote)).toBe(head(local))
  expect(git(local, 'rev-parse', 'HEAD^')).toBe(upstream)
  expect(readFileSync(join(local, 'local.txt'), 'utf8')).toBe('local content\n')
  expect(readFileSync(join(local, 'peer.txt'), 'utf8')).toBe('peer content\n')
  expect(status(local)).toBe('')
})

describe('diverged branches', () => {
  it('aborts a conflicting rebase and restores the original local branch and files', async () => {
    const before = commitFile(local, 'tickets/ledger.txt', 'local ticket\n')
    const upstream = commitFile(peer, 'tickets/ledger.txt', 'peer ticket\n')
    pushPeer()
    git(local, 'config', 'rerere.enabled', 'true')
    await sync.run()
    expect(sync.status.result).toBe('conflict')
    expect(head(local)).toBe(before)
    expect(head(remote)).toBe(upstream)
    expect(git(local, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(status(local)).toBe('')
    expect(readFileSync(join(local, 'tickets', 'ledger.txt'), 'utf8')).toBe('local ticket\n')
    expect(existsSync(join(local, '.git', 'rebase-merge'))).toBe(false)
    expect(gitCommands().some(args => args.includes('push'))).toBe(false)
  })

  it('stashes non-allowlisted and oversized files around the rebase, pushes and restores them', async () => {
    commitFile(local, 'local.txt', 'local content\n')
    const upstream = commitFile(peer, 'peer.txt', 'peer content\n')
    pushPeer()
    git(local, 'config', 'rebase.autoStash', 'true')
    writeTree(local, { 'notes.txt': 'uncommitted bytes\n', 'scratch.txt': 'draft\n', 'docs/huge.bin': Buffer.alloc(WORKSPACE_SYNC_MAX_FILE_BYTES + 1) })
    const dirty = status(local)
    await sync.run()
    expect(sync.status.result).toBe('synced')
    expect(git(local, 'rev-parse', 'HEAD^')).toBe(upstream)
    expect(head(remote)).toBe(head(local))
    expect(status(local)).toBe(dirty)
    expect(stashes(local)).toBe('')
    expect(readFileSync(join(local, 'notes.txt'), 'utf8')).toBe('uncommitted bytes\n')
    expect(readFileSync(join(local, 'scratch.txt'), 'utf8')).toBe('draft\n')
    expect(git(remote, 'ls-tree', '-r', '--name-only', 'HEAD')).not.toMatch(/scratch|huge/)
    expect(gitCommands().filter(args => args.includes('stash') && args.includes('push'))).toHaveLength(1)
  })

  it('ignores gitignored cache files when deciding whether to rebase', async () => {
    commitFile(local, '.gitignore', '.wrangler/\n')
    commitFile(local, 'local.txt', 'local content\n')
    const upstream = commitFile(peer, 'peer.txt', 'peer content\n')
    pushPeer()
    writeTree(local, { '.wrangler/cache/state.json': '{}\n' })
    await sync.run()
    expect(sync.status.result).toBe('synced')
    expect(git(local, 'rev-parse', 'HEAD~2')).toBe(upstream)
    expect(head(remote)).toBe(head(local))
    expect(readFileSync(join(local, '.wrangler', 'cache', 'state.json'), 'utf8')).toBe('{}\n')
    expect(gitCommands().some(args => args.includes('stash'))).toBe(false)
  })

  it.each([
    ['an ignored local file', true],
    ['an untracked local file at the same path', false],
  ])('stops before rebasing when incoming commits would replace %s', async (_case, ignored) => {
    const before = commitFile(local, 'local.txt', 'local content\n')
    const upstream = commitFile(peer, 'peer.txt', 'peer content\n')
    pushPeer()
    if (ignored) writeFileSync(join(local, '.git', 'info', 'exclude'), 'peer.txt\n')
    writeFileSync(join(local, 'peer.txt'), 'uncommitted bytes\n')
    const dirty = status(local)
    await sync.run()
    expect(sync.status.result).toBe('diverged_dirty')
    expect(head(local)).toBe(before)
    expect(head(remote)).toBe(upstream)
    expect(status(local)).toBe(dirty)
    expect(stashes(local)).toBe('')
    expect(readFileSync(join(local, 'peer.txt'), 'utf8')).toBe('uncommitted bytes\n')
  })

  it('aborts a conflicting rebase and restores the stashed local files', async () => {
    const before = commitFile(local, 'tickets/ledger.txt', 'local ticket\n')
    const upstream = commitFile(peer, 'tickets/ledger.txt', 'peer ticket\n')
    pushPeer()
    writeTree(local, { 'scratch.txt': 'draft\n' })
    await sync.run()
    expect(sync.status.result).toBe('conflict')
    expect(head(local)).toBe(before)
    expect(head(remote)).toBe(upstream)
    expect(status(local)).toBe('?? scratch.txt')
    expect(readFileSync(join(local, 'scratch.txt'), 'utf8')).toBe('draft\n')
    expect(stashes(local)).toBe('')
  })

  it('leaves a stash the user already had untouched', async () => {
    writeFileSync(join(local, 'notes.txt'), 'shelved by the user\n')
    git(local, 'stash', 'push', '-m', 'user work')
    const userStash = stashes(local)
    commitFile(local, 'local.txt', 'local content\n')
    commitFile(peer, 'peer.txt', 'peer content\n')
    pushPeer()
    writeTree(local, { 'scratch.txt': 'draft\n' })
    await sync.run()
    expect(sync.status.result).toBe('synced')
    expect(stashes(local)).toBe(userStash)
    expect(readFileSync(join(local, 'scratch.txt'), 'utf8')).toBe('draft\n')
    expect(readFileSync(join(local, 'notes.txt'), 'utf8')).toBe('base\n')
  })

  it('auto-heals concurrent ticket JSON conflicts (parent Epic linkage, comments, history, blocks) and completes rebase and push', async () => {
    // Seed a shared Epic with two child tasks on both devices.
    const epic = TicketBoard.run(local, false, board => board.create({ type: 'epic', title: 'Parent Epic', prefix: 'WY' }))
    const childA = TicketBoard.run(local, false, board => board.create({ type: 'task', title: 'Child A', parent: epic.key }))
    const childB = TicketBoard.run(local, false, board => board.create({ type: 'task', title: 'Child B', parent: epic.key }))
    const blockerA = TicketBoard.run(local, false, board => board.create({ type: 'task', title: 'Blocker A' }))
    const blockerB = TicketBoard.run(local, false, board => board.create({ type: 'task', title: 'Blocker B' }))
    await sync.run()
    expect(sync.status.result).toBe('synced')
    git(peer, 'pull', '-q', '--ff-only')

    // Device A (peer) starts childA (auto-transitioning Epic backlog -> in_progress), adds a comment and a block link, and pushes.
    TicketBoard.run(peer, false, board => {
      board.move(childA.key, 'in_progress', 'device-a')
      board.comment(epic.key, 'Update from Mac', 'alice')
      board.links(epic.key, { blocks: [blockerA.key] }, false, 'alice')
    })
    git(peer, 'add', '--', 'tickets/')
    git(peer, 'commit', '-qm', 'chore(workspace): sync from Mac')
    pushPeer()

    // Before pulling, Device B (local) starts childB (also triggering Epic backlog -> in_progress), adds a comment and a block link.
    TicketBoard.run(local, false, board => {
      board.move(childB.key, 'in_progress', 'device-b')
      board.comment(epic.key, 'Update from PC3', 'bob')
      board.links(epic.key, { blocks: [blockerB.key] }, false, 'bob')
    })
    writeTree(local, { 'scratch.txt': 'keep local draft\n' })

    await sync.run()
    expect(sync.status.result).toBe('synced')
    expect(head(remote)).toBe(head(local))
    expect(existsSync(join(local, '.git', 'rebase-merge'))).toBe(false)
    expect(stashes(local)).toBe('')
    expect(readFileSync(join(local, 'scratch.txt'), 'utf8')).toBe('keep local draft\n')
    expect(log).toHaveBeenCalledWith('info', expect.stringContaining('auto-merged conflicted ticket files'), expect.objectContaining({
      paths: [`tickets/${epic.key}.json`],
    }))

    // Verify the merged Epic is valid and retains both devices' updates.
    const mergedEpic = TicketBoard.run(local, true, board => board.view(epic.key))
    expect(mergedEpic.status).toBe('in_progress')
    expect(mergedEpic.blocks).toEqual([blockerA.key, blockerB.key])
    expect(mergedEpic.comments.map(c => c.body)).toEqual(expect.arrayContaining(['Update from Mac', 'Update from PC3']))
    expect(new Set(mergedEpic.comments.map(c => c.id)).size).toBe(2)
    expect(new Set(mergedEpic.history.map(h => h.id)).size).toBe(mergedEpic.history.length)
    expect(TicketBoard.run(local, true, board => board.view(childA.key)).status).toBe('in_progress')
    expect(TicketBoard.run(local, true, board => board.view(childB.key)).status).toBe('in_progress')
  })

  it('auto-heals conflicting _board.json by keeping the higher sequence number and skips empty rebased commits', async () => {
    const baseBoard = JSON.stringify({ version: 1, sequences: { WY: 10 }, project_prefixes: { wrenyard: 'WY' } }, null, 2) + '\n'
    commitFile(local, 'tickets/_board.json', baseBoard)
    git(local, 'push', 'origin', 'main')
    git(peer, 'pull', '-q', '--ff-only')

    // Peer advances WY to 15 and adds APP: 2; local advances WY to 12 and adds GOL: 3.
    commitFile(peer, 'tickets/_board.json', JSON.stringify({
      version: 1, sequences: { WY: 15, APP: 2 }, project_prefixes: { wrenyard: 'WY', app: 'APP' },
    }, null, 2) + '\n')
    pushPeer()
    commitFile(local, 'tickets/_board.json', JSON.stringify({
      version: 1, sequences: { WY: 12, GOL: 3 }, project_prefixes: { wrenyard: 'WY', gol: 'GOL' },
    }, null, 2) + '\n')

    await sync.run()
    expect(sync.status.result).toBe('synced')
    expect(head(remote)).toBe(head(local))
    expect(JSON.parse(readFileSync(join(local, 'tickets', '_board.json'), 'utf8'))).toEqual({
      version: 1,
      sequences: { APP: 2, GOL: 3, WY: 15 },
      project_prefixes: { wrenyard: 'WY', app: 'APP', gol: 'GOL' },
    })

    // Second round: remote subsumes local's _board.json completely (merged equals remote HEAD -> rebase --skip).
    git(peer, 'pull', '-q', '--ff-only')
    const upstream = commitFile(peer, 'tickets/_board.json', JSON.stringify({
      version: 1, sequences: { APP: 2, GOL: 3, WY: 20 }, project_prefixes: { wrenyard: 'WY', app: 'APP', gol: 'GOL' },
    }, null, 2) + '\n')
    pushPeer()
    commitFile(local, 'tickets/_board.json', JSON.stringify({
      version: 1, sequences: { APP: 2, GOL: 3, WY: 18 }, project_prefixes: { wrenyard: 'WY', app: 'APP', gol: 'GOL' },
    }, null, 2) + '\n')

    await sync.run()
    expect(sync.status.result).toBe('synced')
    expect(head(local)).toBe(upstream)
    expect(head(remote)).toBe(upstream)
    expect(JSON.parse(readFileSync(join(local, 'tickets', '_board.json'), 'utf8')).sequences.WY).toBe(20)
  })

  it('auto-heals multiple consecutive local commits that each conflict on the same ticket JSON', async () => {
    const ticket = TicketBoard.run(local, false, board => board.create({ type: 'task', title: 'Multi-commit ticket', prefix: 'WY' }))
    await sync.run()
    expect(sync.status.result).toBe('synced')
    git(peer, 'pull', '-q', '--ff-only')

    TicketBoard.run(peer, false, board => {
      board.comment(ticket.key, 'Peer comment', 'alice')
    })
    git(peer, 'add', '--', 'tickets/')
    git(peer, 'commit', '-qm', 'Peer update')
    pushPeer()

    TicketBoard.run(local, false, board => { board.comment(ticket.key, 'Local commit 1', 'bob') })
    git(local, 'add', '--', 'tickets/')
    git(local, 'commit', '-qm', 'Local update 1')
    TicketBoard.run(local, false, board => { board.comment(ticket.key, 'Local commit 2', 'bob') })
    git(local, 'add', '--', 'tickets/')
    git(local, 'commit', '-qm', 'Local update 2')

    await sync.run()
    expect(sync.status.result).toBe('synced')
    expect(head(remote)).toBe(head(local))
    const merged = TicketBoard.run(local, true, board => board.view(ticket.key))
    expect(merged.comments.map(c => c.body)).toEqual(expect.arrayContaining(['Peer comment', 'Local commit 1', 'Local commit 2']))
  })

  it('aborts and restores the branch when a rebase conflicts on both a ticket JSON and a non-ticket file', async () => {
    const ticket = TicketBoard.run(local, false, board => board.create({ type: 'task', title: 'Mixed conflict', prefix: 'WY' }))
    writeTree(local, { 'docs/plan.md': 'base plan\n' })
    await sync.run()
    expect(sync.status.result).toBe('synced')
    git(peer, 'pull', '-q', '--ff-only')

    TicketBoard.run(peer, false, board => { board.comment(ticket.key, 'Peer comment', 'alice') })
    writeTree(peer, { 'docs/plan.md': 'peer plan\n' })
    git(peer, 'add', '--', 'tickets/', 'docs/plan.md')
    git(peer, 'commit', '-qm', 'Peer mixed edit')
    const upstream = head(peer)
    pushPeer()

    TicketBoard.run(local, false, board => { board.comment(ticket.key, 'Local comment', 'bob') })
    writeTree(local, { 'docs/plan.md': 'local plan\n' })
    git(local, 'add', '--', 'tickets/', 'docs/plan.md')
    git(local, 'commit', '-qm', 'Local mixed edit')
    const before = head(local)

    await sync.run()
    expect(sync.status.result).toBe('conflict')
    expect(head(local)).toBe(before)
    expect(head(remote)).toBe(upstream)
    expect(readFileSync(join(local, 'docs', 'plan.md'), 'utf8')).toBe('local plan\n')
    expect(existsSync(join(local, '.git', 'rebase-merge'))).toBe(false)
    expect(status(local)).toBe('')
  })

  it('aborts with conflict when a ticket file has a delete/modify conflict or invalid JSON', async () => {
    const ticket = TicketBoard.run(local, false, board => board.create({ type: 'task', title: 'Delete conflict', prefix: 'WY' }))
    await sync.run()
    expect(sync.status.result).toBe('synced')
    git(peer, 'pull', '-q', '--ff-only')

    // Peer deletes the ticket while local modifies it.
    rmSync(join(peer, 'tickets', `${ticket.key}.json`))
    git(peer, 'add', '-A', '--', 'tickets/')
    git(peer, 'commit', '-qm', 'Delete ticket on peer')
    const upstream = head(peer)
    pushPeer()

    TicketBoard.run(local, false, board => { board.comment(ticket.key, 'Local comment', 'bob') })
    git(local, 'add', '--', 'tickets/')
    git(local, 'commit', '-qm', 'Modify deleted ticket locally')
    const before = head(local)

    await sync.run()
    expect(sync.status.result).toBe('conflict')
    expect(head(local)).toBe(before)
    expect(head(remote)).toBe(upstream)
    expect(existsSync(join(local, '.git', 'rebase-merge'))).toBe(false)
  })
})

it('keeps the sync stash and reports failure when restoring local files conflicts', async () => {
  commitFile(peer, 'docs.md', 'peer docs\n')
  pushPeer()
  writeTree(local, { 'scratch.txt': 'mine\n' })
  // A concurrent writer recreates the stashed file before it can be restored.
  writeFileSync(join(local, '.git', 'hooks', 'post-merge'), '#!/bin/sh\necho theirs > scratch.txt\n', { mode: 0o700 })
  await sync.run()
  expect(sync.status).toMatchObject({ result: 'failed', reason: expect.stringContaining('kept in the Git stash') })
  expect(head(local)).toBe(head(peer))
  expect(stashes(local)).toMatch(/ On main: wrenyard-workspace-sync$/)
  expect(git(local, 'show', 'stash@{0}^3:scratch.txt')).toBe('mine')
  expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('restore'), expect.anything())
})

describe('workspace.sync', () => {
  const rpcFor = (workspaceSync?: () => ReturnType<WorkspaceSync['triggerNow']>) => {
    const rpc = new RpcRouter()
    registerCoreHandlers(rpc, { workspaceRoot: local, startedAt: Date.now(), envName: device, workspaceSync })
    return rpc
  }

  it('runs a round immediately and returns its status', async () => {
    writeTree(local, { 'docs/now.md': 'publish now\n' })
    const result = await rpcFor(() => sync.triggerNow()).invoke('workspace.sync', {})
    expect(result).toEqual({ enabled: true, result: 'synced', reason: expect.any(String), lastRunAt: expect.stringMatching(/^\d{4}-/) })
    expect(git(remote, 'show', 'HEAD:docs/now.md')).toBe('publish now')
  })

  it('follows a round already in progress with one more round that includes later edits', async () => {
    let triggered: Promise<unknown> | undefined
    await duringTransport('fetch', () => {
      writeTree(local, { 'docs/late.md': 'written mid-round\n' })
      // Concurrent callers share the single follow-up round.
      triggered = Promise.all([sync.triggerNow(), sync.triggerNow()])
    })
    expect(await triggered).toEqual([expect.objectContaining({ enabled: true, result: 'synced' }), expect.objectContaining({ result: 'synced' })])
    expect(git(remote, 'show', 'HEAD:docs/late.md')).toBe('written mid-round')
    expect(gitCommands().filter(args => args.includes('fetch'))).toHaveLength(2)
  })

  it.each([
    ['sync is disabled', () => makeSync({ enabled: false }).triggerNow()],
    ['no sync service is bound', undefined],
  ])('reports skipped without running Git when %s', async (_case, workspaceSync) => {
    expect(await rpcFor(workspaceSync).invoke('workspace.sync', {})).toMatchObject({ enabled: false, result: 'skipped' })
    expect(gitCommands()).toEqual([])
  })
})

it('reports an unreachable remote and keeps local ticket work usable', async () => {
  git(local, 'remote', 'set-url', 'origin', join(root, 'missing-origin.git'))
  writeFileSync(join(local, 'tickets', 'ledger.txt'), 'offline ticket edit\n')
  await sync.run()
  expect(sync.status).toMatchObject({ result: 'offline', reason: expect.stringContaining('fetch') })
  expect(git(local, 'show', 'HEAD:tickets/ledger.txt')).toBe('offline ticket edit')
  expect(head(remote)).not.toBe(head(local))
  const ticket = TicketBoard.run(local, false, board => board.create({ title: 'Continue working offline', env: device }))
  expect(TicketBoard.run(local, true, board => board.view(ticket.key))).toHaveProperty('env', device)
})

it('reports push rejection and retries with the local commit intact', async () => {
  const original = head(remote)
  const ahead = commitFile(local, 'tickets/ledger.txt', 'ready to push\n')
  git(remote, 'config', 'receive.hideRefs', 'refs/heads/main')
  await sync.run()
  expect(sync.status.result).toBe('push_rejected')
  expect(head(local)).toBe(ahead)
  expect(head(remote)).toBe(original)
  expect(status(local)).toBe('')
  git(remote, 'config', '--unset', 'receive.hideRefs')
  git(local, 'config', 'remote.origin.mirror', 'true')
  await sync.run()
  expect(sync.status.result).toBe('synced')
  expect(head(remote)).toBe(ahead)
})

it('skips a non-repository workspace, a missing origin and a detached HEAD', async () => {
  sync = makeSync({ enabled: true }, root)
  await sync.run()
  expect(sync.status).toMatchObject({ result: 'skipped', reason: expect.stringContaining('Git working tree') })
  sync = makeSync({ enabled: true })
  const original = head(local)
  git(local, 'remote', 'rename', 'origin', 'other')
  await sync.run()
  expect(sync.status).toMatchObject({ result: 'skipped', reason: expect.stringContaining('no origin') })
  git(local, 'remote', 'rename', 'other', 'origin')
  git(local, 'switch', '--detach', '-q', 'HEAD')
  await sync.run()
  expect(sync.status).toMatchObject({ result: 'skipped', reason: expect.stringContaining('detached') })
  expect(head(local)).toBe(original)
})

it.each(['merge', 'rebase', 'cherry-pick'])('leaves an in-progress %s and its index alone', async command => {
  git(local, 'switch', '-qc', 'incoming')
  const incoming = commitFile(local, 'notes.txt', 'incoming notes\n')
  git(local, 'switch', '-q', 'main')
  commitFile(local, 'notes.txt', 'local notes\n')
  const result = spawnSync('git', [command, incoming], { cwd: local, env: { ...process.env, GIT_TRACE2_EVENT: '' } })
  expect(result.status).toBe(1)
  const before = head(local)
  const index = git(local, 'ls-files', '--stage')
  const bytes = readFileSync(join(local, 'notes.txt'), 'utf8')
  await sync.run()
  expect(sync.status).toMatchObject({ result: 'skipped', reason: expect.stringContaining('operation is in progress') })
  expect(head(local)).toBe(before)
  expect(git(local, 'ls-files', '--stage')).toBe(index)
  expect(readFileSync(join(local, 'notes.txt'), 'utf8')).toBe(bytes)
})
