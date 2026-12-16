import { renameSync, rmSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { persist, underLock } from '../lib/core/ticket/persistence.mts'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    renameSync: vi.fn(fs.renameSync),
    rmSync: vi.fn(fs.rmSync),
    rmdirSync: vi.fn(fs.rmdirSync),
    unlinkSync: vi.fn(fs.unlinkSync),
  }
})

const fs = await vi.importActual<typeof import('node:fs')>('node:fs')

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

  it.each(['EPERM', 'EBUSY', 'EACCES'])('releases the lock after temporary %s errors', code => {
    let failures = 2
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (from === lock && failures > 0) {
        failures--
        throw fsError(code)
      }
      fs.renameSync(from, to)
    })
    vi.mocked(rmSync).mockImplementationOnce(() => { throw fsError(code) })

    expect(underLock(dir, () => 'completed')).toBe('completed')
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('removes the owner before deleting the lock directory when release cannot rename it', () => {
    vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (from === lock) throw fsError('EPERM')
      fs.renameSync(from, to)
    })
    vi.mocked(rmdirSync).mockImplementationOnce(path => {
      expect(fs.existsSync(owner)).toBe(false)
      expect(fs.existsSync(lock)).toBe(true)
      throw fsError('EBUSY')
    })

    expect(underLock(dir, () => 'completed')).toBe('completed')
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('preserves a lock published by another process during fallback cleanup', () => {
    vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (from === lock) throw fsError('EPERM')
      fs.renameSync(from, to)
    })
    const peerDir = fs.mkdtempSync(join(dir, '.lock-peer-'))
    const peerOwner = 'owner.1.json'
    fs.writeFileSync(join(peerDir, peerOwner), JSON.stringify({ pid: 1 }))
    vi.mocked(rmdirSync).mockImplementationOnce(path => {
      fs.rmdirSync(lock)
      fs.renameSync(peerDir, lock)
      fs.rmdirSync(path)
    })

    expect(underLock(dir, () => 'completed')).toBe('completed')
    expect(fs.readdirSync(lock)).toEqual([peerOwner])
  })

  it('reclaims an inactive lock bearing the current process owner', () => {
    fs.mkdirSync(lock)
    fs.writeFileSync(owner, JSON.stringify({ pid: process.pid }))
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (to === lock && fs.existsSync(owner)) throw fsError('EACCES')
      fs.renameSync(from, to)
    })

    expect(underLock(dir, () => fs.existsSync(owner))).toBe(true)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('recovers on the next operation when both release rename and owner removal fail', () => {
    vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (from === lock) throw fsError('EPERM')
      fs.renameSync(from, to)
    })
    vi.mocked(unlinkSync).mockImplementation(() => { throw fsError('EACCES') })

    expect(() => underLock(dir, () => undefined)).toThrow(expect.objectContaining({ code: 'EACCES' }))
    expect(fs.existsSync(owner)).toBe(true)

    vi.mocked(renameSync).mockReset()
    vi.mocked(unlinkSync).mockReset()
    expect(underLock(dir, () => 'completed')).toBe('completed')
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('reclaims an empty lock after release exhausts its directory removal retries', () => {
    vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    let releaseBlocked = true
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (from === lock && releaseBlocked) throw fsError('EPERM')
      if (to === lock && fs.existsSync(lock)) throw fsError('EEXIST')
      fs.renameSync(from, to)
    })
    vi.mocked(rmdirSync).mockImplementation(() => { throw fsError('EBUSY') })

    expect(() => underLock(dir, () => undefined)).toThrow(expect.objectContaining({ code: 'EBUSY' }))
    expect(fs.readdirSync(lock)).toEqual([])

    releaseBlocked = false
    vi.mocked(rmdirSync).mockReset()
    vi.mocked(rmdirSync).mockImplementationOnce(() => { throw fsError('EPERM') })
    expect(underLock(dir, () => fs.existsSync(owner))).toBe(true)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('preserves a peer lock published during empty lock recovery', () => {
    fs.mkdirSync(lock)
    const peerDir = fs.mkdtempSync(join(dir, '.lock-peer-'))
    const peerOwner = 'owner.1.json'
    fs.writeFileSync(join(peerDir, peerOwner), JSON.stringify({ pid: 1 }))
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (to === lock && fs.existsSync(lock)) throw fsError('EEXIST')
      fs.renameSync(from, to)
    })
    vi.mocked(rmdirSync).mockImplementationOnce(path => {
      fs.rmdirSync(path)
      fs.renameSync(peerDir, lock)
      fs.rmdirSync(path)
    })
    vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
      expect(fs.readdirSync(lock)).toEqual([peerOwner])
      fs.renameSync(lock, peerDir)
      return 'timed-out'
    })

    expect(underLock(dir, () => fs.existsSync(owner))).toBe(true)
    expect(fs.existsSync(join(peerDir, peerOwner))).toBe(true)
    expect(fs.existsSync(lock)).toBe(false)
  })

  it('rejects reentry through another spelling of the active board directory', () => {
    underLock(dir, () => {
      const reenter = vi.fn()
      expect(() => underLock(`${dir}${sep}.`, reenter)).toThrow(expect.objectContaining({ code: 'board_locked' }))
      expect(reenter).not.toHaveBeenCalled()
      expect(fs.existsSync(owner)).toBe(true)
    })
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('installs an atomic board write after temporary EPERM and EBUSY errors', () => {
    const ticket = 'TEST-1.json'
    const path = join(dir, ticket)
    fs.writeFileSync(path, JSON.stringify({ title: 'Old title' }))
    underLock(dir, () => {
      vi.mocked(renameSync)
        .mockImplementationOnce(() => { throw fsError('EPERM') })
        .mockImplementationOnce(() => { throw fsError('EBUSY') })
      persist(dir, { [ticket]: { title: 'New title' } })
    })

    expect(JSON.parse(fs.readFileSync(path, 'utf8'))).toEqual({ title: 'New title' })
    expect(fs.readdirSync(dir)).toEqual([ticket])
  })
})
