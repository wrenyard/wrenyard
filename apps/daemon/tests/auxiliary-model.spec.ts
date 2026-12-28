import { expect, it, vi } from 'vitest'
import { createCallRunner, createModelTransport, type SpanEventDraft } from '@wrenyard/ai'
import { resolveRoleModel } from '../lib/config/index.mts'

const primary = { model: 'model-b', reasoningEffort: 'low' } as const
const alternate = { model: 'model-a', reasoningEffort: 'high' } as const

function endpoint(primaryStatus = 200, partial = false) {
  const requestedModels: string[] = []
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const { model } = JSON.parse(String(init?.body))
    requestedModels.push(model)
    if (model === primary.model && primaryStatus !== 200) return new Response('Model request failed', { status: primaryStatus })
    const end = partial && model === primary.model ? '' : 'data: [DONE]\n\n'
    return new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' + end, { headers: { 'content-type': 'text/event-stream' } })
  }
  const url = 'https://example.test'
  const connection = { openaiChatBaseUrl: url, openaiResponsesBaseUrl: url, anthropicBaseUrl: url, token: 'test',
    models: [primary, alternate].map(({ model }) => ({ id: model, publicId: model, provider: 'wrenyard', displayName: model, protocols: ['openai_chat'] as const })) }
  const config = { models: { default: primary } }
  // Model slot settings without a fallback (user decision 2026-12-12): the default slot supplies one model.
  const selected = resolveRoleModel(config, 'default')
  const resolveAuxiliaryModel = () => selected
  const gateway = async () => connection
  const spans: SpanEventDraft[] = []
  const runner = createCallRunner({
    models: async () => connection.models, transport: createModelTransport({ gateway, fetch }), resolveAuxiliaryModel,
    selectAutomaticRoutes: () => [{ ...primary, provider: 'wrenyard' }],
    append: event => { spans.push(event) },
  })
  const messages = [{ role: 'user', content: 'hello' }] as const
  const run = (role = 'search', signal = new AbortController().signal, selection = { automatic: role === 'reason', autoSelected: false }) => runner.run({
    spanId: 'span-1', parent: 'action-1', role, messages, layers: {}, signal,
    reason: { ...primary, provider: 'wrenyard', ...selection },
  })
  return { run, requestedModels, spans }
}

it('sends the default slot model to the endpoint for auxiliary calls', async () => {
  const service = await endpoint()
  await service.run()
  expect(service.requestedModels).toEqual([primary.model])
})

it.each([503, 401])('reports a %s of the default slot model without asking the endpoint for another model', async status => {
  vi.useFakeTimers()
  try {
    const service = endpoint(status)
    for (const role of ['search', 'reason'] as const) {
      const rejected = expect(service.run(role)).rejects.toThrow()
      await vi.runAllTimersAsync()
      await rejected
      expect(service.requestedModels.length).toBeGreaterThan(0)
      expect(service.requestedModels.every(model => model === primary.model)).toBe(true)
    }
  } finally { vi.useRealTimers() }
})

it.each(['search', 'reason'])('preserves an invalid request for %s', async role => {
  const service = await endpoint(400)
  await expect(service.run(role)).rejects.toThrow()
  expect(service.requestedModels).toEqual([primary.model])
})

it.each(['search', 'reason'])('preserves partial output and cancellation for %s', async role => {
  const service = await endpoint(200, true)
  await expect(service.run(role)).rejects.toThrow()
  await expect(service.run(role, AbortSignal.abort())).rejects.toThrow()
  expect(service.requestedModels).toEqual([primary.model])
})
