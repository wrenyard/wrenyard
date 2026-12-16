// Source: 2026-12-12 ticket detail architecture and diff viewer spec, sections 5.1–5.3 (ST-1). Table-driven cases
// for the pure functions that parse Git output, choose the change source, plan patch reads and validate a request.
import { describe, expect, it } from 'vitest'
import type { TicketDiffParams } from '@wrenyard/protocol/workspace'
import { CHANGE_LIMITS, assembleDiff, batchPaths, binaryContent, emptyChanges, fileTable, parseLog, parseNameStatus, parseNumStat, parseStatus,
  patchOmission, planPatchBatches, resolveDiffScope, scopeFileIndexes, selectSource, sourceFacts, splitPatch, summarizeChanges, uncommittedTable,
  untrackedEntry, type ChangeRead, type ChangeSourceFacts, type ScannedFile } from '../lib/core/vcs/change-set.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'

/** Git terminates every `-z` record with NUL. */
const z = (...records: string[]) => `${records.join('\0')}\0`
const sha = (char: string) => char.repeat(40)
const numstat = z('0\t1\ta.txt', '-\t-\tb.bin', '1\t0\tmulti.txt', '1\t0\tnew\nline.txt', '0\t0\t', 'sp ace.txt', 'ren amed.txt', '1\t0\ttab\there.txt')
const raw = z(':100644 000000 ce01362 0000000 D', 'a.txt', ':000000 100644 0000000 88768ef A', 'b.bin', ':100644 100755 f0f2307 0ddd0f3 M', 'multi.txt',
  ':000000 100644 0000000 bec81d2 A', 'new\nline.txt', ':100644 100644 587be6b 587be6b R100', 'sp ace.txt', 'ren amed.txt',
  ':000000 100644 0000000 b680253 A', 'tab\there.txt')
const status = z('1 .M N... 100644 100644 100644 0ddd0f3 0ddd0f3 000000 tracked.txt', '2 R. N... 100644 100644 100644 587be6b 587be6b 000000 new name.txt',
  'old name.txt', 'u UU N... 100644 100644 100644 100644 100644 100644 merged.txt', '? notes.txt', '! ignored.txt')
const patch = [
  'diff --git a/b.bin b/b.bin',
  'new file mode 100644',
  'index 0000000..88768ef',
  'Binary files /dev/null and b/b.bin differ',
  'diff --git "a/new\\nline.txt" "b/new\\nline.txt"',
  '--- /dev/null',
  '+++ b/new\\nline.txt',
  '@@ -0,0 +1 @@',
  '+diff --git a/inside b/inside',
  'diff --git a/sp ace.txt b/ren amed.txt',
  'similarity index 100%',
  'rename from sp ace.txt',
  'rename to ren amed.txt',
  'diff --git a/multi.txt b/multi.txt',
  'old mode 100644',
  'new mode 100755',
  '',
].join('\n')

