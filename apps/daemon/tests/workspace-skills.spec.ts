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
      { name: 'visual-check', title: 'Review', description: 'Review an image.', projects: ['gol'], body: '# Review\r\n' },
    ])
  })

  it('skips malformed files and warns once per file using workspace-relative paths', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    write('instructions/bad-yaml.md', '---\nprojects: [gol\n---\n# Broken\n')
    write('instructions/bad-projects.md', '---\nprojects: [gol, 42]\n---\n# Broken\n')
    write('instructions/bad-roles.md', '---\nroles: worker\n---\n# Roles are ignored\n')
    write('instructions/scalar.md', '---\nprojects: gol\n---\n# Unapproved\n')
    write('instructions/unclosed.md', '---\nname: incomplete\n')
    write('instructions/bad-name.md', '---\nname: Invalid name\n---\n')
    write('instructions/valid.md', '---\nprojects: [gol]\n---\n# Working\n')
    expect(await names('gol')).toEqual(['valid'])
    const invalid = ['bad-name', 'bad-projects', 'bad-yaml', 'scalar', 'unclosed']
    expect(warn.mock.calls).toEqual(invalid.map(name =>
      [`Skipping invalid workspace skill "instructions/${name}.md"`]))
    warn.mockClear()
    for (const name of invalid) {
      write(`instructions/${name}.md`, '---\nprojects: [gol]\n---\n# Repaired\n')
    }
    expect(await names('gol')).toEqual([...invalid, 'valid'])
    expect(warn).not.toHaveBeenCalled()
    const chief = await workspaceSkills(root, undefined, { allProjects: true })
    expect(chief.map(skill => skill.name)).toContain('bad-roles')
    expect(readInstruction(chief, 'bad-roles')).toBe('# Roles are ignored\n')
  })

  it.each([
    ['gol', ['art', 'parent']],
    ['gol/project', ['parent']],
    ['gol/arts', ['art', 'parent']],
    ['gol/tools', ['parent']],
    ['app', []],
    ['gold', []],
    [undefined, []],
  ] as const)('filters the instruction index for project %s by lineage only', async (project, expected) => {
    write('instructions/parent.md', '---\nprojects: [gol]\n---\n# Parent\n')
    write('instructions/art.md', '---\nprojects: [gol/arts]\n---\n# Art\n')
    write('instructions/global.md', '# Global\n')
    write('instructions/empty-projects.md', '---\nprojects: []\n---\n# Empty Projects\n')
    expect(await names(project)).toEqual(expected)
  })

  it('hides missing and empty project scopes unless all projects are requested', async () => {
    write('instructions/global.md', '# Global\nGlobal body.\n')
    write('instructions/empty.md', '---\nprojects: []\n---\n# Empty\nEmpty body.\n')
    write('instructions/matching.md', '---\nprojects: [gol]\n---\n# Matching\nMatching body.\n')
    const scoped = await workspaceSkills(root, 'gol')
    expect(scoped.map(skill => skill.name)).toEqual(['matching'])
    expect(readInstruction(scoped, 'matching')).toBe('# Matching\nMatching body.\n')
    expect(() => readInstruction(scoped, 'global')).toThrow('Unknown or unapproved instruction')
    expect(() => readInstruction(scoped, 'empty')).toThrow('Unknown or unapproved instruction')
    const all = await workspaceSkills(root, undefined, { allProjects: true })
    expect(all.map(skill => skill.name)).toEqual(['empty', 'global', 'matching'])
    expect(readInstruction(all, 'global')).toBe('# Global\nGlobal body.\n')
    expect(readInstruction(all, 'empty')).toBe('# Empty\nEmpty body.\n')
  })
  it('includes legacy ancestor files and keeps them visible in project scope', async () => {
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
      { name: 'x', title: 'Parent workflow', description: 'Parent workflow', projects: ['gol'], body: '# Parent workflow\n' },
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
    // A project scope without allProjects sees no root instruction without projects.
    expect(await names(undefined)).toEqual([])
  })

  it('indexes name, title and description only, marks truncation within 8000 characters and keeps complete rows', async () => {
    const first = write('instructions/first.md', '# First\nThis body is private to the skill.\n')
    write('instructions/second.md', `---\ndescription: ${'x'.repeat(8000)}\n---\n`)
    const index = formatSkillIndex(await workspaceSkills(root, undefined, { allProjects: true }))
    expect(index.length).toBeLessThanOrEqual(8000)
    expect(index.split('\n').slice(2)).toEqual(['- first (First): First', '[truncated]'])
    expect(index).not.toContain(first)
    expect(index).not.toContain(root)
    expect(index).not.toContain('private')
  })

  it('reads an approved body without frontmatter and refuses unknown, unapproved and malformed instructions', async () => {
    write('instructions/global.md', '---\nname: global\ndescription: Shared\n---\n# Shared\n\nRead this first.\n')
    write('instructions/app-only.md', '---\nprojects: [app]\n---\n# App Only\nApp body.\n')
    write('instructions/gol-only.md', '---\nprojects: [gol]\n---\n# GOL Only\nProject body.\n')
    const skills = await workspaceSkills(root, 'app')
    expect(readInstruction(skills, 'app-only')).toBe('# App Only\nApp body.\n')
    expect(() => readInstruction(skills, 'global')).toThrow('Unknown or unapproved instruction')
    expect(() => readInstruction(skills, 'gol-only')).toThrow('Unknown or unapproved instruction')
    expect(() => readInstruction(skills, 'missing')).toThrow('Unknown or unapproved instruction')
    expect(() => readInstruction(skills, undefined)).toThrow('Unknown or unapproved instruction')
    const chief = await workspaceSkills(root, undefined, { allProjects: true })
    expect(readInstruction(chief, 'global')).toBe('# Shared\n\nRead this first.\n')
    expect(readInstruction(chief, 'gol-only')).toBe('# GOL Only\nProject body.\n')
    expect(readInstruction(chief, 'gol-only')).not.toContain('projects:')
  })
})
