import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { UpdateStatusResult } from '@wrenyard/protocol/daemon'
import { parseMethodResult } from '../../protocol/validate.mts'

export async function readUpdateStatus(stateDir: string, now = Date.now()): Promise<UpdateStatusResult> {
  try {
    const input: unknown = JSON.parse(await readFile(join(stateDir, 'update-status.json'), 'utf8'))
    const result = parseMethodResult('update.status', { available: true, status: input, stale: false })
    if (!result.available) return result
    const { status } = result
    const updated = Date.parse(status.updatedAt)
    if (!Number.isFinite(updated)) return { available: false }
    const stale = status.phase !== 'up_to_date' && status.phase !== 'failed' && now - updated > 600_000
    const error = status.error && { ...status.error, summary: Array.from(status.error.summary).slice(0, 200).join('') }
    return { available: true, status: { ...status, changes: status.changes.slice(0, 30), ...(error && { error }) }, stale }
  } catch {
    return { available: false }
  }
}