describe('parsing -z output', () => {
  it.each([
    ['a modified file', '0\t1\ta.txt\0', [{ path: 'a.txt', additions: 0, deletions: 1 }]],
    ['a binary file', '-\t-\tb.bin\0', [{ path: 'b.bin', binary: true }]],
    ['a rename', '0\t0\t\0sp ace.txt\0ren amed.txt\0', [{ path: 'ren amed.txt', oldPath: 'sp ace.txt', additions: 0, deletions: 0 }]],
    ['a path with a newline', '1\t0\tnew\nline.txt\0', [{ path: 'new\nline.txt', additions: 1, deletions: 0 }]],
    ['a path with a tab', '1\t0\ttab\there.txt\0', [{ path: 'tab\there.txt', additions: 1, deletions: 0 }]],
    ['the leading newline of a log record', '\n3\t0\tsp ace.txt\0', [{ path: 'sp ace.txt', additions: 3, deletions: 0 }]],
  ])('parses the --numstat -z record of %s', (_case, output, expected) => {
    expect(parseNumStat(output)).toEqual(expected)
  })

  it('parses every record of a --numstat -z stream', () => {
    expect(parseNumStat(numstat).map(entry => entry.path)).toEqual(['a.txt', 'b.bin', 'multi.txt', 'new\nline.txt', 'ren amed.txt', 'tab\there.txt'])
    expect(parseNumStat('')).toEqual([])
  })

  it.each([
    ['added', `${z('A', 'new.txt')}`, [{ path: 'new.txt', status: 'added' }]],
    ['deleted', `${z('D', 'gone.txt')}`, [{ path: 'gone.txt', status: 'deleted' }]],
    ['renamed with its score', `${z('R90', 'old.txt', 'new.txt')}`, [{ path: 'new.txt', oldPath: 'old.txt', status: 'renamed' }]],
    ['copied', `${z('C75', 'src.txt', 'copy.txt')}`, [{ path: 'copy.txt', oldPath: 'src.txt', status: 'copied' }]],
    ['a type change', `${z('T', 'link.txt')}`, [{ path: 'link.txt', status: 'type_changed' }]],
    ['an unmerged path', `${z('U', 'both.txt')}`, [{ path: 'both.txt', status: 'modified' }]],
    ['a path with a newline', `${z('M', 'new\nline.txt')}`, [{ path: 'new\nline.txt', status: 'modified' }]],
  ])('parses the --name-status -z record of %s', (_case, output, expected) => {
    expect(parseNameStatus(output)).toEqual(expected)
  })

  it.each([
    ['a creation', ':000000 100644 0000000 88768ef A\0new.txt\0', { path: 'new.txt', status: 'added' }],
    ['a mode change', ':100644 100755 f0f2307 0ddd0f3 M\0multi.txt\0', { path: 'multi.txt', status: 'modified', modes: ['100644', '100755'] }],
    ['a submodule change', ':160000 160000 59b0be4 ea2ba84 M\0mod\0', { path: 'mod', status: 'modified', ids: ['59b0be4', 'ea2ba84'] }],
    ['a rename', ':100644 100644 587be6b 587be6b R100\0sp ace.txt\0ren amed.txt\0', { path: 'ren amed.txt', oldPath: 'sp ace.txt', status: 'renamed' }],
  ])('parses the --raw -z record of %s and keeps what is not a plain edit', (_case, record, expected) => {
    expect(parseNameStatus(z(record))).toEqual([expected])
  })

  it('joins line counts, statuses, modes and submodule ids into the file table in status order', () => {
    const files = fileTable(parseNumStat(`${numstat}1\t1\tmod\0`), parseNameStatus(`${raw}:160000 160000 59b0be4 ea2ba84 M\0mod\0`))
    expect(files).toEqual([
      { path: 'a.txt', status: 'deleted', additions: 0, deletions: 1 },
      { path: 'b.bin', status: 'added', binary: true },
      { path: 'multi.txt', status: 'modified', additions: 1, deletions: 0 },
      { path: 'new\nline.txt', status: 'added', additions: 1, deletions: 0 },
      { path: 'ren amed.txt', oldPath: 'sp ace.txt', status: 'renamed', additions: 0, deletions: 0 },
      { path: 'tab\there.txt', status: 'added', additions: 1, deletions: 0 },
      { path: 'mod', status: 'modified', additions: 1, deletions: 1, submodule: true },
    ])
  })

  it('keeps each commit’s files, statuses and line counts separate, including renames, binaries and empty commits', () => {
    const output = z(`${sha('c')}\x1f2026-12-12T16:53:10+08:00\x1fc2: rename + edit + delete + add\x1e`,
      '\n:100644 000000 ce01362 0000000 D', 'a.txt', ':000000 100644 0000000 88768ef A', 'b.bin',
      ':100644 100644 f0f2307 0ddd0f3 M', 'multi.txt', ':100644 100644 587be6b 587be6b R100', 'sp ace.txt', 'ren amed.txt',
      '0\t1\ta.txt', '-\t-\tb.bin', '1\t0\tmulti.txt', '0\t0\t', 'sp ace.txt', 'ren amed.txt',
      `${sha('d')}\x1f2026-12-12T16:50:00+08:00\x1fc1: base\x1e`, '\n:000000 100644 0000000 ce01362 A', 'a.txt',
      ':000000 100644 0000000 f0f2307 A', 'multi.txt', '1\t0\ta.txt', '3\t0\tmulti.txt',
      `${sha('e')}\x1f2026-12-12T16:40:00+08:00\x1fc0: empty\x1e`)
    expect(parseLog(output)).toEqual([
      { sha: sha('c'), subject: 'c2: rename + edit + delete + add', authoredAt: '2026-12-12T16:53:10+08:00', files: 4, additions: 1, deletions: 1,
        changedFiles: [{ path: 'a.txt', status: 'deleted', additions: 0, deletions: 1 }, { path: 'b.bin', status: 'added', binary: true },
          { path: 'multi.txt', status: 'modified', additions: 1, deletions: 0 }, { path: 'ren amed.txt', oldPath: 'sp ace.txt', status: 'renamed', additions: 0, deletions: 0 }] },
      { sha: sha('d'), subject: 'c1: base', authoredAt: '2026-12-12T16:50:00+08:00', files: 2, additions: 4, deletions: 0,
        changedFiles: [{ path: 'a.txt', status: 'added', additions: 1, deletions: 0 }, { path: 'multi.txt', status: 'added', additions: 3, deletions: 0 }] },
      { sha: sha('e'), subject: 'c0: empty', authoredAt: '2026-12-12T16:40:00+08:00', files: 0, additions: 0, deletions: 0, changedFiles: [] },
    ])
    expect(parseLog('')).toEqual([])
  })

  it('parses git status --porcelain=v2 -z -uall: tracked changes, renames and untracked files', () => {
    expect(parseStatus(status)).toEqual({ state: 'dirty', uncommitted: 3, untracked: ['notes.txt'] })
    expect(parseStatus(z('? a.txt', '? dir/b.txt'))).toEqual({ state: 'dirty', uncommitted: 0, untracked: ['a.txt', 'dir/b.txt'] })
  })

  it('splits a multi-file patch at its diff --git headers and keeps every header line of a section', () => {
    const sections = splitPatch(patch)
    expect(sections.map(section => section.split('\n')[0])).toEqual([
      'diff --git a/b.bin b/b.bin', 'diff --git "a/new\\nline.txt" "b/new\\nline.txt"', 'diff --git a/sp ace.txt b/ren amed.txt', 'diff --git a/multi.txt b/multi.txt',
    ])
    expect(sections[1]).toContain('+diff --git a/inside b/inside\n')
    expect(splitPatch('')).toEqual([])
    expect(splitPatch('warning: something\ndiff --git a/a b/a\n+x\n')).toEqual(['diff --git a/a b/a\n+x\n'])
  })
})

