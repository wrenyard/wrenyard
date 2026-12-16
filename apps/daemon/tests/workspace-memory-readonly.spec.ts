// Source: single-owner workspace sync spec (2026-12-14): the daemon commits
// MEMORY.md, so reading memory must never rewrite it behind the user's back.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWorkspaceMemory, readWorkspaceMemoryIndex } from '../lib/daemon/services/workspace-memory.mts'

let root: string
const past = new Date('2020-01-01T00:00:00Z')
const memory = '---\nname: release-notes\ndescription: How releases are noted\nmetadata:\n  type: project\n---\n\nKeep notes short.\n'
const canonicalIndex = '# Memory\n\n- [release-notes](memories/release-notes.md) — How releases are noted\n'

function seed(files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    writeFileSync(join(root, file), text)
    utimesSync(join(root, file), past, past)
  }
}

const fingerprint = (file: string) => ({ text: readFileSync(join(root, file), 'utf8'), mtimeMs: statSync(join(root, file)).mtimeMs })

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-memory-readonly-')))
  mkdirSync(join(root, 'memories'))
})

afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('workspace memory reads', () => {
  it('leaves a hand-edited MEMORY.md byte- and mtime-identical across every read', async () => {
    seed({ 'MEMORY.md': '# Memory\r\n\r\n* [release-notes](./memories/release-notes.md) - hand written\r\n', 'memories/release-notes.md': memory })
    const before = fingerprint('MEMORY.md')
    const store = createWorkspaceMemory(root)
    expect(await store.index()).toBe(before.text)
    expect(await readWorkspaceMemoryIndex(root)).toBe(before.text)
    expect(await store.list()).toEqual([expect.objectContaining({ name: 'release-notes' })])
    expect((await store.read('release-notes')).text).toBe(memory)
    expect(fingerprint('MEMORY.md')).toEqual(before)
    expect(fingerprint('memories/release-notes.md')).toEqual({ text: memory, mtimeMs: past.getTime() })
  })

  it('reads a legacy index without creating a root MEMORY.md', async () => {
    seed({ 'memories/INDEX.md': canonicalIndex, 'memories/release-notes.md': memory })
    expect(await createWorkspaceMemory(root).index()).toBe(canonicalIndex)
    expect(existsSync(join(root, 'MEMORY.md'))).toBe(false)
  })

  it('does not rewrite an index that consolidation finds already current', async () => {
    seed({ 'MEMORY.md': canonicalIndex, 'memories/release-notes.md': memory })
    const before = fingerprint('MEMORY.md')
    expect(await createWorkspaceMemory(root).consolidate()).toEqual({ merged: [], pruned: [], indexRebuilt: false })
    expect(fingerprint('MEMORY.md')).toEqual(before)
  })
})
