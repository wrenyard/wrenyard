import { watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { rootProjectOf } from '@wrenyard/protocol/channel'
import { discoverProjectsAsync, invalidProjectRoots, invalidateProjectCache, isProjectDefinitionFile } from '../../core/project/loader.mts'
import { hostVisibleProjects } from '../../core/project/visibility.mts'
import type { BotAgentKernel } from './bot-agents/kernel.mts'
import type { ChannelStore } from './channel-store.mts'

/** Refresh channel and Bot bindings from the same scan, without registering broken definitions. */
export async function reconcileProjectBindings(workspaceRoot: string, channels: ChannelStore, bots: BotAgentKernel): Promise<void> {
  invalidateProjectCache()
  const projects = await discoverProjectsAsync(workspaceRoot)
  const visible = hostVisibleProjects(projects)
  const invalidRoots = invalidProjectRoots(workspaceRoot)
  const knownRoots = new Set<string>()
  const localRoots = new Set<string>()
  for (const id of projects.keys()) {
    const root = rootProjectOf(id)
    if (!root) continue
    knownRoots.add(root)
    if (id === root && root.toLowerCase() !== 'workspace' && visible?.has(root)) localRoots.add(root)
  }
  // A failed parse cannot establish a new local binding or reactivate a remote one.
  for (const root of invalidRoots) {
    if (!projects.has(root) && channels.hasLocalProjectRoot(root)) localRoots.add(root)
  }
  const inactive = await channels.reconcileProjectChannels(visible === null && !invalidRoots.size ? null : localRoots)
  await bots.reconcileProjectBots(localRoots, new Set([...knownRoots, ...inactive]), invalidRoots)
}

/** Observe imported or hand-edited project definitions, including a projects
 * directory created or replaced while this workspace is active. */
export function watchProjectDefinitions(workspaceRoot: string, refresh: () => Promise<void>, onError: (error: unknown) => void): () => Promise<void> {
  let workspace: FSWatcher | undefined
  let projects: FSWatcher | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = Promise.resolve()
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(() => { pending = pending.then(refresh).catch(onError) }, 100)
  }
  const attach = () => {
    projects?.close()
    try {
      projects = watch(join(workspaceRoot, 'projects'), { recursive: true, persistent: false }, (event, filename) => {
        // Renaming an entire directory can introduce multiple project files.
        if (event === 'rename' || !filename || isProjectDefinitionFile(filename)) schedule()
      }).on('error', onError)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onError(error)
    }
  }
  try {
    workspace = watch(workspaceRoot, { persistent: false }, (_event, filename) => {
      if (!filename || filename === 'projects') {
        attach()
        schedule()
      }
    }).on('error', onError)
    attach()
  } catch (error) { onError(error) }
  return () => {
    workspace?.close()
    projects?.close()
    clearTimeout(timer)
    return pending
  }
}
