import type { WorkspaceBridge } from './workspace-bridge.js';
import type {
  ContextInspection,
  ContextItem,
  ContextItemKind,
  ContextLayerId,
  LedgerEvent,
} from '@wrenyard/protocol/session';
import type { StorageUsageResult as StorageUsageSnapshot } from '@wrenyard/protocol/storage';
import type {
  AgentBotLocation,
  AgentBotRuntimeNode,
  AgentBotSummary,
  AgentCreateParams,
  AgentCreateResult,
  AgentDeleteParams,
  AgentDeleteResult,
  AgentEventsParams,
  AgentEventsResult,
  AgentGetParams,
  AgentGetResult,
  AgentGroupEventsParams,
  AgentGroupEventsResult,
  AgentGroupSendParams,
  AgentGroupSendResult,
  AgentListResult,
  AgentMemoryFile,
  AgentMemoryListParams,
  AgentMemoryListResult,
  AgentMethods,
  AgentSearchMessageMatch,
  AgentSearchMessagesParams,
  AgentSearchMessagesResult,
  AgentUpdateParams,
  AgentUpdateResult,
  AgentWakeParams,
  AgentWakeResult,
  BotAvatarColor,
  BotAvatarConfig,
  BotAvatarShape,
  ConnectorDeleteParams,
  ConnectorDeleteResult,
  ConnectorSaveParams,
  ConnectorSaveResult,
  ConnectorSetEnabledParams,
  ConnectorSetEnabledResult,
  ConnectorTestParams,
  ConnectorTestResult,
  GroupMessage,
} from '@wrenyard/protocol/agent';
import type { RpcMethod } from '@wrenyard/protocol/common';
import type {
  RoutineCreateParams,
  RoutineCreateResult,
  RoutineDeleteParams,
  RoutineDeleteResult,
  RoutineHistoryParams,
  RoutineHistoryResult,
  RoutineListParams,
  RoutineListResult,
  RoutineMethods,
  RoutineRecord,
  RoutineRunParams,
  RoutineRunRecord,
  RoutineRunResult,
  RoutineRunStatus,
  RoutineRunTrigger,
  RoutineUpdateParams,
  RoutineUpdateResult,
} from '@wrenyard/protocol/routine';
// Re-export the session's context-inspection DTOs for the renderer.
export type { ContextInspection, ContextItem, ContextItemKind, ContextLayerId, };

/**
 * Whether a workspace is usable, plus where the configuration came from. A
 * snapshot never carries a credential; `readOnly` marks a configuration the
 * product itself may not rewrite.
 */
export interface WorkspaceConfigurationSnapshot {
  /** Scopes cached views and evidence previews after a local workspace switch. */
  generation?: number;
  status: 'configured' | 'missing' | 'invalid';
  source: 'environment' | 'user-config' | 'none';
  path?: string;
  message?: string;
  readOnly: boolean;
}

export const SHELL_PAGES = ['work', 'projects', 'channel', 'automation', 'dm', 'agents', 'routines', 'settings'] as const;
export type ShellPage = typeof SHELL_PAGES[number];

/** The page shown when the URL does not specify one. */
export const DEFAULT_SHELL_PAGE = 'work' satisfies ShellPage;

/** Former shell routes reserved for the isolated legacy UI. */
export const RETIRED_SHELL_PAGES = ['session', 'trace', 'todo'] as const;

/* ------------------------------------------------------------------ */
/* Appearance                                                          */
/* ------------------------------------------------------------------ */

/** How the appearance prefers its light/dark rendering. */
export type ColorMode = 'system' | 'light' | 'dark';

/** Whether motion follows the OS setting or is unconditionally reduced. */
export type MotionPreference = 'system' | 'reduce';

/** Appearance preferences stored by the browser. */
export interface AppearanceSettings {
  colorMode: ColorMode;
  motion: MotionPreference;
  /** Interface zoom as a percentage (see the appearance zoom option bounds). */
  zoom: number;
}

/**
 * The browser resolves {@link AppearanceSettings} against the OS into
 * concrete values every surface can render without re-deriving them.
 */
export interface ResolvedAppearance {
  /** Resolved dark rendering: the selected mode, or the OS preference. */
  dark: boolean;
  /** Resolved reduced motion: the preference, or the OS reduced-motion setting. */
  reduceMotion: boolean;
}

/* ------------------------------------------------------------------ */
/* Browser preferences                     */
/* ------------------------------------------------------------------ */

/** The message-submit key binding for the prompt input. */
export type SessionSendKey = 'enter' | 'mod-enter';

