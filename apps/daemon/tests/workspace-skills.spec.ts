import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatSkillIndex, readInstruction, workspaceSkills } from '../lib/core/workspace/skills.mts'

// Source: Workspace 2.0 spec, sections B1–B4.
let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'workspace-skills-')) })
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

function write(path: string, text: string): string {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

async function names(project: string | undefined, options?: { allProjects?: boolean }): Promise<string[]> {
  return (await workspaceSkills(root, project, options)).map(skill => skill.name).sort()
}

describe('Workspace skill discovery', () => {
  it('reads recursive Markdown frontmatter and supplies defaults for older files', async () => {
    write('instructions/nested/review.md', '\uFEFF---\r\nname: visual-check\r\ndescription: Review an image.\r\nprojects: [gol]\r\n---\r\n# Review\r\n')
    write('instructions/legacy.md', 'Intro\n## Secondary heading\n# First heading\n# Second heading\n')
    const untitled = write('instructions/untitled.md', '---\n---\nA short note.\n')
    write('instructions/ignored.ts', '# Ignore this file\n')
    expect(await workspaceSkills(root, 'gol')).toEqual([
      { name: 'legacy', title: 'First heading', description: 'First heading', body: 'Intro\n## Secondary heading\n# First heading\n# Second heading\n' },
      { name: 'visual-check', title: 'Review', description: 'Review an image.', projects: ['gol'], body: '# Review\r\n' },
      { name: 'untitled', title: 'untitled', description: 'untitled', body: 'A short note.\n' },
    ])
  })

  it('skips malformed files and warns once per file using workspace-relative paths', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    write('instructions/bad-yaml.md', '---\nprojects: [gol\n---\n# Broken\n')
    write('instructions/bad-projects.md', '---\nprojects: [gol, 42]\n---\n# Broken\n')
    write('instructions/bad-roles.md', '---\nroles: worker\n---\n# Roles are ignored\n')
    write('instructions/unclosed.md', '---\nname: incomplete\n')
    write('instructions/bad-name.md', '---\nname: Invalid name\n---\n')
    expect(await names('gol')).toEqual(['bad-roles'])
    expect(warn.mock.calls).toEqual(['bad-name', 'bad-projects', 'bad-yaml', 'unclosed'].map(name =>
      [`Skipping invalid workspace skill "instructions/${name}.md"`]))
    const chief = await workspaceSkills(root, undefined, { allProjects: true })
    expect(() => readInstruction(chief, 'bad-projects')).toThrow('Unknown or unapproved instruction')
  })

  it.each([
    ['gol', ['art', 'global', 'legacy-role', 'parent']],
    ['gol/project', ['global', 'legacy-role', 'parent']],
    ['gol/arts', ['art', 'global', 'legacy-role', 'parent']],
    ['gol/tools', ['global', 'legacy-role', 'parent']],
    ['app', ['global', 'legacy-role']],
    ['gold', ['global', 'legacy-role']],
    [undefined, ['global', 'legacy-role']],
  ] as const)('filters the instruction index for project %s by lineage only', async (project, expected) => {
    write('instructions/parent.md', '---\nprojects: [gol]\n---\n# Parent\n')
    write('instructions/art.md', '---\nprojects: [gol/arts]\n---\n# Art\n')
    write('instructions/global.md', '# Global\n')
    // A historical roles field is ignored: it neither hides nor restricts the instruction.
    write('instructions/legacy-role.md', '---\nroles: [worker]\n---\n# Legacy Role\n')
    write('instructions/empty-projects.md', '---\nprojects: []\n---\n# Empty Projects\n')
    expect(await names(project)).toEqual(expected)
  })

  it('includes legacy ancestor files and gives priority to a root skill with the same name', async () => {
    write('projects/gol/instructions/x.md', '# Parent workflow\n')
    write('projects/gol/project/instructions/child.md', '# Child workflow\n')
    write('projects/gol/project/instructions/override.md', '---\nprojects: [app]\n---\n# Other project\n')
    write('projects/gol/arts/instructions/sibling.md', '# Sibling workflow\n')
    write('projects/gol/instructions/old.ts', 'export {}\n')
    expect((await workspaceSkills(root, 'gol/project')).find(skill => skill.name === 'x')).toEqual({
      name: 'x', title: 'Parent workflow', description: 'Parent workflow', projects: ['gol'], body: '# Parent workflow\n',
    })
    expect(await names('gol/project')).toEqual(['child', 'x'])
    expect(await names('gol')).toEqual(['x'])
    expect(await names('app')).toEqual([])
    expect(await names(undefined)).toEqual([])

    write('instructions/renamed.md', '---\nname: x\n---\n# Root workflow\n')
    expect((await workspaceSkills(root, 'gol/project')).filter(skill => skill.name === 'x')).toEqual([
      { name: 'x', title: 'Root workflow', description: 'Root workflow', body: '# Root workflow\n' },
    ])
  })

  it('shows the Chief Bot every project and legacy directory without a project of its own', async () => {
    write('instructions/parent.md', '---\nprojects: [gol]\n---\n# Parent\n')
    write('instructions/art.md', '---\nprojects: [gol/arts]\n---\n# Art\n')
    write('instructions/global.md', '# Global\n')
    write('projects/app/instructions/legacy.md', '# Legacy\n')
    write('projects/gol/project/instructions/child.md', '# Child\n')
    // Dot directories under projects/, such as its Git metadata, are not projects.
    write('projects/.git/objects/ab/instructions/hidden.md', '# Hidden\n')
    expect(await names(undefined, { allProjects: true })).toEqual(['art', 'child', 'global', 'legacy', 'parent'])
    // The same context without the Chief flag sees global instructions only.
    expect(await names(undefined)).toEqual(['global'])
  })

  it('indexes name, title and description only, marks truncation within 8000 characters and keeps complete rows', async () => {
    const first = write('instructions/first.md', '# First\nThis body is private to the skill.\n')
    write('instructions/second.md', `---\ndescription: ${'x'.repeat(8000)}\n---\n`)
    const index = formatSkillIndex(await workspaceSkills(root, undefined))
    expect(index.length).toBeLessThanOrEqual(8000)
    expect(index.split('\n').slice(2)).toEqual(['- first (First): First', '[truncated]'])
    expect(index).not.toContain(first)
    expect(index).not.toContain(root)
    expect(index).not.toContain('private')
  })

  it('reads an approved body without frontmatter and refuses unknown, unapproved and malformed instructions', async () => {
    write('instructions/global.md', '---\nname: global\ndescription: Shared\n---\n# Shared\n\nRead this first.\n')
    write('instructions/gol-only.md', '---\nprojects: [gol]\n---\n# GOL Only\nProject body.\n')
    const skills = await workspaceSkills(root, 'app')
    expect(readInstruction(skills, 'global')).toBe('# Shared\n\nRead this first.\n')
    expect(() => readInstruction(skills, 'gol-only')).toThrow('Unknown or unapproved instruction')
    expect(() => readInstruction(skills, 'missing')).toThrow('Unknown or unapproved instruction')
    expect(() => readInstruction(skills, undefined)).toThrow('Unknown or unapproved instruction')
    const chief = await workspaceSkills(root, undefined, { allProjects: true })
    expect(readInstruction(chief, 'gol-only')).toBe('# GOL Only\nProject body.\n')
    expect(readInstruction(chief, 'gol-only')).not.toContain('projects:')
  })
})
