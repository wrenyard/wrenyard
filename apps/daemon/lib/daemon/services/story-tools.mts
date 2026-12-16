import { TICKET_CREATION_STATUSES } from '@wrenyard/protocol/common'
import type { ToolSpec } from '@wrenyard/ai/transport'
import type { TicketBoard } from '../../core/ticket/store.mts'
import { TicketError } from '../../core/ticket/types.mts'
import { parseMethodParams } from '../../protocol/validate.mts'

const text = { type: 'string' }
export const storyTaskTools: ToolSpec[] = [
  { name: 'story_task_create', description: 'Create a todo task or subtask under this Story or one of its tasks.',
    parameters: { type: 'object', properties: { type: { enum: ['task', 'subtask'] }, title: text, description: text, parent: text, status: { enum: TICKET_CREATION_STATUSES } }, required: ['type', 'title'], additionalProperties: false } },
  { name: 'story_task_update', description: 'Edit the title, description or execution status of a task in this Story.',
    parameters: { type: 'object', properties: { key: text, title: text, description: text, status: { enum: ['todo', 'in_progress', 'done'] } }, required: ['key'], additionalProperties: false } },
]


export function editStoryTask(board: TicketBoard, actor: string, name: string, args: Record<string, unknown>) {
  const forbidden = () => new TicketError('forbidden_actor', 'This Story Bot can only create and update tasks within its active Story.')
  const story = board.view(actor.slice('story-bot:'.length))
  const spec = storyTaskTools.find(tool => tool.name === name)
  if (story.type !== 'story' || story.status !== 'in_progress' || !spec || Object.keys(args).some(key => !Object.hasOwn(spec.parameters.properties ?? {}, key))) throw forbidden()
  if (name === 'story_task_create') {
    if (args.type !== 'task' && args.type !== 'subtask') throw forbidden()
    const input = parseMethodParams('ticket.create', { ...args, parent: args.parent ?? story.key, project: story.project, labels: story.labels, reporter: actor })
    const parent = board.view(input.parent!)
    if (parent.key !== story.key && parent.story_key !== story.key) throw forbidden()
    return board.create(input)
  }
  const { status, ...fields } = args
  const patch = parseMethodParams('ticket.update', fields)
  const child = board.view(patch.key)
  if (child.story_key !== story.key || (status !== undefined && !['todo', 'in_progress', 'done'].includes(String(status)))) throw forbidden()
  let task = board.update(child.key, patch, actor)
  if (status !== undefined && status !== child.status) {
    if (!(child.status === 'todo' && status === 'in_progress') && !(child.status === 'in_progress' && (status === 'done' || status === 'todo'))) throw forbidden()
    task = board.move(child.key, status, actor)
  }
  return task
}