/** Allowed interface zoom percentages (80%–150%, step 10%). */
export const APPEARANCE_ZOOM_MIN = 80;
export const APPEARANCE_ZOOM_MAX = 150;
export const APPEARANCE_ZOOM_STEP = 10;

export const APPEARANCE_ZOOM_OPTIONS: ReadonlyArray<{ value: number; label: string }> =
  Array.from(
    { length: (APPEARANCE_ZOOM_MAX - APPEARANCE_ZOOM_MIN) / APPEARANCE_ZOOM_STEP + 1 },
    (_unused, index) => {
      const value = APPEARANCE_ZOOM_MIN + index * APPEARANCE_ZOOM_STEP;
      return { value, label: `${value}%` };
    },
  );

export const SESSION_SEND_KEY_OPTIONS: ReadonlyArray<{ value: SessionSendKey; label: string }> = [
  { value: 'enter', label: 'Enter 发送' },
  { value: 'mod-enter', label: 'Cmd/Ctrl+Enter 发送' },
];

/** Browser notification preferences. */
export interface NotificationPreferences {
  enabled: boolean;
}

/** Renderer-visible conversation preferences. */
export interface SessionPreferences {
  sendKey: SessionSendKey;
}

export interface WebPreferences {
  appearance: AppearanceSettings;
  session: SessionPreferences;
  notifications: NotificationPreferences;
}

/** The browser preference partitions a preference path can address. */
export type PreferenceSection = keyof WebPreferences;

/** Path from a preference id to the value it addresses inside a preference document. */
export type PreferencePath = readonly [PreferenceSection, string];

/** One preference: where its value lives and the single rule that validates it. */
export interface PreferenceDescriptor {
  readonly path: PreferencePath;
  validate(value: unknown): boolean;
}

export interface PreferenceDocument {
  appearance: object;
  session: object;
  notifications: object;
}

/**
 * The single descriptor table for every writable preference: each id names the
 * document path it addresses and the one validation rule for its value. Ids,
 * validation, reading and writing all derive from this table, so adding a
 * preference is one entry.
 */
export const PREFERENCES = {
  'appearance.colorMode': { path: ['appearance', 'colorMode'], validate: (value) => value === 'system' || value === 'light' || value === 'dark' },
  'appearance.motion': { path: ['appearance', 'motion'], validate: (value) => value === 'system' || value === 'reduce' },
  'appearance.zoom': {
    path: ['appearance', 'zoom'],
    validate: (value) => typeof value === 'number' && APPEARANCE_ZOOM_OPTIONS.some((option) => option.value === value),
  },
  'session.sendKey': { path: ['session', 'sendKey'], validate: (value) => value === 'enter' || value === 'mod-enter' },
  'notifications.enabled': { path: ['notifications', 'enabled'], validate: (value) => typeof value === 'boolean' },
} as const satisfies Record<string, PreferenceDescriptor>;

/** Every writable preference id, addressable by the generic preference bridge. */
export type PreferenceId = keyof typeof PREFERENCES;

/** The ids in table order; the bridge validates untrusted ids against this set. */
export const PREFERENCE_IDS: readonly PreferenceId[] = Object.keys(PREFERENCES) as PreferenceId[];

export function isPreferenceId(value: unknown): value is PreferenceId {
  return typeof value === 'string' && (PREFERENCE_IDS as readonly string[]).includes(value);
}

