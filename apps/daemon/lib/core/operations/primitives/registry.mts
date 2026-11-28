import type { PrimitiveSet } from '../../../types.mts'
import { agent } from './agent.mts'
import { shell } from './shell.mts'
import type {
  RuntimePrimitiveImplementations,
} from './types.mts'

export const defaultRuntimePrimitives = {
  agent,
  shell,
} satisfies RuntimePrimitiveImplementations



export function createPrimitiveSet(
  overrides: Partial<PrimitiveSet> = {},
): PrimitiveSet {
  return {
    agent: overrides.agent ?? defaultRuntimePrimitives.agent,
    shell: overrides.shell ?? defaultRuntimePrimitives.shell,
    checkpoint: overrides.checkpoint ?? defaultCheckpoint,
  }
}

async function defaultCheckpoint(): Promise<Record<string, unknown>> {
  throw new Error('checkpoint is only available inside a running taskgraph')
}
