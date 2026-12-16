import type { MessageOrigin } from '@wrenyard/protocol/common'

const label = { type: 'string', pattern: '\\S' } as const
export const messageOriginSchema = {
  anyOf: [
    { type: 'object', required: ['source'], additionalProperties: false, properties: { source: { const: 'ui' } } },
    { type: 'object', required: ['source', 'device'], additionalProperties: false, properties: { source: { const: 'cli' }, device: label } },
    { type: 'object', required: ['source', 'connector'], additionalProperties: false, properties: { source: { const: 'connector' }, connector: label } },
  ],
} as const

/** Recover a stored origin without dropping the message if the metadata is missing or invalid. */
export function readOrigin(value: unknown): MessageOrigin | undefined {
  if (!value || typeof value !== 'object' || !('source' in value)) return
  const { source } = value
  if (source === 'ui') return { source }
  if (source === 'cli' && 'device' in value && typeof value.device === 'string' && value.device.trim()) return { source, device: value.device }
  if (source === 'connector' && 'connector' in value && typeof value.connector === 'string' && value.connector.trim()) return { source, connector: value.connector }
}
