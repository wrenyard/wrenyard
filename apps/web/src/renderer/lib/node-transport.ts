import { readEventStream } from '../../event-stream';
import { isExactHttpsOrigin, isNodeId, MESH_DIRECTORY_MAX_AGE_MS, type MeshHealth, type MeshHealthNode } from '@wrenyard/protocol/mesh';
import type { ActivityReadState, DaemonStatusResult } from '@wrenyard/protocol/daemon';
import type {
  AgentBotRuntimeNode,
  AgentBotSummary,
  AgentGetResult,
  AgentListResult,
  ConnectorListResult,
  ConnectorRecord,
  ConnectorSaveResult,
  ConnectorSetEnabledResult,
} from '@wrenyard/protocol/agent';
import { matchesTicketSearch, needsTicketAttention, ticketQueueRow, type TicketFilter, type TicketQueueRow, type TicketSummaryFilter, type TicketSummaryResult, type TicketView, type WorkspaceVcsStatusResult } from '@wrenyard/protocol/workspace';
import type { ChannelMessage } from '@wrenyard/protocol/channel';
import type { PipelineListResult, PipelineRunsResult, PipelineSummary, PipelineToggleResult, PipelineTriggerResult } from '@wrenyard/protocol/pipeline';
import { ListSnapshots, type ListNotice } from './list-snapshots';
import { currentTicketData, statusesWithRetired } from './legacy-ticket-status';
import { detailWithReceipt, matchesTicket, mergeMessages, optimisticTicket, patchTree, receiptWins, ticketOrder, ticketSummary, type TicketReceipt } from './workspace-writes';
import type { WorkspaceResult } from '../../workspace-bridge';
import { hostedApiBase, isLoopback, LOCAL_NODE_URL, pageLocation, pageOrigin, profileKey, readProfiles } from './connection-profiles';
import { keyOf, nodeKey, ownerByName } from './node-identity';
import { ALL_UNREAD, mergeReadState, parseReadState, READ_STATE_EVENT, readStateIsBehind, savedReadState, saveReadState } from './activity-read-state';
import { emit } from './window-events';
import { DEVICE_OFFLINE_NOTICE } from './offline-owner';

/** How the Web reaches a node, in the order it prefers them. */
export type Route = 'local' | 'lan' | 'direct' | 'mesh';
const routePriority: Record<Route, number> = { local: 0, lan: 1, direct: 2, mesh: 3 };

function credentialsFor(route: Route): RequestCredentials {
  return route === 'local' || route === 'lan' ? 'omit' : 'include';
}

/** A request named a node that is offline. The interface shows the device-offline notice for it, never a raw error. */
export class NodeOfflineError extends Error {
  readonly name = 'NodeOfflineError';
  readonly code = 'NODE_OFFLINE';
  constructor(readonly node: string) { super(DEVICE_OFFLINE_NOTICE); }
}

export interface NodeState {
  /** The stable identity of the device. Absent while its daemon is too old to publish one, so the node is known by name for this page only. */
  nodeId?: string;
  name: string;
  online: boolean;
  /** Health probes still pass, but the active route failed to return an RPC response. */
  rpcUnreachable?: boolean;
  /** The route in use; absent while the node is offline. */
  route?: Route;
  base?: string;
  version?: string;
  latencyMs?: number;
  /** When the node last answered a probe. */
  seenAt?: number;
  /** The node is the device this browser runs on. */
  isSelf: boolean;
}

/** The peer registry every node publishes on `/api/health`; absent while no reachable node registered peers. */
export interface NodeRegistry { peers: { name: string; tunnel?: string }[]; relay: { enabled: boolean; url?: string } }

/** Where a request goes: the base address of one node's route and the credentials that route needs. */
export interface Target { name: string; base: string; route: Route; token: string; legacyRelay?: boolean }
/** One base address a node may be reached through. `rank` orders candidates of the same route. */
interface Candidate extends Omit<Target, 'name'> { rank: number; expectedNodeId?: string; expectedName?: string }
/** A base that answered and named its node. */
interface Hit { candidate: Candidate; ok: true; name: string; nodeId?: string; version?: string; latencyMs: number; registry?: NodeRegistry; mesh?: MeshHealth }
type Probe = { candidate: Candidate; ok: false; identityMismatch?: boolean } | Hit;
/** What this browser remembers of a device between page loads, by `nodeId`: its name, how it was last reached and when it was last seen. */
interface CachedNode { name: string; route?: Route; base?: string; version?: string; publicUrl?: string; seenAt: number }
interface TicketRef {
  type: string; project?: string | null; env?: string | null; status?: string; owner?: string; read?: number;
  planners?: { sessionId: string; env: string; active: boolean }[];
}

type TicketRow = WorkspaceResult<'ticket.list'>[number];
type TicketDetail = WorkspaceResult<'ticket.get'>;
type ChannelList = WorkspaceResult<'channel.list'>;
type TicketTree = WorkspaceResult<'ticket.tree'>;
type ChannelRecord = ChannelList['channels'][number];
type ListSource = { key: string; node?: NodeState; target: Target };
type WorkspaceIdentity = { path?: string; trackingBranch?: string };
type WorkspaceBinding = { identity?: WorkspaceIdentity; group: number };
export type ListPublication = { generation: number; kind: 'tickets'; data: TicketRow[]; notices: ListNotice[] } |
  { generation: number; kind: 'ticket-summaries'; filter: TicketSummaryFilter; data: TicketQueueRow[]; notices: ListNotice[] } |
  { generation: number; kind: 'channels'; data: ChannelList; notices: ListNotice[] };
export type WritePublication = { generation: number; ticket: TicketView; created: boolean } |
  { generation: number; message: ChannelMessage };
type Activity = WorkspaceResult<'ticket.activity'>;
type ActivityItem = Activity['items'][number];
type Catalog = WorkspaceResult<'project.catalog'>;
type Params = Record<string, unknown>;
type SummarySource = { revision: string; ownerOnly: boolean; rows: Map<string, TicketQueueRow> };
type SummaryCache = { filter: TicketSummaryFilter; snapshots: ListSnapshots<SummarySource>; owners: Map<string, string>; request?: symbol };
const summaryCacheLimit = 32;
const defaultSummaryScope = JSON.stringify([]);

/** The devices this browser remembers, keyed by `nodeId`. */
export const meshNodesCacheKey = 'wrenyard.mesh.nodes';
/** Caches of Web Apps that knew a device by its name. They are deleted at startup, so the ghost devices they held vanish. */
const retiredCacheKeys = ['wrenyard.nodes.registry', 'wrenyard.nodes.routes', 'wrenyard.devices.names'];
/** How long a probe waits for an answer: the loopback daemon fails fast, a tunnel or relay may be far away. */
const localProbeTimeoutMs = 800;
const lanProbeTimeoutMs = 2000;
const remoteProbeTimeoutMs = 5000;
const probeIntervalMs = 30_000;
const reprobeIntervalMs = 5_000;
/** An online node that stayed silent is asked again this long after the round; a second silent round in a row takes it offline. */
const confirmAfterMs = 3_000;
const offlineAfterSilentRounds = 2;
const listTimeoutMs = 5000;
const streamRetryMs = 3000;
const EXECUTION_TYPES = new Set(['task', 'bug', 'subtask']);
const PLANNING_TYPES = new Set(['epic', 'story']);
/** Reads and writes of one node's live state: an execution ticket's owner, or the node that listed a channel. */
const OWNER_METHODS = new Set([
  'ticket.runtime.get', 'ticket.ci.log', 'ticket.file.read', 'ticket.attachments.view', 'ticket.changes', 'ticket.diff', 'ticket.session.start', 'ticket.session.send', 'ticket.session.list', 'ticket.session.events',
  'ticket.session.interrupt', 'ticket.chat.list', 'ticket.chat.send', 'ticket.start', 'ticket.close', 'ticket.botReply', 'ticket.deliver', 'ticket.rework', 'ticket.reopen', 'ticket.transition',
  'ticket.update', 'ticket.comment',
]);
const CHANNEL_METHOD = /^channel\.(get$|update$|message\.|thread\.|card\.|read\.|attachment\.)/;
const evidencePath = /^\/api\/evidence\/([A-Z][A-Z0-9]+-\d+)\//;
const channelMediaPath = /^\/api\/channel-media\/([A-Za-z0-9_-]{1,64})\//;
const bounceKey = 'wrenyard.tunnel.auth.bounce';
const bounceCooldownMs = 30_000;

const routeSignatureOf = (list: NodeState[]) => list.map(node => `${nodeKey(node)}|${node.name}|${node.online}|${node.route ?? ''}|${node.base ?? ''}`).join('\n');

function readCache<T>(key: string): T | undefined {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? undefined } catch { return undefined; }
}
function writeCache(key: string, value: unknown) {
  try { if (value === undefined) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(value)) } catch { /* The cache is optional. */ }
}
function isRegistry(value: unknown): value is NodeRegistry {
  const registry = value as NodeRegistry | undefined;
  return !!registry && Array.isArray(registry.peers) && registry.peers.every(peer => !!peer && typeof peer.name === 'string' && peer.name.trim() !== '');
}
/** The devices a node lists in its directory, each with an identity, a name and how long ago the node saw it; an entry without them is dropped. */
function meshOf(value: unknown): MeshHealth | undefined {
  const nodes = (value as { nodes?: unknown } | null | undefined)?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  const entries = nodes.flatMap((value: unknown): MeshHealthNode[] => {
    const entry = value as Partial<MeshHealthNode> | null;
    if (!isNodeId(entry?.nodeId) || typeof entry.envName !== 'string' || !entry.envName || typeof entry.version !== 'string') return [];
    if (typeof entry.ageMs !== 'number' || !Number.isFinite(entry.ageMs) || entry.ageMs < 0) return [];
    return [{ nodeId: entry.nodeId, envName: entry.envName, version: entry.version, ageMs: entry.ageMs,
      publicUrl: isExactHttpsOrigin(entry.publicUrl) ? entry.publicUrl : undefined,
      reach: entry.reach === 'lan' || entry.reach === 'mesh' ? entry.reach : undefined }];
  });
  return { nodes: entries };
}
function isCachedNode(nodeId: string, value: unknown): value is CachedNode {
  const cached = value as Partial<CachedNode> | null;
  return isNodeId(nodeId) && !!cached && typeof cached.name === 'string' && cached.name !== '' && typeof cached.seenAt === 'number' && Number.isFinite(cached.seenAt);
}
function executionTicket(ticket: TicketRef) { return EXECUTION_TYPES.has(ticket.type) && typeof ticket.env === 'string' && ticket.env !== ''; }

/**
 * The Web connection layer: it finds every node it may reach, keeps each node on its best route
 * (`local → lan → direct → mesh`), and sends every request to the node that owns the data. A node is keyed by the
 * `nodeId` its daemon publishes and shows its newest name; a daemon too old to publish one is known by name for
 * this page only. Upper layers only call `invoke`, `fetch` and `events`.
 */
