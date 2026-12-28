import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { loadWrenyardConfigData, loadWrenyardServiceConfig } from '@wrenyard/daemon/config'
import { addGitProject } from '@wrenyard/daemon/core/project/add'
import { isHelpRequest } from '../shared.mts'

export const PROJECT_ADD_USAGE = 'wrenyard project add [path] [--name name] [--branch branch] [--ci command]... [--pool 1-16] [--config path] [--json]'

export async function handleProjectAdd(args: string[]): Promise<number> {
  if (isHelpRequest(args)) {
    console.log(`Usage: ${PROJECT_ADD_USAGE}\nDefaults to the current checkout. Repeat --ci to replace detected checks.`)
    return 0
  }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    name: { type: 'string' }, branch: { type: 'string' }, ci: { type: 'string', multiple: true },
    pool: { type: 'string' }, config: { type: 'string' }, json: { type: 'boolean' },
  } })
  if (positionals.length > 1) throw new Error(`Usage: ${PROJECT_ADD_USAGE}`)
  if (values.pool !== undefined && !/^(?:[1-9]|1[0-6])$/u.test(values.pool)) throw new Error('--pool must be an integer from 1 to 16.')
  const pool = values.pool === undefined ? undefined : Number(values.pool)
  if (!loadWrenyardConfigData(values.config).workspace?.root?.trim()) throw new Error('No workspace configured. Run wrenyard init first.')
  const { workspaceRoot } = loadWrenyardServiceConfig(values.config)
  const result = await addGitProject(workspaceRoot, {
    checkout_path: resolve(positionals[0] ?? '.'), project: values.name, default_branch: values.branch, ci: values.ci,
  }, { pool, allowSubdirectory: true })
  if (values.json) console.log(JSON.stringify(result))
  else console.log(`Registered ${result.project} (${result.default_branch}) at ${result.file}\nDelivery checks: ${result.ci.join(', ') || 'none'}\nPrewarm: ${result.prewarm.join(', ') || 'none'}`)
  return 0
}
