import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { text } from 'node:stream/consumers'
import { afterEach, expect, it } from 'vitest'
import { createCallRunner, createModelTransport, type SpanEventDraft } from '@wrenyard/ai'
import { resolveRoleModel } from '../lib/config/index.mts'
import { endpointConnection } from '../lib/daemon/services/endpoint-connection.mts'

const primary = { model: 'model-b', reasoningEffort: 'low' } as const
const alternate = { model: 'model-a', reasoningEffort: 'high' } as const
const servers = new Set<ReturnType<typeof createServer>>()
afterEach(async () => {
  for (const server of servers) {
    await new Promise<void>(resolve => server.close(() => resolve()))
    servers.delete(server)
  }
})

async function endpoint(primaryStatus = 200, partial = false) {
  const requestedModels: string[] = []
  const server = createServer(async (request, response) => {
    if (request.url === '/models') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ data: [primary, alternate].map(route => ({ id: route.model })) }))
      return
    }
    const { model } = JSON.parse(await text(request))
    requestedModels.push(model)
    if (model === primary.model && primaryStatus !== 200) {
      response.writeHead(primaryStatus).end('Model request failed')
      return
    }
    response.setHeader('content-type', 'text/event-stream')
    response.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n')
    response.end(partial && model === primary.model ? '' : 'data: [DONE]\n\n')
  })
  servers.add(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const connection = await endpointConnection({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'test' })
  const config = { models: { default: primary } }
  // Model slot settings without a fallback (user decision 2026-12-12): the default slot supplies one model.
  const selected = resolveRoleModel(config, 'default')
  const resolveAuxiliaryModel = () => selected
  const gateway = async () => connection
  const spans: SpanEventDraft[] = []
  const runner = createCallRunner({
    models: async () => connection.models, transport: createModelTransport({ gateway }), resolveAuxiliaryModel,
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
  const service = await endpoint(status)
  for (const role of ['search', 'reason'] as const) {
    await expect(service.run(role)).rejects.toThrow()
    expect(service.requestedModels.length).toBeGreaterThan(0)
    expect(service.requestedModels.every(model => model === primary.model)).toBe(true)
  }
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
