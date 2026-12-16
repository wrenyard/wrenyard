import type { NodeState } from './node-transport';

/** Names are compared without regard to case or surrounding blanks: a ticket's `env` names its device that loosely. */
export const keyOf = (name: string) => name.trim().toLowerCase();

/**
 * The key of a node in every index of the Web: the `nodeId` its daemon publishes, or its name while its daemon is
 * too old to publish one. Such a node is known for this page only; no device is named like an identity.
 */
export function nodeKey(node: Pick<NodeState, 'nodeId' | 'name'>): string {
  return node.nodeId ?? keyOf(node.name);
}

/**
 * The node a ticket's `env` names. Two devices may share a name: the online one is taken, else the one seen most
 * recently.
 */
export function ownerByName<T extends Pick<NodeState, 'name' | 'online' | 'seenAt'>>(nodes: readonly T[], env: string): T | undefined {
  const named = nodes.filter(node => keyOf(node.name) === keyOf(env));
  return named.sort((a, b) => Number(b.online) - Number(a.online) || (b.seenAt ?? 0) - (a.seenAt ?? 0))[0];
}
