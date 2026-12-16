/** How much of the workspace a read covers: the projects registered on this device, or every project in the workspace. */
export const READ_SCOPES = ['host', 'workspace'] as const
export type ReadScope = typeof READ_SCOPES[number]
