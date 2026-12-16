import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Live specs provision Pi only from a file explicitly supplied by the caller.
export async function prepareLivePi(modelsFile: string, agentDir: string) {
  const { providers: { magpie } } = JSON.parse(await readFile(modelsFile, 'utf8'))
  const token = process.env[magpie.apiKey] ?? magpie.apiKey
  await mkdir(agentDir, { recursive: true })
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { magpie: { ...magpie, apiKey: token } } }), { mode: 0o600 })
  return { model: magpie.models[0].id as string, endpoint: { url: magpie.baseUrl as string, token: token as string } }
}
