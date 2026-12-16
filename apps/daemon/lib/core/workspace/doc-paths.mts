import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'

/** Document kinds mapped to their directory under a docs root, both in the root library and in legacy project docs. */
export const DOC_KIND_DIRECTORIES = { spec: 'specs', report: 'reports', handoff: 'handoff' } as const

/** A real calendar date written as YYYY-MM-DD. */
export function isCalendarDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(text)
  if (!match) return false
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return date.toISOString().slice(0, 10) === text
}

/** The date directory and file slug of the logical document name `YYYY-MM-DD-<slug>`. */
export function parseDatedSlug(name: string): { date: string; slug: string } | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})-(.+)$/u.exec(name)
  return match && isCalendarDate(match[1]) ? { date: match[1], slug: match[2] } : undefined
}

const LEGACY_SPEC_PATH = /^projects\/(?:[^/]+\/)+docs\/(specs|reports|handoff)\/(\d{4}-\d{2}-\d{2})-([^/]+)\.md$/u

export interface WorkspaceSpecLocation {
  /** Workspace-relative path holding the document: the recorded path, or its root library location. */
  path: string
  /** Whether a regular file exists at `path`. */
  available: boolean
}

/**
 * Where a spec path recorded on a ticket can be read once documents moved to
 * the root library. An existing path is used as is. A missing legacy
 * `projects/<p>/docs/<kind>/<date>-<slug>.md` whose document now lives at
 * `docs/<kind>/<date>/<slug>.md` resolves there. Anything else keeps the
 * recorded path and is marked unavailable, so every reader keeps its existing
 * unavailable behaviour and the ticket JSON is never rewritten.
 */
export async function resolveWorkspaceSpecPath(workspace: string, path: string): Promise<WorkspaceSpecLocation> {
  if (await isRegularFile(resolve(workspace, path))) return { path, available: true }
  const legacy = LEGACY_SPEC_PATH.exec(path)
  if (legacy && isCalendarDate(legacy[2])) {
    const relocated = `docs/${legacy[1]}/${legacy[2]}/${legacy[3]}.md`
    if (await isRegularFile(resolve(workspace, relocated))) return { path: relocated, available: true }
  }
  return { path, available: false }
}

/** A regular file at `file`, following symlinks like the readers do; anything unreadable counts as absent. */
async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}