describe('untracked file content', () => {
  it.each([
    ['empty', '', { additions: 0, patch: '@@ -0,0 +1,0 @@\n' }],
    ['two lines', 'a\nb\n', { additions: 2, patch: '@@ -0,0 +1,2 @@\n+a\n+b\n' }],
    ['a last line without a newline', 'a\nb', { additions: 2, patch: '@@ -0,0 +1,2 @@\n+a\n+b\n\\ No newline at end of file\n' }],
  ])('makes the patch of an untracked file that is %s', (_case, text, expected) => {
    expect(untrackedEntry(text)).toEqual(expected)
  })

  it('treats a NUL byte in the first 8 KiB as binary content', () => {
    expect(binaryContent(Buffer.from('text\n'))).toBe(false)
    expect(binaryContent(Buffer.alloc(8192, 65).subarray(0, 8192))).toBe(false)
    const late = Buffer.alloc(8193, 65)
    late[8192] = 0
    expect(binaryContent(late)).toBe(false)
    expect(binaryContent(Buffer.from([0, 1, 2]))).toBe(true)
  })
})

describe('selecting the change source', () => {
  const base: ChangeSourceFacts = { git: true, worktreeId: null, branch: null, delivery: null }
  const delivery = { commit: sha('c'), base: sha('b'), target: 'main' }

  it.each([
    ['a subtask that follows its parent', { ...base, storyKey: 'S-1' }, { source: 'follows_parent' }],
    ['a project without Git', { ...base, git: false }, { source: 'none' }],
    ['a ticket not yet located', { ...base }, { probe: 'checkout' }],
    ['a ticket of another device', { ...base, checkout: null }, { source: 'unavailable', notice: 'not_owner' }],
    ['a bound worktree not yet located', { ...base, checkout: '/repo', worktreeId: 'a1b2c3d4' }, { probe: 'worktree' }],
    ['a bound worktree that exists', { ...base, checkout: '/repo', worktreeId: 'a1b2c3d4', worktree: '/tree' }, { source: 'worktree' }],
    ['a delivered ticket not yet verified', { ...base, checkout: '/repo', delivery }, { probe: 'objects', refs: [sha('b'), sha('c')] }],
    ['a delivered ticket with a base', { ...base, checkout: '/repo', delivery, objectsMissing: false }, { source: 'delivered' }],
    ['an old delivery not yet verified', { ...base, checkout: '/repo', delivery: { ...delivery, base: null } }, { probe: 'objects', refs: [sha('c')] }],
    ['an old delivery without a base', { ...base, checkout: '/repo', delivery: { ...delivery, base: null }, objectsMissing: false },
      { source: 'delivered', notice: 'legacy_delivery' }],
    ['a delivery whose commit is gone', { ...base, checkout: '/repo', delivery, objectsMissing: true }, { source: 'unavailable', notice: 'objects_missing' }],
    ['a recorded branch not yet resolved', { ...base, checkout: '/repo', branch: 'wrenyard/a1b2c3d4' }, { probe: 'branch' }],
    ['a retained branch', { ...base, checkout: '/repo', branch: 'wrenyard/a1b2c3d4', branchHead: sha('e') }, { source: 'branch' }],
    ['a deleted branch', { ...base, checkout: '/repo', branch: 'wrenyard/a1b2c3d4', branchHead: null }, { source: 'unavailable', notice: 'branch_missing' }],
    ['a ticket without a branch', { ...base, checkout: '/repo' }, { source: 'unavailable', notice: 'branch_missing' }],
    ['a bound worktree whose path is gone', { ...base, checkout: '/repo', worktreeId: 'a1b2c3d4', worktree: null, branch: 'wrenyard/a1b2c3d4', branchHead: sha('e') },
      { source: 'branch' }],
  ])('selects the source of %s', (_case, facts, expected) => {
    expect(selectSource(facts)).toEqual(expected)
  })

  it('reads the facts of a ticket record', () => {
    const ticket = { story_key: 'S-1', project: 'sample', meta: { worktree_id: 'a1b2c3d4', branch: 'wrenyard/a1b2c3d4', commit: sha('c'), merged_branch: 'main', delivery_base: sha('b') } } as TicketView
    expect(sourceFacts(ticket, true)).toEqual({ storyKey: 'S-1', git: true, worktreeId: 'a1b2c3d4', branch: 'wrenyard/a1b2c3d4',
      delivery: { commit: sha('c'), base: sha('b'), target: 'main' } })
    const merged = { ...ticket, story_key: undefined, meta: { ...ticket.meta!, worktree_id: null, delivery_base: undefined } } as TicketView
    expect(sourceFacts(merged, false)).toEqual({ storyKey: undefined, git: false, worktreeId: null, branch: 'wrenyard/a1b2c3d4',
      delivery: { commit: sha('c'), base: null, target: 'main' } })
    expect(sourceFacts({ ...ticket, meta: { ...ticket.meta!, merged_branch: null } } as TicketView, true).delivery).toBeNull()
  })
})

