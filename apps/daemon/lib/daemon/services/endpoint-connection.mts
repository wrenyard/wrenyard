import type { GatewayConnection, GatewayModel } from '@wrenyard/ai-protocol'
import {
  fetchEndpointModels,
  type EndpointConfig,
  type EndpointFetch,
  type NormalizedModelMetadata,
} from './endpoint-models.mts'

export type { EndpointConfig, EndpointFetch } from './endpoint-models.mts'

/** Synthetic provider identity for endpoint models without a `/` prefix. */
const ENDPOINT_PROVIDER = 'wrenyard'

function chatConnectionModel(model: NormalizedModelMetadata): GatewayModel {
  const separator = model.id.lastIndexOf('/')
  const provider = separator > 0 ? model.id.slice(0, separator) : ENDPOINT_PROVIDER
  const id = separator > 0 ? model.id.slice(separator + 1) : model.id
  return {
    id,
    // The endpoint's own spelling is the public identity the transport sends.
    publicId: model.id,
    provider,
    protocols: ['openai_chat'],
    displayName: model.displayName,
    ...(model.nativeEndpoints === undefined ? {} : { nativeEndpoints: model.nativeEndpoints }),
    contextWindow: model.contextWindow ?? model.maxInputTokens,
    maxInputTokens: model.maxInputTokens,
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
    // The connection contract always carries a ladder; an unknown one is empty.
    reasoningEfforts: model.reasoningEfforts ?? [],
    inputModalities: model.inputModalities,
    capabilities: model.inputModalities.filter((input): input is 'text' | 'image' => input === 'text' || input === 'image'),
  }
}

/**
 * Build the daemon connection from one configured standard endpoint. The
 * complete Chat Base URL is used verbatim, the model list is read from its
 * `${url}/models` child and normalized by `parseModelList`, and every model is
 * advertised over the Chat protocol only. The other base-URL fields keep the
 * shared connection shape while no model selects those protocols.
 */
export async function endpointConnection(
  endpoint: EndpointConfig,
  fetch: EndpointFetch = globalThis.fetch,
): Promise<GatewayConnection> {
  const baseUrl = endpoint.url.replace(/\/+$/, '')
  const models = (await fetchEndpointModels(endpoint, fetch)).map(chatConnectionModel)
  return {
    openaiChatBaseUrl: baseUrl,
    openaiResponsesBaseUrl: baseUrl,
    anthropicBaseUrl: baseUrl,
    token: endpoint.token,
    models,
  }
}

export type EndpointMetadataLookup = (endpoint: EndpointConfig, id: string) => Promise<GatewayModel | undefined>

/** Share discovery between sessions, worker planning and connection reads. */
export function createEndpointDirectory() {
  let cached: { endpoint: EndpointConfig; result: Promise<GatewayConnection> } | undefined
  function connection(endpoint: EndpointConfig) {
    if (cached?.endpoint.url === endpoint.url && cached.endpoint.token === endpoint.token) return cached.result
    const result = endpointConnection(endpoint).catch(error => {
      if (cached?.result === result) cached = undefined
      throw error
    })
    cached = { endpoint, result }
    return result
  }
  async function metadata(endpoint: EndpointConfig, id: string) {
    try { return (await connection(endpoint)).models.find(model => model.publicId === id) }
    catch { return undefined }
  }
  return { connection, metadata }
}
