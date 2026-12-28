import type { RpcMethod } from '../common/methods.ts'
import type {
  PipelineListParams,
  PipelineListResult,
  PipelineLogsParams,
  PipelineLogsResult,
  PipelineRunsParams,
  PipelineRunsResult,
  PipelineStopParams,
  PipelineStopResult,
  PipelineToggleParams,
  PipelineToggleResult,
  PipelineTriggerParams,
  PipelineTriggerResult,
} from './types.ts'

export interface PipelineMethods {
  'pipeline.list': RpcMethod<PipelineListParams, PipelineListResult>
  'pipeline.runs': RpcMethod<PipelineRunsParams, PipelineRunsResult>
  'pipeline.logs': RpcMethod<PipelineLogsParams, PipelineLogsResult>
  'pipeline.trigger': RpcMethod<PipelineTriggerParams, PipelineTriggerResult>
  'pipeline.stop': RpcMethod<PipelineStopParams, PipelineStopResult>
  'pipeline.toggle': RpcMethod<PipelineToggleParams, PipelineToggleResult>
}
