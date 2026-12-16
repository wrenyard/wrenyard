import { instructionTool, instructionUnavailable, type WorkspaceSkill } from '../../core/workspace/skills.mts'

/** Pi receives a snapshot of the approved bodies for this run. */
export function instructionExtension(skills: readonly WorkspaceSkill[]): string {
  const bodies = skills.map(({ name, body }) => ({ name, body }))
  return `export default function(pi) {
  const instructions = ${JSON.stringify(bodies)}
  pi.registerTool({ ...${JSON.stringify(instructionTool)}, label: ${JSON.stringify(instructionTool.name)},
    async execute(_id, args) {
      const entry = instructions.find(item => item.name === args?.name)
      if (!entry) throw new Error(${JSON.stringify(instructionUnavailable)})
      return { content: [{ type: 'text', text: entry.body }], details: {} }
    },
  })
}
`
}
