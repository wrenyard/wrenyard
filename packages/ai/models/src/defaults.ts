export const DEFAULT_AGENT_CLIENT = 'pi'
export const DEFAULT_ENDPOINT_URL = 'http://127.0.0.1:3425/v1'
export const DEFAULT_ENDPOINT_TOKEN = 'wrenyard-local'
export const DEFAULT_REASONING_EFFORT = 'medium'
export const ROLE_DEFAULT_REASONING_EFFORT = {
  default: 'medium', worker: 'medium', reviewer: 'high', planner: 'high', bots: 'medium',
} as const
