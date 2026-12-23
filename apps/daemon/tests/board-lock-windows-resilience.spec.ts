import * as fs from 'node:fs'
import { rename, rm, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acquireBoardLock, persistAsync, underLockAsync } from '../lib/core/ticket/persistence.mts'

vi.mock('node:fs/promises', async importOriginal => {
  const files = await importOriginal<typeof import('node:fs/promises')>()
  return { ...files, rename: vi.fn(files.rename), rm: vi.fn(files.rm), rmdir: vi.fn(files.rmdir), unlink: vi.fn(files.unlink) }
})
// Retries wait on the event loop. Skip the wait so an exhausted retry stays fast.
vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(), setTimeout: vi.fn(async () => {}),
}))

function fsError(code: string): Error {
  return Object.assign(new Error(`Simulated filesystem error: ${code}`), { code })
}

// Windows board-lock resilience acceptance spec (ST-1).
describe('Board lock resilience to Windows filesystem errors', () => {
  let dir: string
  let lock: string
  let owner: string

  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'board-lock-')))
    lock = join(dir, '.lock')
    owner = join(lock, `owner.${process.pid}.json`)
  })

  afterEach(() => {
    vi.resetAllMocks()
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it.each(['EPERM', 'EBUSY', 'EACCES'])('releases the lock after temporary %s errors', async code => {
    let failures = 2
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (from === lock && failures > 0) {
        failures--
        throw fsError(code)
      }
      fs.renameSync(from, to)
    })
    vi.mocked(rm).mockImplementationOnce(async () => { throw fsError(code) })

    expect(await underLockAsync(dir, () => 'completed')).toBe('completed')
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('removes the owner before deleting the lock directory when release cannot rename it', async () => {
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (from === lock) throw fsError('EPERM')
      fs.renameSync(from, to)
    })
    vi.mocked(rmdir).mockImplementationOnce(async path => {
      expect(fs.existsSync(owner)).toBe(false)
      expect(fs.existsSync(lock)).toBe(true)
      throw fsError('EBUSY')
    })

    expect(await underLockAsync(dir, () => 'completed')).toBe('completed')
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('preserves a lock published by another process during fallback cleanup', async () => {
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (from === lock) throw fsError('EPERM')
      fs.renameSync(from, to)
    })
    const peerDir = fs.mkdtempSync(join(dir, '.lock-peer-'))
    const peerOwner = 'owner.1.json'
    fs.writeFileSync(join(peerDir, peerOwner), JSON.stringify({ pid: 1 }))
    vi.mocked(rmdir).mockImplementationOnce(async path => {
      fs.rmdirSync(lock)
      fs.renameSync(peerDir, lock)
      fs.rmdirSync(path)
    })

    expect(await underLockAsync(dir, () => 'completed')).toBe('completed')
    expect(fs.readdirSync(lock)).toEqual([peerOwner])
  })

  it('reclaims an inactive lock bearing the current process owner', async () => {
    fs.mkdirSync(lock)
    fs.writeFileSync(owner, JSON.stringify({ pid: process.pid }))
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (to === lock && fs.existsSync(owner)) throw fsError('EACCES')
      fs.renameSync(from, to)
    })

    expect(await underLockAsync(dir, () => fs.existsSync(owner))).toBe(true)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('recovers on the next operation when both release rename and owner removal fail', async () => {
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (from === lock) throw fsError('EPERM')
      fs.renameSync(from, to)
    })
    vi.mocked(unlink).mockImplementation(async () => { throw fsError('EACCES') })

    await expect(underLockAsync(dir, () => undefined)).rejects.toMatchObject({ code: 'EACCES' })
    expect(fs.existsSync(owner)).toBe(true)

    vi.mocked(rename).mockReset()
    vi.mocked(unlink).mockReset()
    expect(await underLockAsync(dir, () => 'completed')).toBe('completed')
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('reclaims an empty lock after release exhausts its directory removal retries', async () => {
    let releaseBlocked = true
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (from === lock && releaseBlocked) throw fsError('EPERM')
      if (to === lock && fs.existsSync(lock)) throw fsError('EEXIST')
      fs.renameSync(from, to)
    })
    vi.mocked(rmdir).mockImplementation(async () => { throw fsError('EBUSY') })

    await expect(underLockAsync(dir, () => undefined)).rejects.toMatchObject({ code: 'EBUSY' })
    expect(fs.readdirSync(lock)).toEqual([])

    releaseBlocked = false
    vi.mocked(rmdir).mockReset()
    vi.mocked(rmdir).mockImplementationOnce(async () => { throw fsError('EPERM') })
    expect(await underLockAsync(dir, () => fs.existsSync(owner))).toBe(true)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('preserves a peer lock published during empty lock recovery', async () => {
    fs.mkdirSync(lock)
    const peerDir = fs.mkdtempSync(join(dir, '.lock-peer-'))
    const peerOwner = 'owner.1.json'
    fs.writeFileSync(join(peerDir, peerOwner), JSON.stringify({ pid: 1 }))
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (to === lock && fs.existsSync(lock)) throw fsError('EEXIST')
      fs.renameSync(from, to)
    })
    vi.mocked(rmdir).mockImplementationOnce(async path => {
      fs.rmdirSync(path)
      fs.renameSync(peerDir, lock)
      fs.rmdirSync(path)
    })
    vi.mocked(delay).mockImplementationOnce(async () => {
      expect(fs.readdirSync(lock)).toEqual([peerOwner])
      fs.renameSync(lock, peerDir)
    })

    expect(await underLockAsync(dir, () => fs.existsSync(owner))).toBe(true)
    expect(fs.existsSync(join(peerDir, peerOwner))).toBe(true)
    expect(fs.existsSync(lock)).toBe(false)
  })

  it('rejects reentry through another spelling of the active board directory', async () => {
    await underLockAsync(dir, async () => {
      const reenter = vi.fn()
      await expect(underLockAsync(`${dir}${sep}.`, reenter)).rejects.toMatchObject({ code: 'board_locked' })
      expect(reenter).not.toHaveBeenCalled()
      expect(fs.existsSync(owner)).toBe(true)
    })
    expect(fs.readdirSync(dir)).toEqual([])
  })

  // Daemon nonblocking drain-first spec, principle 1: a synchronous caller never sleeps for the lock.
  it('fails a synchronous attempt at once under a live holder and reclaims a dead one', () => {
    const wait = vi.spyOn(Atomics, 'wait')
    fs.mkdirSync(lock)
    fs.writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.ppid }))
    expect(() => acquireBoardLock(dir)).toThrow(expect.objectContaining({ code: 'board_locked' }))
    fs.writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 2_147_483_646 }))
    acquireBoardLock(dir)()
    expect(wait).not.toHaveBeenCalled()
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('installs an atomic board write after temporary EPERM and EBUSY errors', async () => {
    const ticket = 'TEST-1.json'
    const path = join(dir, ticket)
    fs.writeFileSync(path, JSON.stringify({ title: 'Old title' }))
    await underLockAsync(dir, async () => {
      vi.mocked(rename)
        .mockImplementationOnce(async () => { throw fsError('EPERM') })
        .mockImplementationOnce(async () => { throw fsError('EBUSY') })
      await persistAsync(dir, { [ticket]: { title: 'New title' } })
    })

    expect(JSON.parse(fs.readFileSync(path, 'utf8'))).toEqual({ title: 'New title' })
    expect(fs.readdirSync(dir)).toEqual([ticket])
  })
})
