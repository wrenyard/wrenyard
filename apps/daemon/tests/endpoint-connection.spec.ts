import { expect, it } from 'vitest'

import { endpointConnection } from '../lib/daemon/services/endpoint-connection.mts'

// Source: docs/specs/2026-11-05-standard-protocol-access.md (R5, approved case).
it('uses the configured endpoint as a chat connection', async () => {
  const fetch = async (url: string) =>
    url === 'https://models.example/api/v4/models'
      ? Response.json({ data: [{ id: 'any-model' }] })
      : new Response(null, { status: 404 })

  const connection = await endpointConnection(
    { url: 'https://models.example/api/v4', token: 'test-key' },
    fetch,
  )

  expect(connection).toMatchObject({
    openaiChatBaseUrl: 'https://models.example/api/v4',
    token: 'test-key',
    models: [{ publicId: 'any-model', protocols: ['openai_chat'] }],
  })
})

it('preserves the native protocol hint while sessions use chat', async () => {
  const connection = await endpointConnection({ url: 'https://endpoint.example/v1', token: 'test' }, async () => Response.json({ data: [
    { id: 'group/model:large', native_endpoints: ['/v1/responses'], context_window: 900_000, max_output_tokens: 64_000, input_modalities: ['text', 'image'] },
    { id: 'codex/chat', native_endpoints: ['/v1/chat/completions'] },
  ] }))
  const [responses] = connection.models
  expect(responses).toMatchObject({ protocols: ['openai_chat'], nativeEndpoints: ['/v1/responses'] })
})
