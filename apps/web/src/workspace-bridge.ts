import type { UpdateStatusParams, UpdateStatusResult } from '@wrenyard/protocol/daemon';
import type { ChannelMethods } from '@wrenyard/protocol/channel';
import type { ModelSettingsMethods } from '@wrenyard/protocol';
import type { PipelineMethods } from '@wrenyard/protocol/pipeline';
import type { ProjectMethods } from '@wrenyard/protocol/project';
import type { TicketParams, TicketQueueRow, TicketResults, TicketSessionParams, TicketSessionResults, TicketSummaryResult, WorkspaceMethods } from '@wrenyard/protocol/workspace';

// Only wire types cross the application boundary. The daemon owns validation and execution.
type SharedMethods = ChannelMethods & ModelSettingsMethods & PipelineMethods & Pick<WorkspaceMethods, 'workspace.doc.list'> & Pick<ProjectMethods, 'project.catalog' | 'project.deliverySettings'>;
type Params = TicketParams & TicketSessionParams & {
  [M in Exclude<keyof SharedMethods, keyof ModelSettingsMethods>]: SharedMethods[M]['params']
} & {
  'update.status': UpdateStatusParams;
  // The Web transport consumes the node key before sending the daemon RPC.
  'config.models.get': ModelSettingsMethods['config.models.get']['params'] & { nodeKey?: string };
  'config.models.set': ModelSettingsMethods['config.models.set']['params'] & { nodeKey?: string };
};
type Results = Omit<TicketResults, 'ticket.summaries'> & { 'ticket.summaries': TicketQueueRow[] } & TicketSessionResults & { 'update.status': UpdateStatusResult } & { [M in keyof SharedMethods]: SharedMethods[M]['result'] };

export const WORKSPACE_METHODS = [
  'config.models.get', 'config.models.set', 'project.catalog', 'project.deliverySettings', 'workspace.doc.list',
  'channel.create', 'channel.list', 'channel.get', 'channel.update', 'channel.read.mark',
  'channel.attachment.upload', 'channel.message.post', 'channel.message.list', 'channel.thread.reply', 'channel.thread.list',
  'channel.card.post', 'channel.card.action',
  'ticket.tree', 'ticket.botReply', 'ticket.start', 'ticket.close', 'ticket.list', 'ticket.summaries', 'ticket.get', 'ticket.attachments.list', 'ticket.attachments.view', 'ticket.create', 'ticket.comment', 'ticket.update', 'ticket.transition', 'ticket.reopen', 'ticket.deliver', 'ticket.rework',
  'ticket.runtime.get', 'ticket.ci.log', 'ticket.file.read', 'ticket.changes', 'ticket.diff', 'ticket.attachment.upload', 'router.status', 'ticket.activity', 'ticket.activity.markRead', 'update.status',
  'ticket.chat.list', 'ticket.chat.send',
  'ticket.session.start', 'ticket.session.send', 'ticket.session.list', 'ticket.session.events', 'ticket.session.interrupt',
  'pipeline.list', 'pipeline.runs', 'pipeline.logs', 'pipeline.trigger', 'pipeline.stop', 'pipeline.toggle',
] as const satisfies readonly (keyof Params & keyof Results)[];

export type WorkspaceMethod = typeof WORKSPACE_METHODS[number];
export type WorkspaceResult<M extends WorkspaceMethod> = Results[M];
type Arguments<M extends WorkspaceMethod> = {} extends Params[M] ? [params?: Params[M]] : [params: Params[M]];

type InvokeResult<M extends WorkspaceMethod> = Results[M] | (M extends 'ticket.summaries' ? TicketSummaryResult : never);

