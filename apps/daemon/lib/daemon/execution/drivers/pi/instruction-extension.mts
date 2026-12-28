import { instructionTool, instructionUnavailable } from '../../../../core/workspace/skills.mts'
import type { AgentSkillDefinition } from '../../contract.mts'

/** Pi receives a snapshot of the approved instruction bodies for this run. */
export function instructionExtension(skills: readonly AgentSkillDefinition[]): string {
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

/** Generate a temporary Pi extension that overrides model vision capability for one attempt. */
export function visionExtensionSource(vision: boolean): string {
  const input = vision ? ['text', 'image'] : ['text']
  return `export default function(pi) {
  const applyVision = (_, ctx) => { if (ctx.model) ctx.model.input = ${JSON.stringify(input)} }
  pi.on('session_start', applyVision)
  pi.on('before_agent_start', applyVision)
}\n`
}