describe('validating a diff request', () => {
  const read: Pick<ChangeRead, 'source' | 'commits' | 'worktree'> = { source: 'worktree', commits: [{ sha: sha('a'), subject: 'a', authoredAt: '', files: 1, additions: 1, deletions: 0 },
    { sha: sha('b'), subject: 'b', authoredAt: '', files: 1, additions: 1, deletions: 0 }],
    worktree: { state: 'dirty', uncommitted: 1, untracked: 0 } }

  it.each([
    ['the whole change by default', {}, { scope: 'all' }],
    ['a listed commit', { scope: 'commit', commit: sha('b') }, { scope: 'commit', commit: sha('b') }],
    ['the uncommitted changes of a dirty worktree', { scope: 'uncommitted' }, { scope: 'uncommitted' }],
  ])('accepts %s', (_case, params, expected) => {
    expect(resolveDiffScope(params as TicketDiffParams, read)).toEqual(expected)
  })

  it.each([
    ['a commit of another change', { scope: 'commit', commit: sha('f') }],
    ['a commit without its scope', { commit: sha('a') }],
    ['the commit scope without a commit', { scope: 'commit' }],
    ['a commit together with the uncommitted scope', { scope: 'uncommitted', commit: sha('a') }],
  ])('rejects %s', (_case, params) => {
    expect(() => resolveDiffScope(params as TicketDiffParams, read)).toThrow(expect.objectContaining({ code: 'invalid_argument' }))
  })

  it.each([
    ['a clean worktree', { source: 'worktree' as const, commits: [], worktree: { state: 'clean' as const, uncommitted: 0, untracked: 0 } }],
    ['a delivered ticket', { source: 'delivered' as const, commits: [], worktree: undefined }],
  ])('rejects the uncommitted scope for %s', (_case, scopeRead) => {
    expect(() => resolveDiffScope({ key: 'T-1', scope: 'uncommitted' }, scopeRead)).toThrow(expect.objectContaining({ code: 'invalid_argument' }))
    const draft = { ...read, worktree: { state: 'dirty' as const, uncommitted: 0, untracked: 2 } }
    expect(resolveDiffScope({ key: 'T-1', scope: 'uncommitted' }, draft)).toEqual({ scope: 'uncommitted' })
  })

  it('limits the request to files of the scope', () => {
    const table = { files: [{ path: 'a.txt', status: 'modified' as const }, { path: 'd/b.txt', status: 'untracked' as const }], untrackedPatches: new Map<number, string>() }
    expect(scopeFileIndexes(table, undefined)).toEqual([0, 1])
    expect(scopeFileIndexes(table, [])).toEqual([])
    expect(scopeFileIndexes(table, ['d/b.txt', 'a.txt'])).toEqual([0, 1])
    for (const paths of [['.git/config'], ['../a.txt'], ['a.txt', 'missing.txt'], Array(51).fill('a.txt')]) {
      expect(() => scopeFileIndexes(table, paths)).toThrow(expect.objectContaining({ code: 'invalid_argument' }))
    }
  })
})

