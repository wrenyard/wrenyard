import { lstat } from 'node:fs/promises'
import { directoryEntries, isMissing, readRegularText } from './file-io.mts'
import { basename, join, relative, resolve } from 'node:path'
import type { ToolSpec } from '@wrenyard/ai/transport'
import { parseMarkdownFrontmatter } from './frontmatter.mts'

export interface WorkspaceSkill {
  name: string
  title: string
  description: string
  projects?: string[]
  body: string
}

export const instructionUnavailable = 'Unknown or unapproved instruction. Use a name from the instruction index.'

export const instructionTool: ToolSpec = {
  name: 'instruction',
  description: 'Read the body of one workspace instruction listed in the index, by its exact name. Call it only when the description matches the current task.',
  parameters: { type: 'object', properties: { name: { type: 'string', description: 'The instruction name exactly as the index lists it.' } }, required: ['name'], additionalProperties: false },
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const PROJECT_SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/u
const LIMIT = 8000

function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || /[\r\n\0]/u.test(value.trim())) throw new Error('Expected a single-line string')
  return value.trim() || undefined
}

function optionalStrings(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new Error('Expected a string array')
  return value
}

function parseSkill(path: string, text: string, legacyProject?: string): WorkspaceSkill {
  const { data, body } = parseMarkdownFrontmatter(text)
  const declaredName = optionalString(data.name)
  if (declaredName && !NAME.test(declaredName)) throw new Error('Expected a kebab-case skill name')
  const name = declaredName ?? basename(path, '.md')
  const title = /^# +([^\r\n]+)/mu.exec(body)?.[1]?.trim() || name
  const description = optionalString(data.description) ?? title
  const projects = optionalStrings(data.projects) ?? (legacyProject ? [legacyProject] : undefined)
  return { name, title, description, ...(projects && { projects }), body }
}

async function isDirectory(path: string): Promise<boolean> {
  try { return (await lstat(path)).isDirectory() } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

async function* markdownFiles(directory: string, recursive: boolean): AsyncGenerator<string> {
  for await (const file of directoryEntries(directory)) {
    const path = join(directory, file.name)
    if (file.isFile() && file.name.endsWith('.md')) yield path
    if (recursive && file.isDirectory()) yield* markdownFiles(path, true)
  }
}

function sameLineage(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

/** Discover global instructions and the lineages approved by the current project scope. */
export async function workspaceSkills(
  workspace: string,
  project: string | null | undefined,
  options: { allProjects?: boolean; projects?: ReadonlySet<string> } = {},
): Promise<WorkspaceSkill[]> {
  const root = resolve(workspace)
  const skills = new Map<string, WorkspaceSkill>()
  const segments = project?.split('/') ?? []
  const allowed = options.projects
  const include = (skill: WorkspaceSkill) => options.allProjects || skillInScope(skill, allowed, project)
  const collect = async (directory: string, legacyProject?: string) => {
    if (!await isDirectory(directory)) return
    const paths: string[] = []
    for await (const path of markdownFiles(directory, legacyProject === undefined)) paths.push(path)
    for (const path of paths.sort()) {
      try {
        const text = await readRegularText(path)
        if (text === null) continue
        const skill = parseSkill(path, text, legacyProject)
        if (include(skill) && !skills.has(skill.name)) skills.set(skill.name, skill)
      } catch {
        console.warn(`Skipping invalid workspace skill ${JSON.stringify(relative(root, path))}`)
      }
    }
  }
  await collect(join(root, 'instructions'))
  const collectAllLegacy = async (directory: string, parent: string): Promise<void> => {
    if (!await isDirectory(directory)) return
    const children: string[] = []
    for await (const entry of directoryEntries(directory)) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && PROJECT_SEGMENT.test(entry.name)) children.push(entry.name)
    }
    for (const name of children.sort((a, b) => a.localeCompare(b))) {
      const child = join(directory, name)
      const id = parent ? `${parent}/${name}` : name
      await collect(join(child, 'instructions'), id)
      await collectAllLegacy(child, id)
    }
  }
  if (options.allProjects) await collectAllLegacy(join(root, 'projects'), '')
  else if (allowed) {
    // Only the grants' own project trees: a parent project's instructions are not inherited by a narrower scope.
    for (const id of allowed) {
      const parts = id.split('/')
      if (!parts.every(part => PROJECT_SEGMENT.test(part))) continue
      const base = join(root, 'projects', ...parts)
      await collect(join(base, 'instructions'), id)
      await collectAllLegacy(base, id)
    }
  } else if (segments.every(segment => PROJECT_SEGMENT.test(segment))) {
    for (let depth = segments.length; depth > 0; depth--) {
      const ancestor = segments.slice(0, depth)
      await collect(join(root, 'projects', ...ancestor, 'instructions'), ancestor.join('/'))
    }
  }
  return [...skills.values()]
}

/** A scoped instruction applies only when its declared project lies inside a grant or the current project lineage. */
export function skillInScope(skill: WorkspaceSkill, allowed?: ReadonlySet<string>, project?: string | null): boolean {
  if (!skill.projects || skill.projects.length === 0) return false
  if (allowed) return skill.projects.some(scope => [...allowed].some(grant => scope === grant || scope.startsWith(`${grant}/`)))
  return !!project && skill.projects.some(scope => sameLineage(project, scope))
}

/** Format the bounded, metadata-only index every agent receives: name, title and description, never a file path. */
export function formatSkillIndex(skills: readonly WorkspaceSkill[], options: { showProjects?: boolean } = {}): string {
  const heading = '## Instructions\nCall the `instruction` tool with the instruction name only when its description matches the current task.'
  if (!skills.length) return `${heading}\n(none)`
  const lines = skills.map(({ name, title, description, projects }) => {
    const scope = options.showProjects && projects?.length ? ` [Projects: ${projects.join(', ')}]` : ''
    return `- ${name} (${title}): ${description}${scope}`
  })
  const index = `${heading}\n${lines.join('\n')}`
  if (index.length <= LIMIT) return index

  const marker = '\n[truncated]'
  let excerpt = heading
  for (const line of lines) {
    if (excerpt.length + 1 + line.length + marker.length > LIMIT) break
    excerpt += `\n${line}`
  }
  return excerpt + marker
}

/** The body of one approved instruction without its frontmatter. Any other name is refused without revealing whether it exists. */
export function readInstruction(skills: readonly WorkspaceSkill[], name: unknown): string {
  const skill = skills.find(item => item.name === name)
  if (!skill) throw new Error(instructionUnavailable)
  return skill.body
}
