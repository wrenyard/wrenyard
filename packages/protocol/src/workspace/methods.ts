import type { RpcMethod } from '../common/methods.ts'
import type {
  WorkspaceDocCreateParams,
  WorkspaceDocCreateResult,
  WorkspaceDocDeleteParams,
  WorkspaceDocDeleteResult,
  WorkspaceDocEditParams,
  WorkspaceDocListParams,
  WorkspaceDocListResult,
  WorkspaceDocReadParams,
  WorkspaceDocReadResult,
  WorkspaceDocUpdateParams,
  WorkspaceDocUpdateResult,
} from './doc.ts'
import type {
  WorkspaceVcsCommitParams,
  WorkspaceVcsCommitResult,
  WorkspaceVcsDiffParams,
  WorkspaceVcsDiffResult,
  WorkspaceVcsPullParams,
  WorkspaceVcsPullResult,
  WorkspaceVcsPushParams,
  WorkspaceVcsPushResult,
  WorkspaceVcsStatusParams,
  WorkspaceVcsStatusResult,
} from './vcs.ts'
import type {
  WorkspaceSwitchParams,
  WorkspaceSwitchResult,
  WorkspaceSyncParams,
  WorkspaceSyncResult,
} from './types.ts'

export interface WorkspaceMethods {
  'workspace.doc.list': RpcMethod<WorkspaceDocListParams, WorkspaceDocListResult>
  'workspace.doc.read': RpcMethod<WorkspaceDocReadParams, WorkspaceDocReadResult>
  'workspace.doc.create': RpcMethod<WorkspaceDocCreateParams, WorkspaceDocCreateResult>
  'workspace.doc.update': RpcMethod<WorkspaceDocUpdateParams, WorkspaceDocUpdateResult>
  'workspace.doc.edit': RpcMethod<WorkspaceDocEditParams, WorkspaceDocUpdateResult>
  'workspace.doc.delete': RpcMethod<WorkspaceDocDeleteParams, WorkspaceDocDeleteResult>
  'workspace.vcs.status': RpcMethod<WorkspaceVcsStatusParams, WorkspaceVcsStatusResult>
  'workspace.vcs.diff': RpcMethod<WorkspaceVcsDiffParams, WorkspaceVcsDiffResult>
  'workspace.vcs.commit': RpcMethod<WorkspaceVcsCommitParams, WorkspaceVcsCommitResult>
  'workspace.vcs.push': RpcMethod<WorkspaceVcsPushParams, WorkspaceVcsPushResult>
  'workspace.vcs.pull': RpcMethod<WorkspaceVcsPullParams, WorkspaceVcsPullResult>
  'workspace.switch': RpcMethod<WorkspaceSwitchParams, WorkspaceSwitchResult>
  'workspace.sync': RpcMethod<WorkspaceSyncParams, WorkspaceSyncResult>
}
