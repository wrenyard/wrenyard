import { queryOptions } from '@tanstack/react-query';
import type { WorkspaceBridge } from '../../../workspace-bridge';

export function pipelineListKey(generation: number) {
  return ['workspace', generation, 'pipelines'] as const;
}

export function pipelineRunsKey(generation: number, project: string, pipelineId: string) {
  return ['workspace', generation, 'pipeline-runs', project, pipelineId] as const;
}

export function pipelineListQuery(pipeline: WorkspaceBridge['pipeline'], generation: number) {
  return queryOptions({
    queryKey: pipelineListKey(generation),
    queryFn: ({ signal }) => pipeline.list({ includeDisabled: true }, signal),
    refetchInterval: 30_000,
  });
}

export function pipelineRunsQuery(
  pipeline: WorkspaceBridge['pipeline'],
  generation: number,
  project: string,
  pipelineId: string,
  limit = 30,
) {
  return queryOptions({
    queryKey: pipelineRunsKey(generation, project, pipelineId),
    queryFn: ({ signal }) => pipeline.runs({ project, pipelineId, limit }, signal),
    refetchInterval: 30_000,
  });
}
