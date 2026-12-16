import { formatRelativeUpdated } from './format';
import { ownerByName } from './node-identity';
import type { NodeState } from './node-transport';

/**
 * The one notice for everything that needs the device an execution ticket belongs to: the controls, live reads and
 * media that are greyed out while that device is offline, and every request it refuses.
 */
export const DEVICE_OFFLINE_NOTICE = '该设备当前离线，恢复连接后可查看实时内容或操作';

const EXECUTION_TYPES = new Set(['task', 'bug', 'subtask']);

/** An execution ticket whose owning device is offline: that device as the Web knows it, and when the ticket was last synced. */
export interface OfflineOwner { device: string; updatedAt?: string }
export interface OwnedTicket { type: string; env?: string | null; status?: string; updated_at?: string }
/** What the Web knows about the devices: the node list, and whether a probe round has finished in this document. */
export interface Devices { nodes: readonly NodeState[]; settled: boolean }

/** No device has been probed: nothing can be called offline. */
export const NO_DEVICES: Devices = { nodes: [], settled: false };

/**
 * Only unfinished execution tickets depend on their owning device. After the first probe round, a missing device
 * counts as offline because it may have aged out of the list. An empty list gives us no basis for that decision.
 */
export function offlineOwner(ticket: OwnedTicket | undefined, devices: Devices): OfflineOwner | undefined {
  if (!devices.settled || !ticket || !EXECUTION_TYPES.has(ticket.type)) return undefined;
  if (ticket.status === 'done' || ticket.status === 'cancelled') return undefined;
  const env = ticket.env;
  if (typeof env !== 'string' || !env.trim()) return undefined;
  if (devices.nodes.length === 0) return undefined;
  const owner = ownerByName(devices.nodes, env);
  return owner?.online ? undefined : { device: owner?.name ?? env, updatedAt: ticket.updated_at };
}

/** `B 离线 · 上次同步 30 分钟前`: the device, and when the workspace last synced the ticket. */
export function offlineOwnerLabel(owner: OfflineOwner, now: number): string {
  return `${owner.device} 离线 · 上次同步 ${owner.updatedAt ? formatRelativeUpdated(owner.updatedAt, now) : '时间未知'}`;
}

/** `30 分钟前` or `离线`: compact offline label for narrow tree rows. */
export function offlineOwnerShortLabel(owner: OfflineOwner, now: number): string {
  return owner.updatedAt ? formatRelativeUpdated(owner.updatedAt, now) : '离线';
}

/** Whether a failed request was refused because the device that owns its ticket or channel is offline. */
export function isNodeOffline(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return name === 'NodeOfflineError' || code === 'NODE_OFFLINE';
}

/**
 * What a failed request shows. An offline device shows its notice alone, never next to a raw HTTP or RPC error;
 * any other failure shows `prefix` and its own message.
 */
export function requestFailure(error: unknown, prefix = ''): string {
  if (isNodeOffline(error)) return DEVICE_OFFLINE_NOTICE;
  return `${prefix}${error instanceof Error ? error.message : String(error)}`;
}