describe('planning and limiting patches', () => {
  const tracked = (path: string, lines: number, extra: Partial<ScannedFile> = {}): ScannedFile => ({ path, status: 'modified', additions: lines, deletions: 0, ...extra })
  const table = (files: ScannedFile[]) => ({ files, untrackedPatches: new Map<number, string>() })

  it('leaves out a file of 30,000 lines, a binary file and a submodule, and reads the rest', () => {
    const files: ScannedFile[] = [tracked('huge.txt', 30_000), { path: 'b.bin', status: 'modified', binary: true }, tracked('small.txt', 10),
      { path: 'mod', status: 'modified', submodule: true, additions: 1, deletions: 1 }]
    expect(files.map(patchOmission)).toEqual(['too_large', 'binary', undefined, 'submodule'])
    expect(planPatchBatches(table(files), [0, 1, 2, 3])).toEqual([[2]])
    const diff = assembleDiff(table(files), [0, 1, 2, 3], new Map([[2, patch]]))
    expect(diff.files.map(file => [file.path, file.omitted, file.patch !== undefined])).toEqual([
      ['huge.txt', 'too_large', false], ['b.bin', 'binary', false], ['small.txt', undefined, true], ['mod', 'submodule', false],
    ])
    expect(diff.omittedFiles).toBe(3)
  })

  it('omits a patch over 512 KiB and spends the 4 MiB budget in file order, the rest waiting for another request', () => {
    const names = ['big', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']
    const files = names.map(name => tracked(`${name}.txt`, 10))
    const oversized = `@@ -1,1000 +1,1001 @@\n${'+'.repeat(512 * 1024)}`
    const half = `@@ -1 +1 @@\n${'+'.repeat(512 * 1024 - 32)}`
    const patches = new Map(files.map((_, index) => [index, index === 0 ? oversized : index === 10 ? '+x' : half]))
    const diff = assembleDiff(table(files), files.map((_, index) => index), patches)
    expect(diff.files.map(file => file.omitted)).toEqual(['too_large', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'budget', 'budget'])
    expect(diff.omittedFiles).toBe(3)
  })

  it('reads the content of the first 200 untracked files within 512 KiB and lists the rest without a patch', () => {
    const untracked = Array.from({ length: 203 }, (_, index): ScannedFile => ({ path: `u${index}.txt`, status: 'untracked', bytes: 10, additions: 1 }))
    untracked[201] = { path: 'large.bin', status: 'untracked', bytes: CHANGE_LIMITS.untrackedBytes + 1 }
    const patches = new Map(untracked.slice(0, 200).map((file, index) => [index, `@@ -0,0 +1,1 @@\n+${file.path}\n`] as [number, string]))
    const diff = assembleDiff({ files: untracked, untrackedPatches: patches }, untracked.map((_, index) => index), new Map())
    expect(diff.files.slice(0, 200).every(file => file.patch !== undefined && file.omitted === undefined)).toBe(true)
    expect(diff.files.slice(200).map(file => file.omitted)).toEqual(['budget', 'too_large', 'budget'])
    expect(diff.omittedFiles).toBe(3)
  })

  it('groups the patches into small batches and names both paths of a rename', () => {
    const files = [tracked('a.txt', 3_000), { ...tracked('b.txt', 2_000), oldPath: 'old.txt', status: 'renamed' as const }, tracked('c.txt', 1),
      ...Array.from({ length: 12 }, (_, index): ScannedFile => ({ path: `f${index}.txt`, status: 'added', additions: 1, deletions: 0 }))]
    const plan = planPatchBatches(table(files), files.map((_, index) => index))
    expect(plan.map(batch => batch.map(index => files[index]!.path))).toEqual([
      ['a.txt', 'b.txt'], ['c.txt', 'f0.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt', 'f6.txt'], ['f7.txt', 'f8.txt', 'f9.txt', 'f10.txt', 'f11.txt'],
    ])
    expect(batchPaths(table(files), plan[0]!)).toEqual(['a.txt', 'old.txt', 'b.txt'])
  })
})

describe('summarizing a read', () => {
  const read: ChangeRead = {
    source: 'delivered', base: sha('b'), head: sha('c'), target: 'main', commits: [{ sha: sha('c'), subject: 'c', authoredAt: '', files: 1, additions: 2, deletions: 1 },
      { sha: sha('d'), subject: 'd', authoredAt: '', files: 1, additions: 1, deletions: 0 }],
    files: [{ path: 'a.txt', status: 'modified', additions: 2, deletions: 1 }, { path: 'b.bin', status: 'added', binary: true }, { path: 'u.txt', status: 'untracked', bytes: 2, additions: 1 }],
    untrackedPatches: new Map([[2, '+u\n']]), fingerprint: 'f0', commitsTruncated: 3,
  }

  it('lists a delivered ticket by its delivery base: every commit since it, the files and their line counts', () => {
    expect(summarizeChanges(read)).toEqual({
      source: 'delivered', base: sha('b'), head: sha('c'), target: 'main', totals: { files: 3, additions: 3, deletions: 1 },
      files: [{ path: 'a.txt', status: 'modified', additions: 2, deletions: 1 }, { path: 'b.bin', status: 'added', binary: true }, { path: 'u.txt', status: 'untracked', additions: 1 }],
      commits: read.commits, commitsTruncated: 3, fingerprint: 'f0',
    })
  })

  it('truncates the file and commit lists to their limits and counts what is left out', () => {
    const files = Array.from({ length: CHANGE_LIMITS.files + 2 }, (_, index): ScannedFile => ({ path: `f${index}`, status: 'added', additions: 1, deletions: 0 }))
    const summary = summarizeChanges({ ...read, files, commits: Array.from({ length: CHANGE_LIMITS.commits + 1 }, () => read.commits[0]!) })
    expect(summary.files).toHaveLength(CHANGE_LIMITS.files)
    expect(summary.filesTruncated).toBe(2)
    expect(summary.totals).toEqual({ files: CHANGE_LIMITS.files + 2, additions: CHANGE_LIMITS.files + 2, deletions: 0 })
    expect(summary.commits).toHaveLength(CHANGE_LIMITS.commits)
    expect(summary.commitsTruncated).toBe(3)
  })

  it('builds the uncommitted table from the tracked changes against HEAD and the untracked files of the read', () => {
    const table = uncommittedTable([{ path: 'a.txt', status: 'modified', additions: 1, deletions: 0 }], read)
    expect(table.files.map(file => file.path)).toEqual(['a.txt', 'u.txt'])
    expect([...table.untrackedPatches]).toEqual([[1, '+u\n']])
  })

  it('describes a ticket whose changes are not read here', () => {
    expect(emptyChanges('follows_parent')).toEqual({ source: 'follows_parent', totals: { files: 0, additions: 0, deletions: 0 }, files: [], commits: [], fingerprint: expect.any(String) })
    expect(emptyChanges('unavailable', 'not_owner')).toMatchObject({ source: 'unavailable', notice: 'not_owner', files: [], commits: [] })
    expect(emptyChanges('none').fingerprint).not.toBe(emptyChanges('follows_parent').fingerprint)
  })
})
