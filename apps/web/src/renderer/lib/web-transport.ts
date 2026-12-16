import { transport } from './node-transport';
export { NodeOfflineError, transport, type NodeState, type Route } from './node-transport';
export { emit, listen } from './window-events';

/** Fetch one daemon path from the node that owns it: evidence and channel media from the ticket's or channel's node, the rest from the primary node. */
export function apiFetch(path: string, options: RequestInit = {}): Promise<Response> {
  return transport.fetch(path, options);
}

/** One RPC, routed to the node that owns the method's data (see `createNodeTransport`). */
export function webRpc<T>(method: string, params: object = {}, signal?: AbortSignal): Promise<T> {
  return transport.invoke<T>(method, params, signal);
}