/** Walks a preference's descriptor path in a document; a missing step is `undefined`. */
export function readPreferenceValue(preferences: PreferenceDocument, id: PreferenceId): unknown {
  let cursor: unknown = preferences;
  for (const key of PREFERENCES[id].path as readonly string[]) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

/**
 * Immutable write of one preference: only the touched partition is copied.
 */
export function writePreferenceValue<T extends PreferenceDocument>(
  preferences: T,
  id: PreferenceId,
  value: unknown,
): T {
  const path = PREFERENCES[id].path as readonly string[];
  const document = preferences as unknown as Record<string, Record<string, unknown>>;
  const section = path[0]!;
  const key = path[1]!;
  const container = document[section]!;
  return {
    ...preferences,
    [section]: { ...container, [key]: value },
  } as T;
}

/** Validate the value before writing a browser preference. */
export function validatePreferenceValue(id: PreferenceId, value: unknown): boolean {
  return PREFERENCES[id].validate(value);
}

export interface ServiceSnapshot {
  status: 'connected' | 'unresponsive' | 'unavailable';
  endpoint: string;
  workspace: WorkspaceConfigurationSnapshot;
  /** Runtime mode reported by the connected daemon's health projection. */
  runtimeMode?: 'source' | 'installed';
  uptimeMs?: number;
}

export type DaemonProcessState =
  | 'starting'
  | 'running'
  /** Socket connected, but the health reply missed its deadline. */
  | 'unresponsive'
  | 'stopped'
  | 'failed'
  | 'unavailable';

/** Live daemon lifecycle projection consumed by the Web App. */
export interface DaemonLifecycleSnapshot {
  mode: 'connected';
  state: DaemonProcessState;
  endpoint?: string;
  version?: string;
  slot?: string;
  latencyMs?: number;
  message?: string;
}

export interface SettingsSnapshot {
  service: ServiceSnapshot;
  about: {
    wrenyardVersion: string;
  };
}

/**
 * Read-only WY data-directory usage snapshot (`storage.usage`), mirrored from
 * the daemon contract. `result` is the last successful scan; `status` describes
 * the current or most recent scan, so a running or failed re-scan may still
 * carry the previous `result`.
 */
export type { StorageUsageSnapshot };

/* ------------------------------------------------------------------ */
/* Bot agents                                                          */
/* ------------------------------------------------------------------ */

/**
 * A bot agent assembled from one bot directory. The daemon kernel owns
 * wake queues, contexts and model routing. The Web App forwards
 * `agent.*`, `routine.*` and `connector.*` calls and renders their results.
 */
export type AgentStatus = 'idle' | 'running' | 'error' | 'disabled';

/** Where a bot definition lives: synced with the workspace, or this device only. */
export type { AgentBotLocation };

/** One file of a bot's memory directory, as listed read-only. */
export type { AgentBotRuntimeNode, AgentMemoryFile };

export type AgentBot = AgentBotSummary;

export type RoutineState = 'active' | 'paused';

export type Routine = RoutineRecord;

/** Connector RPC params augmented with optional Web transport node routing key (stripped before daemon RPC). */
export type RoutedConnectorSaveParams = ConnectorSaveParams & { nodeKey?: string };
export type RoutedConnectorSetEnabledParams = ConnectorSetEnabledParams & { nodeKey?: string };
export type RoutedConnectorDeleteParams = ConnectorDeleteParams & { nodeKey?: string };
export type RoutedConnectorTestParams = ConnectorTestParams & { nodeKey?: string };

type RoutedConnectorMethods = {
  'connector.save': RpcMethod<RoutedConnectorSaveParams, ConnectorSaveResult>;
  'connector.setEnabled': RpcMethod<RoutedConnectorSetEnabledParams, ConnectorSetEnabledResult>;
  'connector.delete': RpcMethod<RoutedConnectorDeleteParams, ConnectorDeleteResult>;
  'connector.test': RpcMethod<RoutedConnectorTestParams, ConnectorTestResult>;
};

export type AgentMethodMap = Omit<AgentMethods, keyof RoutedConnectorMethods> & RoutedConnectorMethods & RoutineMethods;
export type AgentMethod = keyof AgentMethodMap;

export type {
  AgentListResult,
  AgentGetParams,
  AgentGetResult,
  AgentCreateParams,
  AgentCreateResult,
  AgentUpdateParams,
  AgentUpdateResult,
  AgentDeleteParams,
  AgentDeleteResult,
  AgentMemoryListParams,
  AgentMemoryListResult,
  AgentEventsParams,
  AgentEventsResult,
  AgentSearchMessageMatch,
  AgentSearchMessagesParams,
  AgentSearchMessagesResult,
  AgentWakeParams,
  AgentWakeResult,
  BotAvatarColor,
  BotAvatarConfig,
  BotAvatarShape,
};

/**
 * One entry of the shared group transcript, mirrored from the daemon
 * `group.mts` wire type. `seq` is the monotonic transcript cursor used for pagination; a bot entry names the bot that spoke at publish time.
 */
export type {
  GroupMessage,
  AgentGroupEventsParams,
  AgentGroupEventsResult,
  AgentGroupSendParams,
  AgentGroupSendResult,
};

export type {
  RoutineListParams,
  RoutineListResult,
  RoutineCreateParams,
  RoutineCreateResult,
  RoutineUpdateParams,
  RoutineUpdateResult,
  RoutineRunParams,
  RoutineRunResult,
  RoutineRunStatus,
  RoutineRunTrigger,
  RoutineRunRecord,
  RoutineDeleteParams,
  RoutineDeleteResult,
  RoutineHistoryParams,
  RoutineHistoryResult,
};


export interface NavigateOptions {
  replace?: boolean;
}

export interface WrenyardShellApi extends WorkspaceBridge {
  platform: NodeJS.Platform;
  readonly initialAppearance: ResolvedAppearance;
  getAppearance(): Promise<ResolvedAppearance>;
  onAppearanceChanged(listener: (appearance: ResolvedAppearance) => void): () => void;
  navigate(page: ShellPage, options?: NavigateOptions): Promise<void>;
  getSettings(): Promise<SettingsSnapshot>;
  /** Read-only data-directory usage from the connected daemon; `refresh` starts a new scan. */
  getStorageUsage(refresh?: boolean): Promise<StorageUsageSnapshot>;
  getDaemon(): Promise<DaemonLifecycleSnapshot>;
  onTicketActivityChanged?(listener: () => void): () => void;
  onDaemonChanged(listener: () => void): () => void;
  saveWorkspace(path: string): Promise<WorkspaceConfigurationSnapshot>;
  /** Open an `http:`/`https:` URL in a new browser tab; other schemes are rejected. */
  openExternal(url: string): Promise<void>;
  onViewChanged(listener: (page: ShellPage) => void): () => void;
  agent<M extends AgentMethod>(
    method: M,
    params?: AgentMethodMap[M]['params'],
  ): Promise<AgentMethodMap[M]['result']>;
  getPreferences(): Promise<WebPreferences>;
  /** Validate and persist one preference by id; returns the fresh snapshot. */
  setPreference(id: PreferenceId, value: unknown): Promise<WebPreferences>;
  onPreferencesChanged(listener: (preferences: WebPreferences) => void): () => void;
}

export function isShellPage(value: unknown): value is ShellPage {
  return typeof value === 'string' && (SHELL_PAGES as readonly string[]).includes(value);
}

/* ------------------------------------------------------------------ */
/* Keyboard shortcuts                                                  */
/* ------------------------------------------------------------------ */

/** Where a shortcut applies, as a product-facing Chinese label. */
export type ShortcutScope = '全局' | '输入框';

/**
 * One read-only shortcut row. `mac`/`other` use the platform glyphs; a missing
 * value means the shortcut does not exist on that platform. `command`
 * identifies the action in the Web App command table.
 */
export interface KnownShortcut {
  category: string;
  title: string;
  mac?: string;
  other?: string;
  scope: ShortcutScope;
  command?: string;
}

export const KNOWN_SHORTCUTS: readonly KnownShortcut[] = [
  { category: '导航', title: '搜索与跳转', mac: '⌘K', other: 'Ctrl+K', scope: '全局', command: 'ticket.quickJump' },
  { category: '视图', title: '收起或展开左栏', mac: '⌘B', other: 'Ctrl+B', scope: '全局', command: 'view.toggleSidebar' },
  { category: '视图', title: '实际大小', mac: '⌘0', other: 'Ctrl+0', scope: '全局' },
  { category: '视图', title: '放大', mac: '⌘+', other: 'Ctrl++', scope: '全局' },
  { category: '视图', title: '缩小', mac: '⌘-', other: 'Ctrl+-', scope: '全局' },
  { category: '视图', title: '全屏', mac: '⌃⌘F', other: 'F11', scope: '全局' },
  { category: '输入', title: '发送消息', mac: 'Enter', other: 'Enter', scope: '输入框' },
  { category: '输入', title: '换行', mac: '⇧Enter', other: 'Shift+Enter', scope: '输入框' },
  { category: '编辑', title: '撤销', mac: '⌘Z', other: 'Ctrl+Z', scope: '全局' },
  { category: '编辑', title: '重做', mac: '⇧⌘Z', other: 'Ctrl+Y', scope: '全局' },
  { category: '编辑', title: '剪切', mac: '⌘X', other: 'Ctrl+X', scope: '全局' },
  { category: '编辑', title: '复制', mac: '⌘C', other: 'Ctrl+C', scope: '全局' },
  { category: '编辑', title: '粘贴', mac: '⌘V', other: 'Ctrl+V', scope: '全局' },
  { category: '编辑', title: '全选', mac: '⌘A', other: 'Ctrl+A', scope: '全局' },
];

/** Platform key text for one shortcut, or null when it does not apply. */
export function knownShortcutKeys(shortcut: KnownShortcut, platform: NodeJS.Platform): string | null {
  return platform === 'darwin' ? shortcut.mac ?? null : shortcut.other ?? null;
}
