import { lstat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isMissing } from '../../../core/workspace/file-io.mts'

/** Check each component from the configured bots root before following any child. */
export async function botDirectoryExists(directory: string, child?: 'memory' | 'routines'): Promise<boolean> {
  const paths = [dirname(directory), directory]
  if (child) paths.push(join(directory, child))
  for (const path of paths) {
    try {
      if (!(await lstat(path)).isDirectory()) throw new Error('Bot directory is a symlink or not a directory')
    } catch (error) {
      if (isMissing(error)) return false
      throw error
    }
  }
  return true
}