export function createWorkspaceBridge(invoke: <M extends WorkspaceMethod>(method: M, params?: Params[M], signal?: AbortSignal) => Promise<InvokeResult<M>>) {
  const read = <M extends WorkspaceMethod>(method: M, params: Params[M] | undefined, signal?: AbortSignal) =>
    signal ? invoke(method, params, signal) : invoke(method, params);
  const bind = <M extends WorkspaceMethod>(method: M) => (...[params]: Arguments<M>) => invoke(method, params);
  // `ticket.activity.markRead` nests under `ticket.activity` on the wire, so the list function also carries the mark.
  const activity = Object.assign(bind('ticket.activity'), { markRead: bind('ticket.activity.markRead') });
  return {
    config: { models: {
      get: bind('config.models.get'), set: bind('config.models.set'),
    } },
    workspace: { doc: { list: bind('workspace.doc.list') } },
    project: { catalog: bind('project.catalog'), deliverySettings: bind('project.deliverySettings') },
    channel: {
      create: bind('channel.create'), list: (params?: Params['channel.list'], signal?: AbortSignal) => read('channel.list', params, signal),
      get: bind('channel.get'), update: bind('channel.update'),
      read: { mark: bind('channel.read.mark') },
      attachment: { upload: bind('channel.attachment.upload') },
      message: { post: bind('channel.message.post'), list: bind('channel.message.list') },
      thread: { reply: bind('channel.thread.reply'), list: bind('channel.thread.list') },
      card: { post: bind('channel.card.post'), action: bind('channel.card.action') },
    },
    ticket: {
      tree: bind('ticket.tree'), botReply: bind('ticket.botReply'), start: bind('ticket.start'), close: bind('ticket.close'),
      activity,
      list: (params?: Params['ticket.list'], signal?: AbortSignal) => read('ticket.list', params, signal),
      summaries: async (params?: Omit<Params['ticket.summaries'], 'revision' | 'ownerOnly'>, signal?: AbortSignal) => {
        const result = await read('ticket.summaries', params, signal);
        return Array.isArray(result) ? result : result.rows ?? [];
      },
      get: (params: Params['ticket.get'], signal?: AbortSignal) => read('ticket.get', params, signal),
      attachments: {
        list: (params: Params['ticket.attachments.list'], signal?: AbortSignal) => read('ticket.attachments.list', params, signal),
        view: bind('ticket.attachments.view'),
      },
      create: bind('ticket.create'), comment: bind('ticket.comment'), update: bind('ticket.update'),
      transition: bind('ticket.transition'), reopen: bind('ticket.reopen'), deliver: bind('ticket.deliver'), rework: bind('ticket.rework'), runtime: { get: bind('ticket.runtime.get') },
      ci: { log: bind('ticket.ci.log') }, file: { read: bind('ticket.file.read') },
      changes: (params: Params['ticket.changes'], signal?: AbortSignal) => read('ticket.changes', params, signal),
      diff: (params: Params['ticket.diff'], signal?: AbortSignal) => read('ticket.diff', params, signal),
      chat: { list: bind('ticket.chat.list'), send: bind('ticket.chat.send') },
      attachment: { upload: bind('ticket.attachment.upload') },
      session: {
        start: bind('ticket.session.start'), send: bind('ticket.session.send'), list: bind('ticket.session.list'),
        events: bind('ticket.session.events'), interrupt: bind('ticket.session.interrupt'),
      },
    },
    router: { status: bind('router.status') },
    update: { status: bind('update.status') },
    pipeline: {
      list: (params?: Params['pipeline.list'], signal?: AbortSignal) => read('pipeline.list', params, signal),
      runs: (params?: Params['pipeline.runs'], signal?: AbortSignal) => read('pipeline.runs', params, signal),
      logs: (params: Params['pipeline.logs'], signal?: AbortSignal) => read('pipeline.logs', params, signal),
      trigger: bind('pipeline.trigger'),
      stop: bind('pipeline.stop'),
      toggle: bind('pipeline.toggle'),
    },
  };
}

export type WorkspaceBridge = ReturnType<typeof createWorkspaceBridge>;