export function createNodeTransport() {
  const page = pageLocation();
  let registry: NodeRegistry | undefined;
  let meshEnabled = false;
  for (const key of retiredCacheKeys) writeCache(key, undefined);
  const saved = readCache<Record<string, CachedNode>>(meshNodesCacheKey) ?? {};
  const cache: Record<string, CachedNode> = {};
  for (const [nodeId, cached] of Object.entries(saved)) if (isCachedNode(nodeId, cached)) cache[nodeId] = cached;
  forgetUnseen(Date.now());
  if (Object.keys(cache).length !== Object.keys(saved).length) writeCache(meshNodesCacheKey, cache);
  const targets = new Map<string, Target>();
  const rpcStatus = new WeakMap<Target, { read: number; unreachable: boolean }>();
  let nodes: NodeState[] = [];
  // The devices of the cache are listed offline, with their last name, version and time, until the first round settles.
  nodes = orderedNodes(new Map(), new Map(), Date.now());
  /** Whether a probe round finished in this document; until then no device is known to be online or offline. */
  let settled = false;
  /** Which nodes are online over which route; a change invalidates every list. */
  let routeSignature = routeSignatureOf(nodes);
  /** Projects registered on each node's own host, from its workspace-scope catalog. */
  const hostProjects = new Map<string, Set<string>>();
  const catalogLoads = new Map<string, Promise<void>>();
  const tickets = new Map<string, TicketRef>();
  const ticketLookups = new Map<string, Promise<TicketRef>>();
  const todoNodes = new Map<string, string>();
  const pipelines = new Map<string, { env: string; owner?: string }>();
  const pipelineRuns = new Map<string, { project: string; pipelineId: string; env: string; owner?: string }>();
  const connectorOwners = new Map<string, string>();
  const botOwners = new Map<string, string>();
  const channels = new Map<string, string>();
  const removedChannels = new Map<string, string>();
  const ticketLists = new Map<string, ListSnapshots<TicketRow[]>>();
  const seenOwnerTickets = new WeakMap<ListSnapshots<TicketRow[]>, Map<string, string>>();
  const channelLists = new Map<boolean, ListSnapshots<ChannelList>>();
  const details = new Map<string, { read: number; source: string; view?: TicketDetail; error?: unknown }>();
  const channelFeeds = new Map<string, ListSnapshots<WorkspaceResult<'channel.message.list'> | WorkspaceResult<'channel.thread.list'>>>();
  const ticketReceipts = new Map<string, TicketReceipt>();
  const pendingTickets = new Map<number, { key: string; patch: ReturnType<typeof optimisticTicket> }>();
  const messageReceipts = new Map<string, { message: ChannelMessage; source: string; at: number; observed?: number }>();
  let order = 0;
  let pendingVersion = 0;
  let generation = 0;
  let workspace: (WorkspaceIdentity & { key: string; group: number }) | undefined;
  let workspaceTarget: Target | undefined;
  let workspaceRead = 0;
  let workspaceCheck: { source: ListSource; result: Promise<void> } | undefined;
  const workspaceBindings = new Map<string, WorkspaceBinding>();
  const identityChecks = new Map<string, { target: Target; result: Promise<WorkspaceIdentity | undefined>; pending: boolean }>();
  let lastPrimaryKey = '';
  let blockedBases = new Set<string>();
  const summaryCache = new Map<string, SummaryCache>();
  const openStreams = new Set<string>();
  /** The merged read cursor each node was last sent, so a node behind it is caught up once per cursor. */
  const pushedReadState = new Map<string, string>();
  const stagedUploads = new Map<string, { name: string; data: string }>();
  const listeners = new Set<() => void>();
  let probing: Promise<NodeState[]> | undefined;
  let lastRoundAt = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** Silent rounds in a row of each online node that is still held online; the node goes offline on the second. */
  const silentRounds = new Map<string, number>();
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;
  let bounceCheck: Promise<boolean> | undefined;
  let bouncing = false;
  let hadOnlineNode = false;

  // ─── Candidates and probes ─────────────────────────────────────────

  /** A device unseen for seven days leaves the cache, and with it the list; one that answers a probe again is back at once. */
  function forgetUnseen(now: number) {
    for (const [nodeId, cached] of Object.entries(cache)) if (now - cached.seenAt > MESH_DIRECTORY_MAX_AGE_MS) delete cache[nodeId];
  }
  /**
   * Remember what was seen of a device at `sight.seenAt`. The later of the new and the remembered sighting, the new
   * one on a tie, says what the device is called and how it was reached; the earlier one only confirms that it is
   * still around.
   */
  function remember(nodeId: string, sight: CachedNode) {
    const cached = cache[nodeId];
    const [late, early] = !cached || sight.seenAt >= cached.seenAt ? [sight, cached] : [cached, sight];
    cache[nodeId] = { name: late.name, version: late.version ?? early?.version, publicUrl: late.publicUrl ?? early?.publicUrl,
      route: late.route ?? early?.route, base: late.base ?? early?.base, seenAt: late.seenAt };
  }

  /** Start with loopback and known public addresses, including tunnels advertised by older daemons. */
  function directCandidates(): Candidate[] {
    const remotes = readProfiles().remotes;
    const token = (base: string) => remotes.find(entry => entry.url === base)?.token ?? '';
    const local = isLoopback(page.hostname) ? pageOrigin : LOCAL_NODE_URL;
    const hosted = hostedApiBase(page);
    const list: Candidate[] = [{ base: local, route: 'local', rank: 0, token: token(local) }];
    for (const peer of registry?.peers ?? []) {
      if (typeof peer.tunnel === 'string' && peer.tunnel) list.push({ base: peer.tunnel, route: 'direct', rank: 0, token: token(peer.tunnel) });
    }
    for (const { publicUrl } of Object.values(cache)) {
      if (isExactHttpsOrigin(publicUrl)) list.push({ base: publicUrl, route: 'direct', rank: 0, token: token(publicUrl) });
    }
    if (hosted !== local) list.push({ base: hosted, route: 'direct', rank: 1, token: token(hosted) });
    for (const remote of remotes) list.push({ base: remote.url, route: 'direct', rank: 2, token: remote.token });
    return list;
  }

  /** Only the loopback daemon and public gateways can advertise forwarding for this browser. */
  function forwardedCandidates(probes: Probe[]): Candidate[] {
    const list: Candidate[] = [];
    for (const hit of probes) {
      if (!hit.ok || (hit.candidate.route !== 'local' && hit.candidate.route !== 'direct')) continue;
      const route = hit.candidate.route === 'local' ? 'lan' : 'mesh';
      for (const entry of hit.mesh?.nodes ?? []) {
        if (entry.reach === route) list.push({ base: `${hit.candidate.base}/n/${entry.nodeId}`, route, rank: 0,
          token: hit.candidate.token, expectedNodeId: entry.nodeId });
      }
    }
    return list;
  }

  function legacyRelayCandidates(): Candidate[] {
    if (!registry?.relay?.enabled || typeof registry.relay.url !== 'string' || !registry.relay.url) return [];
    const relay = registry.relay.url.replace(/\/+$/, '');
    return registry.peers.map(peer => ({ base: `${relay}/n/${encodeURIComponent(peer.name)}`, route: 'mesh', rank: 1,
      token: '', legacyRelay: true, expectedName: peer.name }));
  }

  const toTarget = ({ base, route, token, legacyRelay }: Candidate, name = ''): Target => ({ name, base, route, token, legacyRelay });

  /** Ask one base who answers: `GET <base>/api/health`. The loopback daemon fails silently and fast. */
  async function probe(candidate: Candidate): Promise<Probe> {
    const started = Date.now();
    const headers = new Headers();
    if (candidate.token) headers.set('Authorization', `Bearer ${candidate.token}`);
    const { route } = candidate;
    const timeout = route === 'local' ? localProbeTimeoutMs : route === 'lan' ? lanProbeTimeoutMs : remoteProbeTimeoutMs;
    try {
      const response = await fetch(`${candidate.base}/api/health`, { mode: 'cors', credentials: credentialsFor(route), cache: 'no-store', redirect: 'error',
        headers, signal: AbortSignal.timeout(timeout) });
      if (!response.ok) return { candidate, ok: false };
      const health = await response.json() as { ok?: unknown; envName?: unknown; version?: unknown; nodes?: unknown; nodeId?: unknown; mesh?: unknown };
      if (health.ok !== true) return { candidate, ok: false };
      if ((candidate.expectedNodeId && health.nodeId !== candidate.expectedNodeId) ||
          (candidate.expectedName && (typeof health.envName !== 'string' || keyOf(health.envName) !== keyOf(candidate.expectedName)))) {
        blockedBases.add(candidate.base);
        for (const [key, target] of targets) if (target.base === candidate.base) targets.delete(key);
        return { candidate, ok: false, identityMismatch: true };
      }
      if (typeof health.envName !== 'string' || !health.envName) return { candidate, ok: false };
      return { candidate, ok: true, name: health.envName, nodeId: isNodeId(health.nodeId) ? health.nodeId : undefined,
        version: typeof health.version === 'string' && health.version ? health.version : undefined,
        latencyMs: Math.round(Date.now() - started), registry: isRegistry(health.nodes) ? health.nodes : undefined, mesh: meshOf(health.mesh) };
    } catch { return { candidate, ok: false }; }
  }

  /**
   * The devices this browser knows: every node that answered, online on its best route; every node held online
   * through a silent round, as it was; and every other device of the cache, offline with its last name, version and
   * time. A node that was online and stopped answering keeps its last name, version and time as well.
   */
  function orderedNodes(best: Map<string, Hit>, held: Map<string, NodeState>, now: number): NodeState[] {
    const before = new Map(nodes.map(node => [nodeKey(node), node]));
    const order: string[] = [];
    const add = (key: string) => { if (!order.includes(key)) order.push(key); };
    for (const key of best.keys()) add(key);
    // A node that was online stays until a round takes it offline; one that was offline stays while it is remembered, or while its daemon is known by name only.
    for (const [key, node] of before) if (node.online || !node.nodeId || cache[key]) add(key);
    for (const key of Object.keys(cache)) add(key);
    const list = order.map((key): NodeState => {
      const probe = best.get(key);
      if (probe) return { nodeId: probe.nodeId, name: probe.name, online: true, route: probe.candidate.route, base: probe.candidate.base, version: probe.version,
        rpcUnreachable: rpcStatus.get(targets.get(key)!)?.unreachable,
        latencyMs: probe.latencyMs, seenAt: now, isSelf: probe.candidate.route === 'local' };
      const node = held.get(key);
      if (node) return node;
      const cached = cache[key];
      const was = before.get(key);
      return { nodeId: cached ? key : was?.nodeId, name: cached?.name ?? was!.name, online: false, version: cached?.version ?? was?.version,
        seenAt: cached?.seenAt ?? was?.seenAt, isSelf: false };
    });
    // A daemon too old to publish a `nodeId` is known by its name until the device answers with one: then the entry by name yields.
    const identified = new Set(list.filter(node => node.nodeId).map(node => keyOf(node.name)));
    return list.filter(node => node.nodeId || !identified.has(keyOf(node.name)));
  }

  function compareRoutes(a: Hit, b: Hit, activeBase: string | undefined): number {
    const priority = routePriority[a.candidate.route] - routePriority[b.candidate.route] || a.candidate.rank - b.candidate.rank;
    if (priority || a.candidate.route !== 'mesh') return priority;
    if (a.candidate.base === activeBase) return -1;
    if (b.candidate.base === activeBase) return 1;
    return a.latencyMs - b.latencyMs;
  }

  /** Publish only after the round has compared all routes, and hold a silent node online for one round. */
  function apply(probes: Probe[]) {
    const best = new Map<string, Hit>();
    const mismatched = new Set<string>();
    for (const probe of probes) {
      if (!probe.ok) {
        if (probe.identityMismatch) mismatched.add(probe.candidate.base);
        continue;
      }
      const key = nodeKey(probe);
      const current = best.get(key);
      if (!current || compareRoutes(probe, current, targets.get(key)?.base) < 0) best.set(key, probe);
    }
    for (const node of nodes) {
      if (!node.online) continue;
      const changedIdentity = probes.some(hit => hit.ok && hit.candidate.base === node.base && nodeKey(hit) !== nodeKey(node));
      if (changedIdentity) mismatched.add(node.base!);
    }
    blockedBases = mismatched;
    const now = Date.now();
    for (const probe of best.values()) {
      const key = nodeKey(probe);
      silentRounds.delete(key);
      const target = toTarget(probe.candidate, probe.name);
      const previous = targets.get(key);
      if (JSON.stringify(target) !== JSON.stringify(previous)) {
        targets.set(key, target);
        for (const snapshots of listCaches()) {
          const snapshot = snapshots.sources.get(key);
          if (snapshot) snapshot.failed = true;
        }
      }
      if (probe.nodeId) remember(probe.nodeId, { name: probe.name, version: probe.version, route: probe.candidate.route, base: probe.candidate.base, seenAt: now });
    }
    forgetUnseen(now);
    // A public address belongs to one device: under one address the device seen there last stays, a device that
    // answered there this round above all. A cached device seen there earlier was a temporary process of it, and
    // leaves the cache and the list. Of two seen at the same moment the one remembered last stays: the newest
    // entry is the one this round added.
    const latest = new Map<string, { nodeId: string; seenAt: number }>();
    const contest = (url: string, nodeId: string, seenAt: number) => {
      const current = latest.get(url);
      if (!current || seenAt >= current.seenAt) latest.set(url, { nodeId, seenAt });
    };
    for (const probe of probes) if (probe.ok && probe.nodeId && isExactHttpsOrigin(probe.candidate.base)) contest(probe.candidate.base, probe.nodeId, now);
    for (const [nodeId, cached] of Object.entries(cache)) if (cached.publicUrl) contest(cached.publicUrl, nodeId, cached.seenAt);
    for (const [nodeId, cached] of Object.entries(cache)) if (cached.publicUrl && latest.get(cached.publicUrl)!.nodeId !== nodeId) delete cache[nodeId];
    const held = new Map<string, NodeState>();
    for (const node of nodes) {
      const key = nodeKey(node);
      if (!node.online || best.has(key)) continue;
      // A device that now publishes its identity supersedes the entry by name it had while its daemon was older.
      if (!node.nodeId && [...best.values()].some(probe => probe.nodeId && keyOf(probe.name) === keyOf(node.name))) { silentRounds.delete(key); continue; }
      const missed = (silentRounds.get(key) ?? 0) + 1;
      if (mismatched.has(node.base!) || missed >= offlineAfterSilentRounds) silentRounds.delete(key);
      else { held.set(key, node); silentRounds.set(key, missed); }
    }
    for (const key of [...targets.keys()]) if (!best.has(key) && !held.has(key)) targets.delete(key);
    const next = orderedNodes(best, held, now);
    const known = new Set(next.map(nodeKey));
    for (const snapshots of listCaches()) {
      for (const key of snapshots.sources.keys()) if (!key.startsWith('fallback:') && !known.has(key)) snapshots.sources.delete(key);
    }
    for (const key of hostProjects.keys()) if (!known.has(key)) hostProjects.delete(key);
    for (const [id, owner] of connectorOwners) if (!known.has(owner)) connectorOwners.delete(id);
    for (const [id, owner] of botOwners) if (!known.has(owner)) botOwners.delete(id);
    for (const key of workspaceBindings.keys()) {
      if (key.startsWith('fallback:') || known.has(key)) continue;
      workspaceBindings.delete(key);
      identityChecks.delete(key);
    }
    const changed = routeSignatureOf(next) !== routeSignature;
    const same = next.length === nodes.length && next.every((node, index) => JSON.stringify(node) === JSON.stringify(nodes[index]));
    routeSignature = routeSignatureOf(next);
    writeCache(meshNodesCacheKey, cache);
    // The first round settles which devices there are, so its listeners hear even an unchanged list.
    const first = !settled;
    const meshWasEnabled = meshEnabled;
    settled = true;
    if (next.some(node => node.online)) hadOnlineNode = true;
    meshEnabled = probes.some(probe => probe.ok && probe.mesh !== undefined);
    if (same && !first && meshEnabled === meshWasEnabled) return;
    if (!same) nodes = next;
    for (const listener of listeners) listener();
    if (!changed) return;
    if (!workspace || !primary() || shared() === workspaceTarget) {
      const tickets = ticketLists.get(workspaceTicketList);
      const channels = channelLists.get(true);
      if (tickets) mergedTickets(tickets, {}, true);
      if (channels) publishChannels(channels);
      for (const cache of summaryCache.values()) publishSummaries(cache);
    }
    // A node came online, went offline or changed route: lists are read again from the nodes that own their rows.
    emit('web-nodes-changed', nodes); emit('web-workspace'); emit('ticket-activity-changed');
    if (workspace && primary() && shared() !== workspaceTarget) emit('web-daemon');
    if (!workspace) for (const node of nodes) if (node.online) void loadCatalog(node);
    emit('ticket-data-changed');
    emit('ticket-stream-state');
  }

  /** One probe round over every candidate. Concurrent callers share the round in progress. */
  function refresh(): Promise<NodeState[]> {
    if (probing) return probing;
    lastRoundAt = Date.now();
    probing = (async () => {
      const probes: Probe[] = [];
      const known = new Set<string>();
      for (let step = 0; step < 3; step++) {
        const candidates = [...directCandidates(), ...forwardedCandidates(probes)];
        if (step === 2) candidates.push(...legacyRelayCandidates());
        const pending: Promise<Probe>[] = [];
        for (const candidate of candidates) {
          if (known.has(candidate.base)) continue;
          known.add(candidate.base);
          pending.push(probe(candidate));
        }
        const batch = await Promise.all(pending);
        probes.push(...batch);
        // Use discoveries immediately when building the next batch. Keep only the first answering legacy registry.
        registry = probes.find((hit): hit is Hit => hit.ok && !!hit.registry)?.registry ?? registry;
        const now = Date.now();
        for (const hit of batch) {
          if (!hit.ok) continue;
          for (const entry of hit.mesh?.nodes ?? []) {
            remember(entry.nodeId, { name: entry.envName, version: entry.version, publicUrl: entry.publicUrl, seenAt: now - entry.ageMs });
          }
        }
        forgetUnseen(now);
      }
      apply(probes);
      scheduleConfirm();
      // Only redirect to Access login while no node has come online yet; background probes and secondary
      // public routes must never kick the user out of an active page.
      if (!hadOnlineNode && !primary()) {
        // Public probes precede the legacy relay probes. Only one origin can redirect in this document.
        for (const hit of probes) if (!hit.ok && !hit.identityMismatch && await maybeBounce(hit.candidate)) break;
      }
      return nodes;
    })().finally(() => { probing = undefined; });
    return probing;
  }
  /** A broken event stream re-probes right away, but not more often than a round takes. */
  function reprobe() { if (Date.now() - lastRoundAt >= reprobeIntervalMs) void refresh(); }
  /** Ask again shortly after a round that left a node online through a silent round; nothing is scheduled once every node answered or went offline. */
  function scheduleConfirm() {
    if (confirmTimer) clearTimeout(confirmTimer);
    confirmTimer = silentRounds.size ? setTimeout(() => { confirmTimer = undefined; void refresh(); }, confirmAfterMs) : undefined;
  }

  // ─── Cloudflare Access handshake ───────────────────────────────────

  /** A legacy relay login helps only if a registered device has no better working route. */
  function allAboveRelay(): boolean {
    return (registry?.peers ?? []).every(peer => {
      const node = ownerByName(nodes, peer.name);
      return !!node?.online && !targets.get(nodeKey(node))?.legacyRelay;
    });
  }

  /** Complete Access login on the public origin before any node is reachable. Never interrupt an active session. */
  function maybeBounce(candidate: Pick<Target, 'base' | 'route' | 'legacyRelay'>): Promise<boolean> {
    if (bouncing || hadOnlineNode || primary() || typeof document === 'undefined') return Promise.resolve(false);
    if (candidate.route !== 'direct' && !candidate.legacyRelay) return Promise.resolve(false);
    let loginBase: string;
    try { loginBase = candidate.legacyRelay ? new URL(candidate.base).origin : candidate.base; } catch { return Promise.resolve(false); }
    if (loginBase === pageOrigin || (candidate.legacyRelay && allAboveRelay())) return Promise.resolve(false);
    try {
      const last = Number((JSON.parse(sessionStorage.getItem(bounceKey) ?? '{}') as Record<string, number>)[loginBase] ?? 0);
      if (Number.isFinite(last) && Date.now() - last < bounceCooldownMs) return Promise.resolve(false);
    } catch { return Promise.resolve(false); }
    if (bounceCheck) return bounceCheck;
    const returnPath = candidate.legacyRelay ? '/_relay/auth-return' : '/api/auth-return';
    bounceCheck = fetch(`${candidate.base}/api/health`, { mode: 'cors', credentials: 'include', cache: 'no-store', redirect: 'manual',
      signal: AbortSignal.timeout(remoteProbeTimeoutMs) }).then(response => {
      if (response.type !== 'opaqueredirect') return false;
      try {
        const all = JSON.parse(sessionStorage.getItem(bounceKey) ?? '{}') as Record<string, number>;
        sessionStorage.setItem(bounceKey, JSON.stringify({ ...all, [loginBase]: Date.now() }));
      } catch { /* sessionStorage may be unavailable. */ }
      bouncing = true;
      location.assign(`${loginBase}${returnPath}?to=${encodeURIComponent(location.href)}`);
      return true;
    }).catch(() => false).finally(() => { bounceCheck = undefined; });
    return bounceCheck;
  }

  // ─── Targets ───────────────────────────────────────────────────────

  /** The primary node has the best online route, with names breaking ties. */
  function primary(): NodeState | undefined {
    return nodes.filter(node => node.online).sort((a, b) => routePriority[a.route!] - routePriority[b.route!] || a.name.localeCompare(b.name))[0];
  }
  /** Online nodes with the primary first. */
  function onlineNodes(): NodeState[] { const main = primary(); return main ? [main, ...nodes.filter(node => node.online && node !== main)] : []; }
  function nodeByKey(key: string): NodeState | undefined { return nodes.find(node => nodeKey(node) === key); }
  function targetOf(node: NodeState): Target {
    return targets.get(nodeKey(node)) ?? { name: node.name, base: node.base!, route: node.route!, token: '' };
  }
  /** Shared reads and writes go to the primary node. */
  function shared(): Target {
    const main = primary();
    if (main) return targetOf(main);
    // No node answered a probe: the daemon that serves this page still gets the request, so a blocked or slow health
    // probe does not turn every call into an offline error. A daemon that is really down fails as before.
    const list = directCandidates();
    return toTarget(list.find(candidate => candidate.base === hostedApiBase(page) && !blockedBases.has(candidate.base)) ??
      list.find(candidate => !blockedBases.has(candidate.base)) ?? list[0]!);
  }
  /** The online node that registers a project on its own host; this device first, then in list order. */
  async function hostNodeFor(project: string, scope: number): Promise<NodeState | undefined> {
    await Promise.all(onlineNodes().map(async node => {
      if (await sourceInWorkspace(sourceFor(node), scope)) await loadCatalog(node);
    }));
    if (scope !== generation) throw new Error('工作区已切换');
    return onlineNodes().find(node => inWorkspace(nodeKey(node)) && hostProjects.get(nodeKey(node))?.has(project));
  }
  function loadCatalog(node: NodeState): Promise<void> {
    const key = nodeKey(node);
    const inflight = catalogLoads.get(key);
    if (inflight) return inflight;
    const target = targetOf(node);
    const scope = generation;
    const load = rpc<Catalog>(target, 'project.catalog', { scope: 'workspace' }, AbortSignal.timeout(listTimeoutMs))
      .then(rows => {
        if (scope === generation && targets.get(key) === target && inWorkspace(key)) {
          hostProjects.set(key, new Set(rows.filter(row => row.hostVisible).map(row => row.name)));
        }
      })
      .catch(() => undefined)
      .finally(() => { if (catalogLoads.get(key) === load) catalogLoads.delete(key); });
    catalogLoads.set(key, load);
    return load;
  }

  // A late response must not overwrite a newer result or the status of a replacement route.
  function recordRpcStatus(target: Target, read: number, unreachable: boolean) {
    const previous = rpcStatus.get(target);
    if (previous && previous.read > read) return;
    rpcStatus.set(target, { read, unreachable });
    if (Boolean(previous?.unreachable) === unreachable) return;
    const node = nodes.find(entry => targets.get(nodeKey(entry)) === target);
    if (!node) return;
    nodes = nodes.map(entry => entry === node ? { ...entry, rpcUnreachable: unreachable } : entry);
    for (const listener of listeners) listener();
  }

  async function rpc<T>(target: Target, method: string, params: unknown = {}, signal?: AbortSignal): Promise<T> {
    if (blockedBases.has(target.base) && ![...targets.values()].includes(target)) throw new NodeOfflineError(target.name);
    signal?.throwIfAborted();
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (target.token) headers.set('Authorization', `Bearer ${target.token}`);
    if (method === 'agent.alerts.set' || method === 'agent.alerts.testBark') {
      const node = new URL(target.base);
      if (node.protocol !== 'https:' && !(node.protocol === 'http:' && isLoopback(node.hostname))) {
        throw new Error('配置推送密钥需要通过 HTTPS 或本机回环地址连接节点。');
      }
    }
    const payload = JSON.stringify({ method, params });
    const read = ++order;
    let response: Response | undefined;
    let body;
    try {
      response = await fetch(`${target.base}/api/rpc`, { method: 'POST', headers, body: payload, signal, mode: 'cors',
        credentials: credentialsFor(target.route), redirect: 'error' });
      if (!response.ok) throw new Error(`Daemon HTTP ${response.status}`);
      body = await response.json();
      if (!body.error && !('result' in body)) throw new Error('无效的 Daemon 响应');
    } catch (error) {
      if (!signal?.aborted || signal.reason?.name === 'TimeoutError') recordRpcStatus(target, read, true);
      if (!response && !signal?.aborted) void maybeBounce(target);
      throw error;
    }
    // A method-level error is still a valid reply from the RPC endpoint.
    recordRpcStatus(target, read, false);
    if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.data?.code ?? body.error.code, data: body.error.data });
    return currentTicketData(method, body.result) as T;
  }

  // ─── Workspace identity and list reads ─────────────────────────────

  function sourceFor(node = primary()): ListSource {
    if (node) return { key: nodeKey(node), node, target: targetOf(node) };
    const target = shared();
    return { key: `fallback:${target.base}`, target };
  }

  function current(source: ListSource) {
    if (source.node) return targets.get(source.key) === source.target;
    return !primary() && shared().base === source.target.base;
  }

  function sameRoute(source: ListSource, target: Target | undefined) {
    return source.target === target || (!source.node && source.target.base === target?.base);
  }

  function identify(source: ListSource, refresh = false): Promise<WorkspaceIdentity | undefined> {
    const cached = identityChecks.get(source.key);
    if (cached && sameRoute(source, cached.target) && (!refresh || cached.pending)) return cached.result;
    const signal = AbortSignal.timeout(listTimeoutMs);
    const result = Promise.all([
      rpc<DaemonStatusResult>(source.target, 'daemon.status', {}, signal).catch(() => undefined),
      rpc<WorkspaceVcsStatusResult>(source.target, 'workspace.vcs.status', {}, signal).catch(() => undefined),
    ]).then(([status, vcs]) => {
      // The protocol supplies a remote-tracking ref such as origin/main. Its remote alias is local to the device.
      const trackingBranch = vcs?.upstream?.replace(/^refs\/remotes\//, '').split('/').slice(1).join('/') || undefined;
      return status || trackingBranch ? { path: status?.workspaceConfigured === false ? '' : status?.workspaceRoot, trackingBranch } : undefined;
    }).finally(() => { check.pending = false; });
    const check = { target: source.target, result, pending: true };
    identityChecks.set(source.key, check);
    return result;
  }

  function incompatible(a: WorkspaceIdentity | undefined, b: WorkspaceIdentity | undefined) {
    return !!a?.trackingBranch && !!b?.trackingBranch && a.trackingBranch !== b.trackingBranch;
  }

  function bindWorkspace(source: ListSource, observed: WorkspaceIdentity | undefined): WorkspaceBinding {
    const previous = workspaceBindings.get(source.key);
    const pathChanged = previous?.identity?.path !== undefined && observed?.path !== undefined && previous.identity.path !== observed.path;
    const changed = pathChanged || incompatible(previous?.identity, observed);
    const identity = changed ? observed : { ...previous?.identity, path: observed?.path ?? previous?.identity?.path,
      trackingBranch: observed?.trackingBranch ?? previous?.identity?.trackingBranch };
    // The peer directory supplies the default workspace view. Sync lag, local branch names, and missing Git
    // status are normal in that view. Only a known checkout change or a conflicting tracked branch splits it.
    let group = previous?.group ?? workspace?.group ?? 0;
    if (changed || (group === workspace?.group && incompatible(workspace, identity))) group = 0;
    const binding = { identity, group };
    workspaceBindings.set(source.key, binding);
    return binding;
  }

  function listCaches() {
    return [...ticketLists.values(), ...channelLists.values(), ...[...summaryCache.values()].map(cache => cache.snapshots)];
  }

  function resetWorkspace() {
    summaryCache.clear(); ticketLists.clear(); channelLists.clear(); tickets.clear(); ticketLookups.clear(); todoNodes.clear();
    pipelines.clear(); pipelineRuns.clear(); connectorOwners.clear(); botOwners.clear();
    channels.clear(); removedChannels.clear(); details.clear(); channelFeeds.clear(); ticketReceipts.clear(); pendingTickets.clear(); messageReceipts.clear();
    catalogLoads.clear(); hostProjects.clear(); stagedUploads.clear(); pushedReadState.clear();
    lastPrimaryKey = '';
  }

  async function workspaceStatus(force = false) {
    const source = sourceFor();
    const checking = workspaceCheck?.source.key === source.key && sameRoute(source, workspaceCheck.source.target);
    if (workspace && ((!primary() && !workspace.key.startsWith('fallback:')) || (!force && !checking && workspace.key === source.key && sameRoute(source, workspaceTarget)))) {
      return { path: workspace.path, generation };
    }
    if (!checking) {
      const read = ++workspaceRead;
      const result = identify(source, force || workspace?.key !== source.key).then(observed => {
        if (read !== workspaceRead || source.key !== sourceFor().key || !current(source)) throw new Error('设备线路已切换');
        if (!workspace && !observed) throw new Error('无法读取工作区设置');
        const binding = bindWorkspace(source, observed);
        const switched = !workspace || binding.group !== workspace.group;
        if (switched) {
          resetWorkspace();
          generation++;
        }
        binding.group ||= generation;
        workspace = { key: source.key, group: binding.group, path: binding.identity?.path,
          trackingBranch: binding.identity?.trackingBranch ?? (switched ? undefined : workspace?.trackingBranch) };
        workspaceTarget = source.target;
        if (switched) emit('web-workspace-identity');
      }).finally(() => { if (workspaceCheck?.result === result) workspaceCheck = undefined; });
      workspaceCheck = { source, result };
    }
    await workspaceCheck?.result;
    return { path: workspace?.path, generation };
  }

  function inWorkspace(key: string) {
    const binding = workspaceBindings.get(key);
    return !workspace || !binding || binding.group === workspace.group;
  }

  async function sourceInWorkspace(source: ListSource, scope: number) {
    if (!workspace) return current(source);
    const result = identify(source);
    const observed = await result;
    if (scope !== generation || !current(source) || identityChecks.get(source.key)?.result !== result) return false;
    // The primary binding is applied by workspaceStatus so a real switch advances the page generation.
    if (source.key !== workspace.key) bindWorkspace(source, observed);
    return inWorkspace(source.key);
  }

  async function refreshWorkspace() {
    // A workspace.switch event can also arrive through the multiplexed LAN stream without a device ID.
    identityChecks.clear();
    workspaceCheck = undefined;
    await workspaceStatus(true);
    await Promise.all(onlineNodes().slice(1).map(node => sourceInWorkspace(sourceFor(node), generation)));
  }

  async function verifyTarget(target: Target, scope: number) {
    if (workspace) {
      const node = nodes.find(entry => targets.get(nodeKey(entry)) === target);
      const source = node ? { key: nodeKey(node), node, target } : { key: `fallback:${target.base}`, target };
      if (!current(source)) throw new NodeOfflineError(target.name);
      if (!await sourceInWorkspace(source, scope)) {
        if (scope !== generation) throw new Error('工作区已切换');
        if (!current(source)) throw new NodeOfflineError(target.name);
        throw new Error('设备已切换到其他工作区');
      }
    }
    if (scope !== generation) throw new Error('工作区已切换');
  }

  async function readLists<T>(method: string, params: Params, snapshots: ListSnapshots<T>, publish: () => void, signal?: AbortSignal,
    load = (source: ListSource, requestSignal: AbortSignal) => rpc<T>(source.target, method, params, requestSignal)) {
    const scope = generation;
    const read = ++order;
    const online = onlineNodes().map(sourceFor);
    const sources = online.length ? online : snapshots.sources.size ? [] : [sourceFor()];
    const errors = await Promise.all(sources.map(async source => {
      let result: T | undefined;
      let error: unknown;
      try {
        if (await sourceInWorkspace(source, scope)) {
          const timeout = AbortSignal.timeout(listTimeoutMs);
          result = await load(source, signal ? AbortSignal.any([timeout, signal]) : timeout);
        }
      } catch (reason) { error = reason; }
      if (scope === generation && current(source) && inWorkspace(source.key) && !signal?.aborted && snapshots.record(source.key, read, result)) publish();
      return error;
    }));
    signal?.throwIfAborted();
    if (scope !== generation) throw new Error('工作区已切换');
    if (![...snapshots.sources.values()].some(snapshot => snapshot.value)) throw errors.find(Boolean) ?? new Error('设备列表暂不可用');
  }

  function primaryKey() {
    if (primary()) lastPrimaryKey = sourceFor().key;
    return lastPrimaryKey || sourceFor().key;
  }

  function listNotices<T>(snapshots: ListSnapshots<T>, contributors: Set<string>): ListNotice[] {
    return [...contributors].flatMap(key => {
      const snapshot = snapshots.sources.get(key);
      const value = snapshot?.value;
      const node = nodeByKey(key);
      if (!value || (!snapshot.failed && node?.online !== false)) return [];
      return [{ device: node?.name ?? '', offline: node?.online === false, at: value.at }];
    });
  }

  // ─── Ticket ownership ──────────────────────────────────────────────

  const owns = (node: NodeState, ticket: TicketRef) => executionTicket(ticket) && keyOf(node.name) === keyOf(ticket.env!);

  /** Remember a ticket's type, status and owning device; a row from the owning node also indexes its runtime todo id. */
  function rememberTicket(ticket: TicketRef & Pick<TicketView, 'sessions'> & { key: string; meta?: { todo_id?: string | null } | null }, owner: string | undefined, read: number) {
    const before = tickets.get(ticket.key);
    // A shared Story or Epic can have planner transcripts on different devices. Summary rows omit sessions.
    const planners = PLANNING_TYPES.has(ticket.type) ? ticket.sessions?.flatMap(ref => ref.kind === 'planner' && ref.planner?.env
      ? [{ sessionId: ref.sessionId, env: ref.planner.env, active: ref.status === 'running' || ref.status === 'queued' }] : []) : undefined;
    if (before?.read !== undefined && before.read > read) {
      before.planners ??= planners;
      return;
    }
    owner ??= before?.env === ticket.env ? before?.owner : undefined;
    const project = ticket.project === undefined ? before?.project : ticket.project;
    tickets.set(ticket.key, { type: ticket.type, project, env: ticket.env, status: ticket.status ?? before?.status, owner, read,
      planners: planners ?? before?.planners });
    if (owner && typeof ticket.meta?.todo_id === 'string' && ticket.meta.todo_id) todoNodes.set(ticket.meta.todo_id, owner);
  }
  /** The key → env index comes from the latest list and detail reads; a missing key is read through the primary node first. */
  function ticketInfo(key: string): Promise<TicketRef> {
    const known = tickets.get(key);
    if (known) return Promise.resolve(known);
    let lookup = ticketLookups.get(key);
    if (!lookup) {
      const read = ++order;
      lookup = readOwnedTicket<TicketDetail>('ticket.get', ticketReadParams({ key }), undefined, false)
        .then(({ view, source, error }) => {
          if (!view) throw error;
          rememberTicket(view, source.node && owns(source.node, view) ? source.key : undefined, read);
          return tickets.get(view.key)!;
        }).finally(() => { if (ticketLookups.get(key) === lookup) ticketLookups.delete(key); });
      ticketLookups.set(key, lookup);
    }
    return lookup;
  }
  /** An execution ticket follows the node its `env` names; of two devices with the same name the online one is taken. */
  function ownerNode(info: TicketRef): NodeState | undefined {
    if (!executionTicket(info)) return undefined;
    const node = (info.owner && nodeByKey(info.owner)) || (!isNodeId(info.owner) ? ownerByName(nodes, info.env!) : undefined);
    return node?.online ? node : undefined;
  }
  // Board sync stores the display name without the hostname's .local suffix.
  function plannerNode(env: string) {
    return ownerByName(nodes, env) ?? ownerByName(nodes, `${env}.local`);
  }
  function ownerTarget(info: TicketRef): Target | undefined {
    const node = ownerNode(info);
    if (!node) { if (executionTicket(info)) throw new NodeOfflineError(info.env!); return undefined; }
    return targetOf(node);
  }
  /** The device a key belongs to, as the offline notice names it: a node gone from every list is named by what is remembered of it. */
  const offlineName = (key: string) => nodeByKey(key)?.name ?? cache[key]?.name ?? key;

  /** Send `params` with its uploads: files staged by `stageUpload` are uploaded to `target` first, then their real tokens replace the placeholders. */
  async function withUploads<T>(target: Target, method: string, params: Params, signal?: AbortSignal): Promise<T> {
    const uploads = Array.isArray(params.uploads) ? params.uploads as string[] : undefined;
    if (!uploads?.some(token => stagedUploads.has(token))) return rpc<T>(target, method, params, signal);
    const scope = generation;
    const tokens = [...uploads];
    for (const [index, token] of tokens.entries()) {
      const file = stagedUploads.get(token);
      if (!file) continue;
      tokens[index] = (await rpc<{ token: string }>(target, 'ticket.attachment.upload', file)).token;
      stagedUploads.delete(token);
    }
    await verifyTarget(target, scope);
    return rpc<T>(target, method, { ...params, uploads: tokens }, signal);
  }

  const workspaceTicketList = JSON.stringify({ scope: 'workspace' });

  function pendingPatch(key: string) {
    const pending = [...pendingTickets.values()].filter(entry => entry.key === key);
    if (pending.length) return Object.assign({}, ...pending.map(entry => entry.patch)) as ReturnType<typeof optimisticTicket>;
  }

  function mergedTickets(snapshots: ListSnapshots<TicketRow[]>, params: Params, publishDefault = false) {
    const main = primaryKey();
    const contributors = new Set([main]);
    const rows = new Map<string, { row: TicketRow; owner?: string; read: number }>();
    const authoritative = new Map<string, { row: TicketRow; owner: string; read: number; fresh: boolean }>();
    for (const [key, snapshot] of snapshots.sources) {
      const node = nodeByKey(key);
      if (!node || !snapshot.value || !inWorkspace(key)) continue;
      for (const row of snapshot.value.result) {
        if (owns(node, row)) authoritative.set(row.key, { row, owner: key, read: snapshot.value.read, fresh: node.online && !snapshot.failed });
      }
    }
    const mainValue = snapshots.sources.get(main)?.value;
    if (mainValue) for (const row of mainValue.result) {
      const seen = seenOwnerTickets.get(snapshots)?.get(row.key) ?? tickets.get(row.key)?.owner;
      if (seen && snapshots.sources.get(seen)?.value && !authoritative.has(row.key)) continue;
      rows.set(row.key, { row, read: mainValue.read });
    }
    for (const [key, authority] of authoritative) {
      const copy = rows.get(key)?.row;
      contributors.add(authority.owner);
      if (!copy || authority.fresh || authority.row.updated_at >= copy.updated_at) rows.set(key, authority);
    }
    for (const [key, receipt] of ticketReceipts) {
      if (!inWorkspace(receipt.source)) continue;
      const value = snapshots.sources.get(receipt.source)?.value;
      const authority = value?.result.find(row => row.key === key);
      if (value && !receiptWins(receipt, authority, receipt.source, value.read)) {
        if (authority) {
          receipt.observed = Math.max(receipt.observed ?? 0, value.read);
          // A new primary may still have an older copy of a planning ticket.
          if (main !== receipt.source && !executionTicket(receipt.ticket) &&
            (rows.get(key)?.row.updated_at ?? '') < authority.updated_at) rows.set(key, { row: authority, read: value.read });
        } else {
          rows.delete(key);
        }
        continue;
      }
      const search = typeof params.search === 'string' ? params.search.toLowerCase() : '';
      if (!search || [key, receipt.ticket.title, receipt.ticket.description].some(field => field.toLowerCase().includes(search))) {
        rows.set(key, { row: ticketSummary(receipt.ticket), owner: tickets.get(key)?.owner, read: receipt.at });
      } else rows.delete(key);
    }
    for (const { row, owner, read } of rows.values()) rememberTicket(row, owner, read);
    const result = [...rows.values()].map(({ row }) => ({ ...row, ...pendingPatch(row.key) }))
      .filter(row => matchesTicket(row, params as TicketFilter)).sort(ticketOrder);
    if (publishDefault && (ticketReceipts.size || [...snapshots.sources.values()].some(snapshot => snapshot.value))) {
      emit('web-workspace-list', { generation, kind: 'tickets', data: result, notices: listNotices(snapshots, contributors) } satisfies ListPublication);
    }
    return result;
  }

  async function ticketList(params: Params, signal?: AbortSignal): Promise<TicketRow[]> {
    // Search uses the daemon's full descriptions; other filters apply after choosing the owning row.
    const scoped = { scope: params.scope ?? 'workspace', workspace: params.workspace, search: params.search };
    const scope = JSON.stringify(scoped);
    const snapshots = ticketLists.get(scope) ?? new ListSnapshots<TicketRow[]>();
    ticketLists.set(scope, snapshots);
    const seen = seenOwnerTickets.get(snapshots) ?? new Map<string, string>();
    seenOwnerTickets.set(snapshots, seen);
    await readLists('ticket.list', scoped, snapshots, () => {
      for (const [key, snapshot] of snapshots.sources) {
        const node = nodeByKey(key);
        if (node) for (const row of snapshot.value?.result ?? []) if (owns(node, row)) seen.set(row.key, key);
      }
      if (scope === workspaceTicketList) mergedTickets(snapshots, {}, true);
    }, signal);
    if (scope === workspaceTicketList) mergedTickets(snapshots, {}, true);
    return mergedTickets(snapshots, params);
  }

  function ticketReadParams(params: Params) {
    return { key: String(params.key).toUpperCase(), scope: params.scope ?? 'workspace', workspace: params.workspace };
  }

  async function readOwnedTicket<T extends TicketRef>(method: string, params: ReturnType<typeof ticketReadParams>, signal?: AbortSignal, followOwner = true) {
    const scope = generation;
    const known = tickets.get(params.key);
    const planner = method === 'ticket.get' ? known?.planners?.find(ref => ref.active) : undefined;
    const host = planner && plannerNode(planner.env);
    const hint = host?.online ? host : known && ownerNode(known);
    let source = sourceFor(hint);
    let view: T | undefined;
    let error: unknown;
    async function read(target: ListSource) {
      await verifyTarget(target.target, scope);
      const result = await rpc<T>(target.target, method, params, signal);
      if (scope !== generation || !current(target) || !inWorkspace(target.key)) throw new Error('工作区或设备线路已切换');
      return result;
    }
    try {
      view = await read(source);
      const owner = ownerNode(known?.env === view.env && known ? known : view);
      if (followOwner && owner && nodeKey(owner) !== source.key) {
        source = sourceFor(owner);
        view = undefined;
        view = await read(source);
      }
    } catch (reason) {
      error = reason;
      if (!hint && source.key === sourceFor().key && (reason as { code?: string }).code === 'ticket_not_found') {
        if (known && executionTicket(known) && !ownerNode(known)) error = new NodeOfflineError(known.env!);
        else {
          // A link can name a ticket that only exists on its owner while the shared workspace catches up.
          const peers = await Promise.allSettled(onlineNodes().slice(1).map(async node => {
            const target = sourceFor(node);
            const result = await read(target);
            return owns(node, result) ? { source: target, view: result } : undefined;
          }));
          for (const peer of peers) if (peer.status === 'fulfilled' && peer.value) {
            ({ view, source } = peer.value);
            break;
          }
        }
      }
    }
    signal?.throwIfAborted();
    if (scope !== generation || !current(source) || !inWorkspace(source.key)) throw new Error('工作区或设备线路已切换');
    return { view, source, error };
  }

  async function ticketAttachments(params: Params, signal?: AbortSignal): Promise<WorkspaceResult<'ticket.attachments.list'>> {
    const read = ++order;
    const { view, source, error } = await readOwnedTicket<WorkspaceResult<'ticket.attachments.list'>>('ticket.attachments.list', ticketReadParams(params), signal);
    if (!view) throw error;
    rememberTicket(view, source.node && owns(source.node, view) ? source.key : undefined, read);
    return view;
  }

  async function ticketGet(params: Params, signal?: AbortSignal): Promise<TicketDetail> {
    const read = ++order;
    const scoped = ticketReadParams(params);
    const { key } = scoped;
    const detailKey = JSON.stringify(scoped);
    const { view: incoming, source, error } = await readOwnedTicket<TicketDetail>('ticket.get', scoped, signal);
    const last = details.get(detailKey);
    const sampled = last && last.read > read ? last : { read, source: source.key, view: incoming, error };
    details.set(detailKey, sampled);
    let view = sampled.view;
    const receipt = ticketReceipts.get(key);
    if (receipt && inWorkspace(receipt.source) && receiptWins(receipt, view, sampled.source, sampled.read)) {
      view = detailWithReceipt(receipt.ticket, view ?? last?.view);
    } else if (view && receipt && sampled.source === receipt.source) {
      receipt.observed = Math.max(receipt.observed ?? 0, sampled.read);
    }
    if (!view) throw sampled.error;
    const node = nodeByKey(sampled.source);
    rememberTicket(view, node && owns(node, view) ? sampled.source : undefined, sampled.read);
    const snapshots = ticketLists.get(workspaceTicketList);
    if (snapshots && view.children) {
      const rows = new Map(mergedTickets(snapshots, {}).map(row => [row.key, row]));
      view = { ...view, children: view.children.map(child => rows.get(child.key) ?? child) };
    }
    return view;
  }

  function publishTicketWrite() {
    const snapshots = ticketLists.get(workspaceTicketList) ?? new ListSnapshots<TicketRow[]>();
    mergedTickets(snapshots, {}, true);
    for (const cache of summaryCache.values()) publishSummaries(cache);
    pendingVersion++;
    emit('web-ticket-pending');
  }

  async function writeTicket(target: Target, method: string, params: Params, signal?: AbortSignal) {
    const scope = generation;
    const started = ++order;
    const source = [...targets].find(([, active]) => active === target)?.[0] ?? `fallback:${target.base}`;
    await verifyTarget(target, scope);
    if (method !== 'ticket.create' && typeof params.key === 'string') {
      const type = tickets.get(params.key.toUpperCase())?.type;
      pendingTickets.set(started, { key: params.key, patch: optimisticTicket(method, params, type !== undefined && PLANNING_TYPES.has(type)) });
      publishTicketWrite();
    }
    try {
      const ticket = await withUploads<TicketView>(target, method, params, signal);
      if (scope !== generation || !inWorkspace(source)) throw new Error('工作区已切换');
      const previous = ticketReceipts.get(ticket.key);
      const newer = !previous || previous.ticket.updated_at < ticket.updated_at || (previous.ticket.updated_at === ticket.updated_at &&
        ((previous.ticket.history?.length ?? 0) < (ticket.history?.length ?? 0) ||
          (previous.ticket.history?.length === ticket.history?.length && previous.started < started)));
      if (typeof ticket.updated_at === 'string' && newer) {
        const at = ++order;
        const fields = Object.keys(pendingTickets.get(started)?.patch ?? { title: true, status: true }) as TicketReceipt['fields'];
        ticketReceipts.set(ticket.key, { ticket, fields, source, started, at });
        const owner = executionTicket(ticket) && ownerByName(nodes, ticket.env!);
        rememberTicket(ticket, owner ? nodeKey(owner) : undefined, at);
        emit('web-workspace-write', { generation, ticket, created: method === 'ticket.create' } satisfies WritePublication);
        emit('ticket-data-changed', ticket.key);
      }
      return ticket;
    } finally {
      if (scope === generation) {
        pendingTickets.delete(started);
        publishTicketWrite();
      }
    }
  }

  function summaryReceiptWins(receipt: TicketReceipt, row: TicketQueueRow | undefined, source: string, read: number) {
    const fields = receipt.fields.filter(field => field === 'title' || field === 'status' || field === 'priority');
    return receiptWins({ ...receipt, fields }, row, source, read);
  }

  function mergedSummaries(cache: SummaryCache) {
    const { filter, snapshots, owners } = cache;
    const main = primaryKey();
    const shared = snapshots.sources.get(main)?.value;
    // A promoted peer may still hold only its owner rows while its shared snapshot is being read.
    const fallback = [...snapshots.sources].filter(([key, snapshot]) => inWorkspace(key) && snapshot.value && !snapshot.value.result.ownerOnly)
      .sort(([, a], [, b]) => b.value!.read - a.value!.read)[0];
    const sharedKey = shared && !shared.result.ownerOnly ? main : fallback?.[0] ?? main;
    const mainValue = snapshots.sources.get(sharedKey)?.value;
    const contributors = new Set([sharedKey]);
    const merged = new Map<string, { row: TicketQueueRow; source: string; read: number; owner?: string }>();
    if (mainValue && inWorkspace(sharedKey)) {
      for (const row of mainValue.result.rows.values()) merged.set(row.key, { row, source: sharedKey, read: mainValue.read });
    }
    for (const [key, snapshot] of snapshots.sources) {
      const node = nodeByKey(key);
      if (!node || !snapshot.value || !inWorkspace(key)) continue;
      for (const row of snapshot.value.result.rows.values()) {
        if (!owns(node, row)) continue;
        const copy = merged.get(row.key)?.row;
        if (copy && copy.env && keyOf(copy.env) !== keyOf(row.env!) && copy.updated_at > row.updated_at) continue;
        owners.set(row.key, key);
        contributors.add(key);
        const fresh = node.online && !snapshot.failed;
        if (!copy || fresh || row.updated_at >= copy.updated_at) {
          merged.set(row.key, { row, source: key, owner: key, read: snapshot.value.read });
        }
      }
    }
    // An owner that once listed the record can withdraw it. A shared copy can still be ahead of an owner that has never seen it.
    for (const [key, entry] of merged) {
      const owner = owners.get(key);
      const device = owner && nodeByKey(owner);
      const ownerRows = owner && snapshots.sources.get(owner)?.value?.result.rows;
      if (device && inWorkspace(owner) && owns(device, entry.row) && ownerRows && !ownerRows.has(key)) merged.delete(key);
    }
    for (const [key, receipt] of ticketReceipts) {
      if (!inWorkspace(receipt.source)) continue;
      const value = snapshots.sources.get(receipt.source)?.value;
      const row = value?.result.rows.get(key);
      if (value && !summaryReceiptWins(receipt, row, receipt.source, value.read)) {
        if (row) {
          receipt.observed = Math.max(receipt.observed ?? 0, value.read);
          const existing = merged.get(key)?.row;
          if ((existing?.updated_at ?? '') < row.updated_at) merged.set(key, { row, source: receipt.source, read: value.read });
        } else merged.delete(key);
        continue;
      }
      const ticket = ticketSummary(receipt.ticket);
      const search = filter.search?.toLowerCase();
      if (matchesTicket(ticket, filter) && (!search || [key, ticket.title, receipt.ticket.description].some(field => field.toLowerCase().includes(search)))) {
        // Write receipts carry sessions, but only the owner's snapshot knows the current system stage.
        const activity = row?.status === ticket.status && row.activeKind !== 'agent'
          ? { activeKind: row.activeKind, activeStage: row.activeStage } : undefined;
        merged.set(key, { row: ticketQueueRow({ ...ticket, ...activity }), source: receipt.source, owner: tickets.get(key)?.owner, read: receipt.at });
      } else merged.delete(key);
    }
    const terms = filter.quickSearch?.trim().toLowerCase().split(/\s+/);
    const keys = filter.keys && new Set(filter.keys.map(key => key.trim().toUpperCase()));
    const data = [...merged.values()].flatMap(({ row, owner, read }) => {
      rememberTicket(row, owner, read);
      const node = executionTicket(row) && ownerByName(nodes, row.env!);
      if (node && (!node.online || snapshots.sources.get(nodeKey(node))?.failed)) {
        row = { ...row, activeSessions: 0, activeKind: undefined, activeStage: undefined, automation: undefined, run_state: undefined, waitingReason: undefined, waitingDetail: undefined, reviewNeeded: undefined, decision: undefined, inboxVisible: false };
      }
      const patch = pendingPatch(row.key);
      if (patch) row = { ...row, title: patch.title ?? row.title, priority: patch.priority ?? row.priority,
        status: patch.status ?? row.status, ...(patch.status && patch.status !== row.status && { reviewNeeded: undefined }),
        ...(patch.status === 'cancelled' && { cancelledReason: patch.cancelled_reason?.slice(0, 240) ?? row.cancelledReason }) };
      if ((keys && !keys.has(row.key)) || (filter.status && !filter.status.includes(row.status)) ||
          (filter.priority && !filter.priority.includes(row.priority)) || (filter.attentionOnly && !needsTicketAttention(row)) ||
          (terms && !matchesTicketSearch(row, terms))) return [];
      return [row];
    });
    return { data, notices: listNotices(snapshots, contributors) };
  }

  function publishSummaries(cache: SummaryCache) {
    const result = mergedSummaries(cache);
    if (ticketReceipts.size || [...cache.snapshots.sources.values()].some(snapshot => snapshot.value)) {
      emit('web-workspace-list', { generation, kind: 'ticket-summaries', filter: cache.filter, ...result } satisfies ListPublication);
    }
    return result.data;
  }

  async function ticketSummaries(params: Params, signal?: AbortSignal): Promise<TicketQueueRow[]> {
    const filter = params as TicketSummaryFilter;
    const signature = JSON.stringify(Object.entries(params).sort(([a], [b]) => a.localeCompare(b)));
    const cache: SummaryCache = summaryCache.get(signature) ?? { filter, snapshots: new ListSnapshots(), owners: new Map() };
    summaryCache.delete(signature);
    summaryCache.set(signature, cache);
    if (summaryCache.size > summaryCacheLimit) summaryCache.delete(summaryCache.keys().next().value!);
    const request = cache.request = Symbol();
    const main = primaryKey();
    await readLists('ticket.summaries', params, cache.snapshots, () => {}, signal, async (source, requestSignal) => {
      const ownerOnly = source.key !== main;
      const cached = cache.snapshots.sources.get(source.key)?.value?.result;
      const previous = cached?.ownerOnly === ownerOnly ? cached : undefined;
      const result = await rpc<TicketSummaryResult>(source.target, 'ticket.summaries', {
        ...params, ...(filter.status && { status: statusesWithRetired(filter.status) }), scope: params.scope ?? 'workspace', ownerOnly, revision: previous?.revision,
      }, requestSignal);
      if (!result.rows && previous) return previous;
      const rows = new Map(result.removed ? previous?.rows : undefined);
      for (const key of result.removed ?? []) rows.delete(key);
      for (const row of result.rows ?? []) rows.set(row.key, row);
      return { revision: result.revision, ownerOnly, rows };
    });
    if (request !== cache.request || summaryCache.get(signature) !== cache) throw new DOMException('Ticket query superseded', 'AbortError');
    return publishSummaries(cache);
  }

  /** A planning ticket goes to the primary node; an execution ticket goes to the node that will own it, which settles its default env. */
  async function ticketCreate(params: Params): Promise<unknown> {
    const scope = generation;
    if (PLANNING_TYPES.has(params.type as string)) return writeTicket(shared(), 'ticket.create', params);
    let target: Target | undefined;
    if (typeof params.env === 'string' && params.env) {
      // The ticket goes to the online device its `env` names; of two devices with that name, the online one.
      const node = ownerByName(nodes, params.env);
      if (!node?.online) throw new NodeOfflineError(params.env);
      target = targetOf(node);
    } else if (typeof params.project === 'string' && params.project) {
      const node = await hostNodeFor(params.project, scope);
      if (!node) throw new NodeOfflineError(`项目 ${params.project} 的设备`);
      target = targetOf(node);
    }
    if (scope !== generation) throw new Error('工作区已切换');
    return writeTicket(target ?? shared(), 'ticket.create', params);
  }

  /** Every online node lists the activity it notifies about: items carry stable ids and the owning node's copy wins. */
  async function ticketActivity(params: Params): Promise<Activity> {
    const answers = await onlineResults<Activity>('ticket.activity', params);
    const items = new Map<string, ActivityItem>();
    for (const { node, result } of answers) {
      for (const item of result.items) {
        if (item.kind === 'bot.alert' || !items.has(item.id) || owns(node, tickets.get(item.ticketKey) ?? { type: item.ticketType })) items.set(item.id, item);
      }
    }
    const limit = Math.min(typeof params.limit === 'number' ? params.limit : 50, 200);
    const readState = syncReadState(answers);
    return { items: [...items.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit), ...(readState && { readState }) };
  }

  /**
   * The read cursor this browser shows: its cache merged with the cursor of every node that returned one. The merged
   * cursor is cached and announced again, and a node whose cursor is behind it receives it once, so a node that was
   * offline while activity was marked read elsewhere catches up as soon as it answers.
   */
  function syncReadState(answers: readonly { node: NodeState; result: Activity }[]): ActivityReadState | undefined {
    const cached = savedReadState();
    let merged = cached;
    for (const { result } of answers) {
      const state = parseReadState(result.readState);
      // A node that never stored a cursor has nothing to add; it must not replace this browser's own starting cursor.
      if (state && (state.readIds.length || Date.parse(state.lastReadAt) > 0)) merged = merged ? mergeReadState(merged, state) : state;
    }
    if (!merged) return undefined;
    const signature = JSON.stringify(merged);
    if (signature !== JSON.stringify(cached)) {
      saveReadState(merged);
      emit(READ_STATE_EVENT, merged);
    }
    for (const { node, result } of answers) {
      const state = parseReadState(result.readState);
      if (!state || !node.base || !readStateIsBehind(state, merged) || pushedReadState.get(nodeKey(node)) === signature) continue;
      pushedReadState.set(nodeKey(node), signature);
      // A node that refuses the cursor is asked again by the next activity read that still finds it behind.
      void rpc<ActivityReadState>(targetOf(node), 'ticket.activity.markRead', merged).catch(() => { pushedReadState.delete(nodeKey(node)) });
    }
    return merged;
  }

  /** A read mark goes to every online node at once, so every browser connected to one of them drops its dots. */
  async function markActivityRead(params: Params): Promise<ActivityReadState> {
    const marked: ActivityReadState = {
      lastReadAt: typeof params.lastReadAt === 'string' && Number.isFinite(Date.parse(params.lastReadAt)) ? params.lastReadAt : ALL_UNREAD.lastReadAt,
      readIds: Array.isArray(params.readIds) ? params.readIds.filter(id => typeof id === 'string') : [],
    };
    const merged = mergeReadState(savedReadState() ?? ALL_UNREAD, marked);
    saveReadState(merged);
    await Promise.all(onlineNodes().map(node =>
      rpc<ActivityReadState>(targetOf(node), 'ticket.activity.markRead', merged).then(() => undefined, () => undefined)));
    return merged;
  }

  /** Every online node answers with the primary first; a node that fails does not block the others. */
  async function onlineResults<T>(method: string, params: unknown): Promise<{ node: NodeState; result: T }[]> {
    const online = onlineNodes();
    if (!online.length) return [{ node: { name: '', online: true, isSelf: false }, result: await rpc<T>(shared(), method, params) }];
    const results = await Promise.all(online.map(node => rpc<T>(targetOf(node), method, params)
      .then((result: T) => ({ node, result }), (): { node: NodeState; result?: T } => ({ node }))));
    return results.filter((entry): entry is { node: NodeState; result: T } => entry.result !== undefined);
  }

  /** General and direct channels come from the primary; project channels keep the route of their owner. */
  function mergedChannels(snapshots: ListSnapshots<ChannelList>) {
    const main = primaryKey();
    const latest = new Map<string, NonNullable<ReturnType<typeof snapshots.sources.get>>['value']>();
    for (const list of channelLists.values()) for (const [key, snapshot] of list.sources) {
      if (inWorkspace(key) && snapshot.value && (latest.get(key)?.read ?? 0) <= snapshot.value.read) latest.set(key, snapshot.value);
    }
    const records = new Map<string, ChannelRecord>();
    const contributors = new Set([main]);
    for (const [id, owner] of channels) {
      const authority = latest.get(owner);
      const stillPresent = authority
        ? authority.result.channels.some(channel => channel.id === id)
        : false;
      if (!inWorkspace(owner) || (!authority && !nodeByKey(owner) && !owner.startsWith('fallback:')) ||
          (authority && !stillPresent)) {
        channels.delete(id);
        removedChannels.set(id, owner);
        for (const [key, receipt] of messageReceipts) if (receipt.message.channelId === id) messageReceipts.delete(key);
      }
    }
    const copies = new Map<string, { channel: ChannelRecord; source: string }[]>();
    for (const [source, value] of latest) {
      for (const channel of value?.result.channels ?? []) {
        if (channel.rootProject || source === main) {
          const entries = copies.get(channel.id) ?? [];
          entries.push({ channel, source });
          copies.set(channel.id, entries);
        }
      }
    }
    for (const [id, entries] of copies) {
      const first = entries[0]!;
      const known = channels.get(id) ?? removedChannels.get(id);
      const project = first.channel.rootProject;
      const host = project && nodes.find(node => hostProjects.get(nodeKey(node))?.has(project));
      const owner = project ? (known && hostProjects.get(known)?.has(project) ? known : host ? nodeKey(host) : known ?? first.source) : main;
      if (!inWorkspace(owner)) continue;
      const entry = entries.find(candidate => candidate.source === owner) ?? (!latest.has(owner) ? first : undefined);
      if (!entry) continue;
      records.set(id, entry.channel);
      contributors.add(owner);
      channels.set(id, owner);
      removedChannels.delete(id);
    }
    const unread = new Set<string>();
    const decisions = new Map<string, NonNullable<ChannelList['decisions']>[number]>();
    let hasUnread = false;
    let hasDecisions = false;
    for (const [key, snapshot] of snapshots.sources) {
      const result = snapshot.value?.result;
      if (!result) continue;
      hasUnread ||= !!result.unreadChannelIds;
      hasDecisions ||= !!result.decisions;
      for (const id of result.unreadChannelIds ?? []) if (records.has(id) && channels.get(id) === key) unread.add(id);
      for (const entry of result.decisions ?? []) {
        if (records.has(entry.channelId) && channels.get(entry.channelId) === key) decisions.set(JSON.stringify([entry.channelId, entry.messageId, entry.cardIndex]), entry);
      }
    }
    const data: ChannelList = {
      channels: [...records.values()],
      ...(hasUnread && { unreadChannelIds: [...unread] }),
      ...(hasDecisions && { decisions: [...decisions.values()] }),
    };
    return { data, notices: listNotices(snapshots, contributors) };
  }

  function publishChannels(snapshots: ListSnapshots<ChannelList>) {
    const merged = mergedChannels(snapshots);
    if (channelLists.get(true) === snapshots && [...snapshots.sources.values()].some(snapshot => snapshot.value)) {
      emit('web-workspace-list', { generation, kind: 'channels', ...merged } satisfies ListPublication);
    }
    return merged.data;
  }

  async function channelList(params: Params, signal?: AbortSignal): Promise<ChannelList> {
    const includeDecisions = params.includeDecisions === true;
    const snapshots = channelLists.get(includeDecisions) ?? new ListSnapshots<ChannelList>();
    channelLists.set(includeDecisions, snapshots);
    const publish = () => publishChannels(snapshots);
    const scope = generation;
    for (const node of onlineNodes()) {
      const source = sourceFor(node);
      void sourceInWorkspace(source, scope).then(async admitted => {
        if (!admitted || hostProjects.has(source.key)) return;
        await loadCatalog(node);
        if (scope === generation && current(source) && !signal?.aborted && hostProjects.has(source.key)) publish();
      }).catch(() => undefined);
    }
    await readLists('channel.list', params, snapshots, publish, signal);
    return publish();
  }

  function channelTarget(id: string): Target {
    if (removedChannels.has(id)) throw new Error('频道已移除');
    const owner = channels.get(id);
    if (!owner) return shared();
    if (!inWorkspace(owner)) throw new Error('设备已切换到其他工作区');
    if (owner.startsWith('fallback:') && owner === `fallback:${shared().base}`) return shared();
    const target = targets.get(owner);
    if (!target) throw new NodeOfflineError(offlineName(owner));
    return target;
  }

  /** In-channel operations go to the node that owns the channel. */
  async function channelCall(method: string, params: Params, signal?: AbortSignal): Promise<unknown> {
    if (typeof params.channelId !== 'string') return rpc(shared(), method, params, signal);
    const target = channelTarget(params.channelId);
    const scope = generation;
    const source = channels.get(params.channelId) ?? primaryKey();
    await verifyTarget(target, scope);
    if (method === 'channel.message.post' || method === 'channel.thread.reply') {
      const result = await rpc<{ message: ChannelMessage }>(target, method, params, signal);
      if (scope !== generation || !inWorkspace(source)) throw new Error('工作区已切换');
      if (result.message) {
        messageReceipts.set(JSON.stringify([source, result.message.channelId, result.message.id]), { message: result.message, source, at: ++order });
        emit('web-workspace-write', { generation, message: result.message } satisfies WritePublication);
      }
      return result;
    }
    if (method !== 'channel.message.list' && method !== 'channel.thread.list') return rpc(target, method, params, signal);
    const read = ++order;
    // The newest page and each `before` page keep their own snapshot, so a slow read of one never answers for the other.
    const key = JSON.stringify([method, params.channelId, params.threadRootId, params.limit, params.before]);
    const feed = channelFeeds.get(key) ?? new ListSnapshots<WorkspaceResult<'channel.message.list'> | WorkspaceResult<'channel.thread.list'>>();
    channelFeeds.set(key, feed);
    const result = await rpc<WorkspaceResult<'channel.message.list'> | WorkspaceResult<'channel.thread.list'>>(target, method, params, signal);
    signal?.throwIfAborted();
    const active = channelTarget(params.channelId);
    if (scope !== generation || (active !== target && (!source.startsWith('fallback:') || active.base !== target.base))) throw new Error('工作区或设备线路已切换');
    feed.record(source, read, result);
    const { result: current, read: sampled } = feed.sources.get(source)!.value!;
    const messages = 'messages' in current ? current.messages : current.replies;
    const known = new Set(messages.map(message => message.id));
    const added: ChannelMessage[] = [];
    for (const receipt of messageReceipts.values()) {
      const message = receipt.message;
      if (receipt.source !== source || message.channelId !== params.channelId || message.threadRootId !== params.threadRootId) continue;
      if (known.has(message.id) && sampled >= receipt.at) receipt.observed = Math.max(receipt.observed ?? 0, sampled);
      else if (receipt.observed === undefined || sampled < receipt.observed) added.push(message);
    }
    const merged = mergeMessages(messages, added);
    return 'messages' in current ? { ...current, messages: typeof params.limit === 'number' ? merged.slice(-params.limit) : merged }
      : { ...current, replies: merged };
  }

  /** Live reads and writes of an execution ticket go to its owning device; an offline owner is an error, never a fallback. */
  async function ownerCall(method: string, params: Params, signal?: AbortSignal): Promise<unknown> {
    const scope = generation;
    let target: Target | undefined;
    if (method === 'ticket.runtime.get' && typeof params.id === 'string') {
      // A runtime todo id is indexed from the owning node's rows; an id that is not indexed belongs to the primary node.
      const nodeKey = todoNodes.get(params.id);
      if (nodeKey && !targets.has(nodeKey)) throw new NodeOfflineError(offlineName(nodeKey));
      target = nodeKey ? targets.get(nodeKey) : undefined;
    } else if (typeof params.key === 'string') {
      const info = await ticketInfo(params.key);
      const planner = method === 'ticket.session.events' ? info.planners?.find(ref => ref.sessionId === params.sessionId)
        : method === 'ticket.session.list' ? info.planners?.find(ref => ref.active) : undefined;
      if (planner && nodes.length) {
        const node = plannerNode(planner.env);
        if (!node?.online) throw new NodeOfflineError(planner.env);
        target = targetOf(node);
      } else target = ownerTarget(info);
    }
    if (scope !== generation) throw new Error('工作区已切换');
    target ??= shared();
    if (method === 'ticket.update' || method === 'ticket.transition' || method === 'ticket.close' || method === 'ticket.reopen') {
      return writeTicket(target, method, params, signal);
    }
    await verifyTarget(target, scope);
    return withUploads(target, method, params, signal);
  }

  async function stageUpload(params: { name: string; data: string }) {
    // The upload params do not name the ticket, so the file is held here and staged on the node that consumes it
    // (`withUploads`); a call to an offline node then fails before any upload leaves the browser.
    const token = crypto.randomUUID();
    stagedUploads.set(token, params);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(atob(params.data), char => char.charCodeAt(0))));
    return { token, id: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') };
  }

  const pipelineKey = (project: string, pipelineId: string) => `${project}\0${pipelineId}`;

  function rememberPipeline(summary: PipelineSummary, owner?: string) {
    const key = pipelineKey(summary.project, summary.config.id);
    const existing = pipelines.get(key);
    const resolvedOwner = owner ?? (existing && keyOf(existing.env) === keyOf(summary.config.env) ? existing.owner : undefined);
    pipelines.set(key, { env: summary.config.env, owner: resolvedOwner });
    if (summary.lastRun) {
      pipelineRuns.set(summary.lastRun.runId, {
        project: summary.project,
        pipelineId: summary.config.id,
        env: summary.config.env,
        owner: resolvedOwner,
      });
    }
  }

  function pipelineOwnerNode(env: string, ownerKey?: string): NodeState | undefined {
    const byKey = ownerKey ? nodeByKey(ownerKey) : undefined;
    if (byKey?.online && keyOf(byKey.name) === keyOf(env)) return byKey;
    const byName = ownerByName(nodes, env);
    return byName?.online ? byName : undefined;
  }

  function pipelineTargetForEnv(env: string, ownerKey?: string): Target {
    const node = pipelineOwnerNode(env, ownerKey);
    if (node) return targetOf(node);
    if (settled || nodes.length > 0) throw new NodeOfflineError(env);
    return shared();
  }

  async function pipelineList(params: Params, signal?: AbortSignal): Promise<PipelineListResult> {
    const scope = generation;
    const online = onlineNodes().map(sourceFor);
    const sources = online.length ? online : [sourceFor()];
    const main = primaryKey();
    const baseQuery: Params = {
      ...(typeof params.project === 'string' ? { project: params.project } : {}),
      ...(typeof params.env === 'string' ? { env: params.env } : {}),
      includeDisabled: true,
    };
    const merged = new Map<string, { summary: PipelineSummary; authoritative: boolean }>();
    const settledResults = await Promise.all(sources.map(async source => {
      try {
        if (!await sourceInWorkspace(source, scope)) return { ok: true as const, skipped: true as const };
        const timeout = AbortSignal.timeout(listTimeoutMs);
        // Secondary nodes only return their own env when the browser is already fanning out across all online nodes,
        // avoiding redundant cross-device Mesh fanouts on every daemon.
        const query: Params = baseQuery.env === undefined && sources.length > 1 && source.key !== main && source.node?.name
          ? { ...baseQuery, env: source.node.name }
          : baseQuery;
        const result = await rpc<PipelineListResult>(source.target, 'pipeline.list', query, signal ? AbortSignal.any([timeout, signal]) : timeout);
        return { ok: true as const, skipped: false as const, source, result };
      } catch (error) {
        return { ok: false as const, error };
      }
    }));
    signal?.throwIfAborted();
    if (scope !== generation) throw new Error('工作区已切换');

    let succeeded = 0;
    let firstError: unknown;
    for (const entry of settledResults) {
      if (!entry.ok) {
        firstError ??= entry.error;
        continue;
      }
      if (entry.skipped) continue;
      succeeded += 1;
      const { source, result } = entry;
      for (const summary of result.pipelines ?? []) {
        const owned = Boolean(source.node && (summary.local || keyOf(source.node.name) === keyOf(summary.config.env)));
        const normalized: PipelineSummary = source.node
          ? { ...summary, local: Boolean(source.node.isSelf && owned) }
          : summary;
        const key = pipelineKey(normalized.project, normalized.config.id);
        const existing = merged.get(key);
        if (!existing || owned || (!existing.authoritative && normalized.lastRun && !existing.summary.lastRun)) {
          merged.set(key, { summary: normalized, authoritative: owned || Boolean(existing?.authoritative) });
        }
        rememberPipeline(normalized, owned ? source.key : undefined);
      }
    }
    if (succeeded === 0 && firstError) throw firstError;

    const includeDisabled = params.includeDisabled ?? true;
    const envFilter = typeof params.env === 'string' ? keyOf(params.env) : undefined;
    const projectFilter = typeof params.project === 'string' ? params.project : undefined;
    const list = [...merged.values()]
      .map(entry => entry.summary)
      .filter(summary => {
        if (!includeDisabled && !summary.enabled) return false;
        if (projectFilter !== undefined && summary.project !== projectFilter) return false;
        if (envFilter !== undefined && keyOf(summary.config.env) !== envFilter) return false;
        return true;
      })
      .sort((a, b) => a.project.localeCompare(b.project) || a.config.id.localeCompare(b.config.id));

    return { pipelines: list };
  }

  async function resolvePipelineRef(project: string, pipelineId: string, signal?: AbortSignal) {
    const key = pipelineKey(project, pipelineId);
    const known = pipelines.get(key);
    if (known) return known;
    await pipelineList({}, signal).catch(() => undefined);
    return pipelines.get(key);
  }

  async function pipelineRunsCall(params: Params, signal?: AbortSignal): Promise<PipelineRunsResult> {
    const scope = generation;
    if (typeof params.project === 'string' && typeof params.pipelineId === 'string') {
      const ref = await resolvePipelineRef(params.project, params.pipelineId, signal);
      if (scope !== generation) throw new Error('工作区已切换');
      if (ref) {
        const target = pipelineTargetForEnv(ref.env, ref.owner);
        await verifyTarget(target, scope);
        const result = await rpc<PipelineRunsResult>(target, 'pipeline.runs', params, signal);
        const owner = pipelineOwnerNode(ref.env, ref.owner);
        for (const run of result.runs) {
          pipelineRuns.set(run.runId, { project: run.project, pipelineId: run.pipelineId, env: run.env, owner: owner ? nodeKey(owner) : ref.owner });
        }
        return result;
      }
    }

    const online = onlineNodes().map(sourceFor);
    const sources = online.length ? online : [sourceFor()];
    const settledResults = await Promise.all(sources.map(async source => {
      try {
        if (!await sourceInWorkspace(source, scope)) return { ok: true as const, skipped: true as const };
        const timeout = AbortSignal.timeout(listTimeoutMs);
        const result = await rpc<PipelineRunsResult>(source.target, 'pipeline.runs', params, signal ? AbortSignal.any([timeout, signal]) : timeout);
        return { ok: true as const, skipped: false as const, source, result };
      } catch (error) {
        return { ok: false as const, error };
      }
    }));
    signal?.throwIfAborted();
    if (scope !== generation) throw new Error('工作区已切换');

    const runsById = new Map<string, PipelineRunsResult['runs'][number]>();
    let succeeded = 0;
    let anyHasMore = false;
    let firstError: unknown;
    for (const entry of settledResults) {
      if (!entry.ok) { firstError ??= entry.error; continue; }
      if (entry.skipped) continue;
      succeeded += 1;
      if (entry.result.hasMore) anyHasMore = true;
      for (const run of entry.result.runs ?? []) {
        if (!runsById.has(run.runId)) runsById.set(run.runId, run);
        const owned = entry.source.node && keyOf(entry.source.node.name) === keyOf(run.env);
        pipelineRuns.set(run.runId, { project: run.project, pipelineId: run.pipelineId, env: run.env, owner: owned ? entry.source.key : undefined });
      }
    }
    if (succeeded === 0 && firstError) throw firstError;

    const sorted = [...runsById.values()].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.runId.localeCompare(b.runId),
    );
    const limit = typeof params.limit === 'number' && Number.isFinite(params.limit) ? Math.max(1, Math.floor(params.limit)) : 50;
    return { runs: sorted.slice(0, limit), hasMore: sorted.length > limit || anyHasMore };
  }

  async function pipelineOwnedCall<T>(method: 'pipeline.logs' | 'pipeline.trigger' | 'pipeline.stop' | 'pipeline.toggle', params: Params, signal?: AbortSignal): Promise<T> {
    const scope = generation;
    let ref: { env: string; owner?: string } | undefined;
    if (typeof params.runId === 'string') {
      ref = pipelineRuns.get(params.runId);
    }
    if (!ref && typeof params.project === 'string' && typeof params.pipelineId === 'string') {
      ref = await resolvePipelineRef(params.project, params.pipelineId, signal);
    }
    if (scope !== generation) throw new Error('工作区已切换');
    const target = ref ? pipelineTargetForEnv(ref.env, ref.owner) : shared();
    await verifyTarget(target, scope);
    const result = await rpc<T>(target, method, params, signal);
    if (method === 'pipeline.trigger') {
      const triggered = result as unknown as PipelineTriggerResult;
      if (triggered?.run) {
        const owner = pipelineOwnerNode(triggered.run.env, ref?.owner);
        pipelineRuns.set(triggered.run.runId, {
          project: triggered.run.project,
          pipelineId: triggered.run.pipelineId,
          env: triggered.run.env,
          owner: owner ? nodeKey(owner) : ref?.owner,
        });
      }
    } else if (method === 'pipeline.toggle') {
      const toggled = result as unknown as PipelineToggleResult;
      if (toggled?.pipeline) {
        const owner = pipelineOwnerNode(toggled.pipeline.config.env, ref?.owner);
        rememberPipeline(toggled.pipeline, owner ? nodeKey(owner) : ref?.owner);
      }
    }
    return result;
  }

  function botRuntimeScore(bot: AgentBotSummary): [number, number, number] {
    const activity = bot.status === 'running' ? 3 : bot.queued > 0 ? 2 : bot.enabled && bot.status !== 'error' ? 1 : 0;
    const lastWake = bot.lastWakeAt ? Date.parse(bot.lastWakeAt) : Number.NaN;
    const wakeTs = Number.isFinite(lastWake) ? lastWake : -1;
    const enabledRank = bot.enabled ? 1 : 0;
    return [activity, wakeTs, enabledRank];
  }

  function isBetterBotRuntime(candidate: AgentBotSummary, current: AgentBotSummary): boolean {
    const a = botRuntimeScore(candidate);
    const b = botRuntimeScore(current);
    for (let index = 0; index < a.length; index++) {
      if (a[index]! !== b[index]!) return a[index]! > b[index]!;
    }
    return false;
  }

  /** Fan out `agent.list` across all online nodes in the current workspace and annotate each bot with its runtime host(s). */
  async function agentList(params: Params, signal?: AbortSignal): Promise<AgentListResult> {
    const scope = generation;
    const online = onlineNodes().map(sourceFor);
    const sources = online.length ? online : [sourceFor()];
    const settledResults = await Promise.all(sources.map(async source => {
      try {
        if (!await sourceInWorkspace(source, scope)) return { ok: true as const, skipped: true as const };
        const timeout = AbortSignal.timeout(listTimeoutMs);
        const result = await rpc<AgentListResult>(
          source.target,
          'agent.list',
          params,
          signal ? AbortSignal.any([timeout, signal]) : timeout,
        );
        return { ok: true as const, skipped: false as const, source, result };
      } catch (error) {
        return { ok: false as const, error };
      }
    }));
    signal?.throwIfAborted();
    if (scope !== generation) throw new Error('工作区已切换');

    let succeeded = 0;
    let firstError: unknown;
    const answeringKeys = new Set<string>();
    const merged = new Map<string, {
      best: AgentBotSummary;
      bestSource: ListSource;
      runtimeNodes: Map<string, AgentBotRuntimeNode>;
    }>();

    for (const entry of settledResults) {
      if (!entry.ok) {
        firstError ??= entry.error;
        continue;
      }
      if (entry.skipped) continue;
      succeeded += 1;
      const { source, result } = entry;
      if (source.node) answeringKeys.add(source.key);
      for (const bot of result.bots ?? []) {
        const runtimeNode: AgentBotRuntimeNode | undefined = source.node
          ? {
              nodeKey: source.key,
              nodeName: source.node.name,
              status: bot.status,
              isSelf: source.node.isSelf,
            }
          : undefined;
        const existing = merged.get(bot.id);
        if (!existing) {
          const runtimeNodes = new Map<string, AgentBotRuntimeNode>();
          if (runtimeNode) runtimeNodes.set(runtimeNode.nodeKey, runtimeNode);
          merged.set(bot.id, { best: bot, bestSource: source, runtimeNodes });
        } else {
          if (runtimeNode && !existing.runtimeNodes.has(runtimeNode.nodeKey)) {
            existing.runtimeNodes.set(runtimeNode.nodeKey, runtimeNode);
          }
          if (isBetterBotRuntime(bot, existing.best)) {
            existing.best = bot;
            existing.bestSource = source;
          }
        }
      }
    }
    if (succeeded === 0 && firstError) throw firstError;

    for (const [id, owner] of botOwners) {
      if (answeringKeys.has(owner)) botOwners.delete(id);
    }

    const bots: AgentBotSummary[] = [];
    for (const { best, bestSource, runtimeNodes } of merged.values()) {
      const orderedRuntimeNodes = [...runtimeNodes.values()].sort((left, right) => {
        if (bestSource.node) {
          if (left.nodeKey === bestSource.key) return -1;
          if (right.nodeKey === bestSource.key) return 1;
        }
        return 0;
      });
      const annotated: AgentBotSummary = bestSource.node
        ? {
            ...best,
            nodeKey: bestSource.key,
            nodeName: bestSource.node.name,
            runtimeNodes: orderedRuntimeNodes,
          }
        : best;
      if (bestSource.node) botOwners.set(best.id, bestSource.key);
      bots.push(annotated);
    }

    bots.sort((left, right) =>
      left.primary === right.primary
        ? left.id.localeCompare(right.id)
        : left.primary ? -1 : 1,
    );
    return { bots };
  }

  /** Route `agent.get` to the bot's known host node when indexed (with peer fallback on `agent_not_found`). */
  async function agentGet(params: Params, signal?: AbortSignal): Promise<AgentGetResult> {
    const scope = generation;
    const id = typeof params.id === 'string' ? params.id : '';
    const indexedOwner = id ? botOwners.get(id) : undefined;
    const indexedNode = indexedOwner ? nodeByKey(indexedOwner) : undefined;
    const initialNode = indexedNode?.online && indexedOwner && inWorkspace(indexedOwner) ? indexedNode : primary();
    const initialSource = sourceFor(initialNode);
    await verifyTarget(initialSource.target, scope);
    try {
      const result = await rpc<AgentGetResult>(initialSource.target, 'agent.get', params, signal);
      if (initialSource.node && result?.bot) {
        botOwners.set(result.bot.id, initialSource.key);
        return {
          ...result,
          bot: { ...result.bot, nodeKey: initialSource.key, nodeName: initialSource.node.name },
        };
      }
      return result;
    } catch (error) {
      if ((error as { code?: string })?.code !== 'agent_not_found' || !id) throw error;
      const peers = onlineNodes().filter(node => nodeKey(node) !== initialSource.key);
      for (const peer of peers) {
        const peerSource = sourceFor(peer);
        try {
          if (!await sourceInWorkspace(peerSource, scope)) continue;
          const result = await rpc<AgentGetResult>(peerSource.target, 'agent.get', params, signal);
          if (result?.bot) {
            botOwners.set(result.bot.id, peerSource.key);
            return {
              ...result,
              bot: { ...result.bot, nodeKey: peerSource.key, nodeName: peer.name },
            };
          }
          return result;
        } catch {
          // Continue probing remaining online nodes.
        }
      }
      throw error;
    }
  }

  /** Fan out `connector.list` across all online nodes in the current workspace and annotate each record with host node ownership. */
  async function connectorList(params: Params, signal?: AbortSignal): Promise<ConnectorListResult> {
    const scope = generation;
    const online = onlineNodes().map(sourceFor);
    const sources = online.length ? online : [sourceFor()];
    const settledResults = await Promise.all(sources.map(async source => {
      try {
        if (!await sourceInWorkspace(source, scope)) return { ok: true as const, skipped: true as const };
        const timeout = AbortSignal.timeout(listTimeoutMs);
        const result = await rpc<ConnectorListResult>(
          source.target,
          'connector.list',
          params,
          signal ? AbortSignal.any([timeout, signal]) : timeout,
        );
        return { ok: true as const, skipped: false as const, source, result };
      } catch (error) {
        return { ok: false as const, error };
      }
    }));
    signal?.throwIfAborted();
    if (scope !== generation) throw new Error('工作区已切换');

    let succeeded = 0;
    let firstError: unknown;
    const answeringKeys = new Set<string>();
    const seen = new Set<string>();
    const connectors: ConnectorRecord[] = [];

    for (const entry of settledResults) {
      if (!entry.ok) {
        firstError ??= entry.error;
        continue;
      }
      if (entry.skipped) continue;
      succeeded += 1;
      const { source, result } = entry;
      if (source.node) answeringKeys.add(source.key);
      for (const record of result.connectors ?? []) {
        const compositeKey = `${source.node ? source.key : ''}\0${record.id}`;
        if (seen.has(compositeKey)) continue;
        seen.add(compositeKey);
        const annotated: ConnectorRecord = source.node
          ? { ...record, nodeKey: source.key, nodeName: source.node.name }
          : record;
        connectors.push(annotated);
      }
    }
    if (succeeded === 0 && firstError) throw firstError;

    for (const [id, owner] of connectorOwners) {
      if (answeringKeys.has(owner)) connectorOwners.delete(id);
    }
    for (const record of connectors) {
      if (record.nodeKey) connectorOwners.set(record.id, record.nodeKey);
    }
    return { connectors };
  }

  /** Route `connector.save/setEnabled/delete/test` to the owning host node by explicit `nodeKey` or indexed ownership, stripping `nodeKey` on the wire. */
  async function connectorCall<T>(
    method: 'connector.save' | 'connector.setEnabled' | 'connector.delete' | 'connector.test',
    params: Params,
    signal?: AbortSignal,
  ): Promise<T> {
    const scope = generation;
    const { nodeKey: explicitKey, ...payload } = params;
    let targetNode: NodeState | undefined;
    let target: Target;

    if (typeof explicitKey === 'string' && explicitKey.trim() !== '') {
      const requested = explicitKey.trim();
      const node = nodeByKey(requested) ?? ownerByName(nodes, requested);
      if (!node?.online) throw new NodeOfflineError(node?.name ?? offlineName(requested));
      targetNode = node;
      target = targetOf(node);
    } else if (typeof payload.id === 'string' && payload.id !== '') {
      let owner = connectorOwners.get(payload.id);
      if (!owner && onlineNodes().length > 1) {
        await connectorList({}, signal).catch(() => undefined);
        if (scope !== generation) throw new Error('工作区已切换');
        owner = connectorOwners.get(payload.id);
      }
      if (owner) {
        const node = nodeByKey(owner);
        if (!node?.online) throw new NodeOfflineError(offlineName(owner));
        targetNode = node;
        target = targetOf(node);
      } else {
        targetNode = primary();
        target = shared();
      }
    } else if (typeof payload.botId === 'string' && payload.botId !== '') {
      const botOwner = botOwners.get(payload.botId);
      const node = botOwner ? nodeByKey(botOwner) : undefined;
      if (node?.online && botOwner && inWorkspace(botOwner)) {
        targetNode = node;
        target = targetOf(node);
      } else {
        targetNode = primary();
        target = shared();
      }
    } else {
      targetNode = primary();
      target = shared();
    }

    await verifyTarget(target, scope);
    const result = await rpc<T>(target, method, payload, signal);
    const resolvedKey = targetNode ? nodeKey(targetNode) : undefined;
    if ((method === 'connector.save' || method === 'connector.setEnabled') && targetNode && resolvedKey) {
      const wrapped = result as unknown as ConnectorSaveResult | ConnectorSetEnabledResult;
      if (wrapped?.connector) {
        connectorOwners.set(wrapped.connector.id, resolvedKey);
        return {
          ...wrapped,
          connector: { ...wrapped.connector, nodeKey: resolvedKey, nodeName: targetNode.name },
        } as unknown as T;
      }
    } else if (method === 'connector.delete' && typeof payload.id === 'string') {
      if (!resolvedKey || connectorOwners.get(payload.id) === resolvedKey) {
        connectorOwners.delete(payload.id);
      }
    }
    return result;
  }

  /**
   * Route one RPC by method (spec 4.3): workspace-scope reads and untargeted settings to the primary node, an execution
   * ticket's live state and writes to its owning device, channel operations to the node that listed the channel.
   */
  async function invoke<T>(method: string, input?: object, signal?: AbortSignal): Promise<T> {
    const params = (input ?? {}) as Params;
    const scope = generation;
    if (workspace && /^(ticket|channel|project|pipeline|workspace\.doc|agent|connector)\./.test(method)) {
      await workspaceStatus();
      if (scope !== generation) throw new Error('工作区已切换');
    }
    switch (true) {
      case method === 'agent.list': return agentList(params, signal) as Promise<T>;
      case method === 'agent.get': return agentGet(params, signal) as Promise<T>;
      case method === 'connector.list': return connectorList(params, signal) as Promise<T>;
      case method === 'connector.save':
      case method === 'connector.setEnabled':
      case method === 'connector.delete':
      case method === 'connector.test':
        return connectorCall<T>(method, params, signal);
      case method === 'pipeline.list': return pipelineList(params, signal) as Promise<T>;
      case method === 'pipeline.runs': return pipelineRunsCall(params, signal) as Promise<T>;
      case method === 'pipeline.logs':
      case method === 'pipeline.trigger':
      case method === 'pipeline.stop':
      case method === 'pipeline.toggle':
        return pipelineOwnedCall<T>(method, params, signal);
      case method === 'config.models.get':
      case method === 'config.models.set': {
        const { nodeKey: key, ...payload } = params;
        if (key === undefined) return rpc<T>(shared(), method, payload, signal);
        const node = typeof key === 'string' ? nodeByKey(key) : undefined;
        // A read can retry a failed route. Never redirect a targeted write to the primary.
        if (!node?.online || (node.rpcUnreachable && method === 'config.models.set')) {
          throw new NodeOfflineError(node?.name ?? String(key));
        }
        return rpc<T>(targetOf(node), method, payload, signal);
      }
      case method === 'ticket.list': return ticketList(params, signal) as Promise<T>;
      case method === 'ticket.get': return ticketGet(params, signal) as Promise<T>;
      case method === 'ticket.summaries': return ticketSummaries(params, signal) as Promise<T>;
      case method === 'ticket.attachments.list': return ticketAttachments(params, signal) as Promise<T>;
      case method === 'ticket.activity': return ticketActivity(params) as Promise<T>;
      case method === 'ticket.activity.markRead': return markActivityRead(params) as Promise<T>;
      case method === 'channel.list': return channelList(params, signal) as Promise<T>;
      case method === 'ticket.create': return ticketCreate(params) as Promise<T>;
      case method === 'workspace.doc.list':
      case method === 'ticket.start':
      case method === 'ticket.transition' && params.to === 'in_progress': {
        if (!settled) await probing;
        const routedTransition = method !== 'workspace.doc.list';
        let known = typeof params.key === 'string' ? tickets.get(String(params.key).toUpperCase()) : undefined;
        if (routedTransition && (!known || known.type !== 'story')) known = await ticketInfo(String(params.key).toUpperCase());
        const project = method === 'workspace.doc.list' ? String(params.project)
          : known?.type === 'story' ? known.project : undefined;
        let host: NodeState | undefined;
        if (project && onlineNodes().length > 1) host = await hostNodeFor(project, scope);
        const target: Target = host ? targetOf(host) : routedTransition
          ? known ? ownerTarget(known) ?? shared() : shared()
          : shared();
        if (routedTransition) return writeTicket(target ?? shared(), method, params, signal) as Promise<T>;
        await verifyTarget(target, scope);
        return withUploads<T>(target, method, params, signal);
      }
      case method === 'ticket.attachment.upload': return stageUpload(params as { name: string; data: string }) as Promise<T>;
      case method === 'ticket.tree': {
        const source = sourceFor();
        const read = ++order;
        await verifyTarget(source.target, scope);
        const tree = await rpc<TicketTree>(source.target, method, { ...params, scope: params.scope ?? 'workspace' }, signal);
        if (scope !== generation || !current(source)) throw new Error('工作区或设备线路已切换');
        return patchTree(tree, key => {
          const receipt = ticketReceipts.get(key);
          if (!receipt || !inWorkspace(receipt.source)) return;
          const node = ticketLists.get(workspaceTicketList)?.sources.get(source.key)?.value;
          const copy = node?.result.find(row => row.key === key);
          const summary = summaryCache.get(defaultSummaryScope)?.snapshots.sources.get(source.key)?.value;
          const behind = summary ? summaryReceiptWins(receipt, summary.result.rows.get(key), source.key, summary.read)
            : receiptWins(receipt, copy, source.key, node?.read ?? 0);
          if (read < receipt.at || (source.key === receipt.source ? receipt.observed === undefined : behind)) {
            const { title, status, cancelled_reason } = receipt.ticket;
            return { title, status, cancelled_reason };
          }
        }) as T;
      }
      case method === 'project.catalog': return rpc<T>(shared(), method, { ...params, scope: params.scope ?? 'workspace' }, signal);
      case CHANNEL_METHOD.test(method): return channelCall(method, params, signal) as Promise<T>;
      case OWNER_METHODS.has(method): return ownerCall(method, params, signal) as Promise<T>;
      default: return rpc<T>(shared(), method, params, signal);
    }
  }

  /** Evidence media goes to the ticket's owning device and channel media to the channel's node; every other path to the primary node. */
  function indexedTarget(key: string | undefined, channelId: string | undefined): Target {
    const info = key ? tickets.get(key) : undefined;
    if (info) return ownerTarget(info) ?? shared();
    return channelId ? channelTarget(channelId) : shared();
  }
  async function pathTarget(path: string): Promise<Target> {
    const key = evidencePath.exec(path)?.[1];
    if (key && !tickets.has(key)) await ticketInfo(key).catch(() => undefined);
    return indexedTarget(key, channelMediaPath.exec(path)?.[1]);
  }
  async function fetchPath(path: string, options: RequestInit = {}): Promise<Response> {
    const scope = generation;
    const target = await pathTarget(path);
    if (channelMediaPath.test(path) || evidencePath.test(path)) await verifyTarget(target, scope);
    const headers = new Headers(options.headers);
    if (target.token) headers.set('Authorization', `Bearer ${target.token}`);
    return await fetch(target.base + path, { ...options, headers, mode: 'cors', redirect: 'error',
      credentials: options.credentials ?? credentialsFor(target.route) });
  }
  /**
   * Where a media path is served as far as the indexes know, without any request, so a same-origin target renders at
   * once. The target is absent while the owning node is offline; `pending` marks a ticket the indexes do not hold yet.
   */
  function mediaTarget(path: string): { target?: Target; pending?: boolean; offline?: boolean } {
    try {
      const key = evidencePath.exec(path)?.[1];
      const channelId = channelMediaPath.exec(path)?.[1];
      if (key && !tickets.has(key)) return { target: shared(), pending: true };
      if (channelId && removedChannels.has(channelId)) return { offline: true };
      return { target: indexedTarget(key, channelId) };
    } catch (error) { if (error instanceof NodeOfflineError) return { offline: true }; throw error; }
  }
  /** Settle and verify a media path against the current workspace and generation; absent while the owning node is offline. */
  async function resolveMedia(path: string): Promise<Target | undefined> {
    const scope = generation;
    try {
      const target = await pathTarget(path);
      if (channelMediaPath.test(path) || evidencePath.test(path)) await verifyTarget(target, scope);
      return target;
    } catch (error) {
      if (error instanceof NodeOfflineError) return undefined;
      throw error;
    }
  }

  // ─── Event streams ─────────────────────────────────────────────────

  function ticketStreamsReady() {
    const online = onlineNodes();
    return online.length > 0 && online.every(node => openStreams.has(nodeKey(node)));
  }

  /** Follow `/api/events` of every online node and merge them into one callback; streams follow node and route changes. */
  function events(onEvent: (event: MessageEvent) => void, path: () => string): () => void {
    const streams = new Map<string, { controller: AbortController; base: string; route: Route }>();
    const lanStreams = new Set<string>();
    function streamState(key: string, connected: boolean) {
      if (openStreams.has(key) === connected) return;
      if (connected) {
        openStreams.add(key);
        emit('ticket-data-changed');
      } else openStreams.delete(key);
      emit('ticket-stream-state');
    }
    function disconnect(key: string, route: Route) {
      streamState(key, false);
      if (route === 'local') {
        for (const peer of lanStreams) streamState(peer, false);
        lanStreams.clear();
      }
    }
    function lanStreamState(comment: string) {
      const prefix = 'ticket-stream ';
      if (!comment.startsWith(prefix)) return;
      const { nodeId, connected } = JSON.parse(comment.slice(prefix.length));
      if (!isNodeId(nodeId) || typeof connected !== 'boolean') return;
      if (connected) lanStreams.add(nodeId);
      else lanStreams.delete(nodeId);
      streamState(nodeId, connected);
    }
    async function follow(key: string, target: Target, signal: AbortSignal) {
      const headers = new Headers();
      if (target.token) headers.set('Authorization', `Bearer ${target.token}`);
      while (!signal.aborted) {
        try {
          const url = new URL(target.base + path());
          if (target.route === 'local') url.searchParams.set('lan', '1');
          const response = await fetch(url.href, { signal, headers, mode: 'cors', redirect: 'error', credentials: credentialsFor(target.route) });
          if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) throw new Error('事件流不可用');
          if (signal.aborted) return;
          streamState(key, true);
          emit('web-reconnected'); emit('web-daemon'); emit('web-workspace');
          await readEventStream(response, data => { if (!signal.aborted) onEvent(new MessageEvent('message', { data })); },
            comment => { if (!signal.aborted && target.route === 'local') lanStreamState(comment); });
        } catch { /* Retry a broken stream until this document closes. */ }
        if (signal.aborted) return;
        disconnect(key, target.route);
        emit('web-daemon');
        reprobe();
        await new Promise(resolve => setTimeout(resolve, streamRetryMs));
      }
    }
    function sync() {
      const online = nodes.filter(node => node.online && node.route !== 'lan');
      for (const [key, stream] of streams) {
        if (!online.some(node => nodeKey(node) === key && node.base === stream.base && node.route === stream.route)) {
          stream.controller.abort(); streams.delete(key); disconnect(key, stream.route);
        }
      }
      for (const node of online) {
        const key = nodeKey(node);
        if (streams.has(key)) continue;
        const controller = new AbortController();
        streams.set(key, { controller, base: node.base!, route: node.route! });
        void follow(key, targetOf(node), controller.signal);
      }
    }
    const suspend = () => {
      for (const [key, stream] of streams) { stream.controller.abort(); disconnect(key, stream.route); }
      streams.clear();
    };
    const restart = () => { suspend(); sync(); };
    sync();
    const unsubscribe = subscribe(sync);
    // The stream path follows visibility and the push device; a hidden page may be suspended, so it resumes on pageshow.
    document.addEventListener('visibilitychange', restart);
    window.addEventListener('web-device-changed', restart);
    window.addEventListener('storage', restart);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', sync);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', restart);
      for (const name of ['web-device-changed', 'storage']) window.removeEventListener(name, restart);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', sync);
      suspend();
    };
  }

  // ─── Schedule ──────────────────────────────────────────────────────

  function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
  /** Probe at once, then every 30 s, whenever the page is visible again, and after custom nodes change. */
  function start() {
    if (typeof window === 'undefined' || timer) return;
    const visible = () => { if (document.visibilityState === 'visible') void refresh(); };
    // Another document of this browser writing the device cache does not change the custom nodes.
    const changed = (event: Event) => { if (!(event instanceof StorageEvent) || event.key !== profileKey && event.key !== meshNodesCacheKey) void refresh(); };
    timer = setInterval(() => { void refresh(); }, probeIntervalMs);
    void refresh();
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('pageshow', visible);
    window.addEventListener('storage', changed);
    window.addEventListener('web-profiles-changed', changed);
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (confirmTimer) clearTimeout(confirmTimer);
    confirmTimer = undefined;
  }

  return {
    nodes: () => nodes, settled: () => settled, subscribe, primary, refresh, start, stop,
    /** Whether a reachable node reports that it participates in the mesh. */
    meshEnabled: () => meshEnabled,
    /** The type and owning device of a ticket the list and detail reads indexed; absent for a ticket not read yet. */
    ticketRef: (key: string) => tickets.get(key),
    /** The base address shown as the Web service endpoint: the primary node's route, else the daemon serving this page. */
    defaultBase: () => primary()?.base ?? shared().base,
    workspaceStatus, refreshWorkspace, workspaceGeneration: () => generation, pendingVersion: () => pendingVersion, pendingPatch,
    checkWorkspace(expected: number) {
      if (generation && expected !== generation) throw new Error('工作区已切换');
    },
    invoke, fetch: fetchPath, mediaTarget, resolveMedia, events, ticketStreamsReady,
  };
}

export type NodeTransport = ReturnType<typeof createNodeTransport>;

/** The connection layer of this document. */
export const transport = createNodeTransport();
transport.start();
