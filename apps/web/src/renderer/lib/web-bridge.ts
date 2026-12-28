import type { HealthPingResult } from '@wrenyard/protocol/daemon';
import { isPreferenceId, isShellPage, validatePreferenceValue, writePreferenceValue,
  type WebPreferences, type ResolvedAppearance,
  type WorkspaceConfigurationSnapshot, type WrenyardShellApi } from '../../shell-contract';
import { normalizeWorkspaceAddress, readWorkspaceRoute, workspacePageUrl } from './detail-route';
import { restoreDetail } from './side-panel';
import { createWorkspaceBridge } from '../../workspace-bridge';
import { buildSettingsSnapshot } from '../../settings-snapshot';
import { transport } from './node-transport';
import { emit, listen, webRpc } from './web-transport';
import { eventsUrl, installWebWorker, requestPermission, showOnline, syncPush, webPreferencesKey as prefsKey } from './web-notifications';

function preferences(): WebPreferences {
  let prefs: WebPreferences = {
    appearance: { colorMode: 'system', motion: 'system', zoom: 100 },
    session: { sendKey: 'enter' },
    notifications: { enabled: false },
  };
  for (const [id, value] of Object.entries(JSON.parse(localStorage.getItem(prefsKey) ?? '{}'))) {
    if (isPreferenceId(id) && validatePreferenceValue(id, value)) prefs = writePreferenceValue(prefs, id, value);
  }
  return prefs;
}
function appearance(): ResolvedAppearance {
  const { colorMode, motion } = preferences().appearance;
  return { dark: colorMode === 'dark' || (colorMode === 'system' && matchMedia('(prefers-color-scheme: dark)').matches),
    reduceMotion: motion === 'reduce' || matchMedia('(prefers-reduced-motion: reduce)').matches };
}
function prefsChanged() {
  const prefs = preferences();
  document.documentElement.style.zoom = String(prefs.appearance.zoom / 100);
  emit('web-preferences', prefs); emit('web-appearance', appearance());
}
async function openExternal(url: string) {
  if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('不支持的链接协议');
  window.open(url, '_blank', 'noopener,noreferrer');
}
function pageFromUrl() {
  const saved = history.state?.wyLocation;
  const source = isShellPage(saved?.page) ? saved.page
    : typeof saved?.baseUrl === 'string' ? readWorkspaceRoute(new URL(saved.baseUrl)).page : undefined;
  return readWorkspaceRoute(normalizeWorkspaceAddress(), source).page;
}

const notificationRepeatMs = 10_000;
const shownNotifications = new Map<string, number>();
/** The same reminder can reach two node streams (or arrive twice); it shows once within 10 s by kind, ticket and title. */
function firstShowing(notification: { kind: string; tag: string; title: string }) {
  const fingerprint = `${notification.kind}|${notification.tag}|${notification.title}`;
  const now = Date.now();
  for (const [key, at] of shownNotifications) if (now - at >= notificationRepeatMs) shownNotifications.delete(key);
  if (now - (shownNotifications.get(fingerprint) ?? 0) < notificationRepeatMs) return false;
  shownNotifications.set(fingerprint, now);
  return true;
}

export function routeWorkspaceEvent(kind: string, data: Record<string, unknown> | undefined, source: string | undefined, publish: typeof emit = emit) {
  if (kind === 'ticket.board_changed' || kind === 'ticket.decision_changed') {
    publish('ticket-data-changed', data?.key);
    if (kind === 'ticket.decision_changed') publish('channel-data-changed', { channelId: data?.channelId });
    if (kind === 'ticket.board_changed' && source === 'ticket-board') return;
  }
  if (kind === 'bot.alert') {
    if (typeof data?.channelId === 'string') publish('channel-data-changed', { channelId: data.channelId });
    else if (typeof data?.botId === 'string') publish('agent-events-changed', { botId: data.botId });
  }
  if (kind.startsWith('channel.')) publish('channel-data-changed', { channelId: data?.channelId });
  if (kind.startsWith('router.')) publish('router-data-changed');
  if (kind === 'pipeline.run.updated') publish('pipeline-run-updated', data);
  if (kind === 'pipeline.log.chunk') publish('pipeline-log-chunk', data);
  if (kind === 'config.models.updated') publish('model-catalog-updated');
  if (/^(workspace|session)\./.test(kind)) publish('web-workspace');
}

export function createWebBridge(): WrenyardShellApi {
  const workspace = ({ path, generation }: { path?: string; generation: number }): WorkspaceConfigurationSnapshot => ({
    path, generation, status: path ? 'configured' : 'missing', source: path ? 'user-config' : 'none', readOnly: false,
  });
  const ping = () => webRpc<HealthPingResult>('health.ping');
  if (navigator.serviceWorker) installWebWorker();
  listen('web-reconnected', () => {
    if (preferences().notifications.enabled) void syncPush().catch(() => undefined);
  });
  function onMessage(event: MessageEvent<string>) {
    const { kind, data, source } = JSON.parse(event.data);
    if (kind === 'web.notification' && preferences().notifications.enabled && firstShowing(data)) void showOnline(data).catch(error => {
      console.warn('Online notification delivery failed', error);
      emit('web-push-error', error instanceof Error ? error.message : String(error));
    });
    if (/^(ticket|channel|workspace)\.|^web\.notification$|^bot\.alert$/.test(kind)) emit('ticket-activity-changed');
    // A changed read cursor only moves the activity dots; it does not touch the tickets.
    if (kind === 'ticket.activity_read') return;
    if (data?.method === 'workspace.switch') {
      void transport.refreshWorkspace().catch(() => undefined).finally(() => {
        emit('web-daemon');
        emit('web-workspace');
        emit('ticket-data-changed');
      });
      return;
    }
    routeWorkspaceEvent(kind, data, source);
  }
  // Every online node streams its own events; the merged streams drive the same window events as before.
  transport.events(onMessage, eventsUrl);
  window.addEventListener('popstate', () => emit('web-page', pageFromUrl()));
  window.addEventListener('storage', event => { if (event.key === prefsKey) prefsChanged(); });
  for (const query of ['(prefers-color-scheme: dark)', '(prefers-reduced-motion: reduce)']) matchMedia(query).addEventListener('change', prefsChanged);
  prefsChanged();
  return {
    onTicketActivityChanged: cb => listen('ticket-activity-changed', cb),
    ...createWorkspaceBridge(webRpc),
    platform: /Mac/.test(navigator.platform) ? 'darwin' : /Win/.test(navigator.platform) ? 'win32' : 'linux',
    initialAppearance: appearance(), getAppearance: async () => appearance(), onAppearanceChanged: cb => listen('web-appearance', cb),
    navigate: async (page, options) => {
      if (!isShellPage(page)) throw new Error('无效页面');
      const current = pageFromUrl();
      if (page !== current) {
        const url = workspacePageUrl(page, new URL(location.href));
        // Selecting a DM from the compact channel directory already creates its first history level.
        const dm = document.documentElement.dataset.layout === 'compact' && page === 'dm' && current === 'channel';
        restoreDetail();
        if (options?.replace) history.replaceState(null, '', url);
        else history.pushState(dm ? { wyStack: 1 } : null, '', url);
      }
      emit('web-page', page);
    },
    onViewChanged: cb => { cb(pageFromUrl()); return listen('web-page', cb); },
    getSettings: async () => {
      const [health, status] = await Promise.all([ping(), transport.workspaceStatus()]);
      const version = health.identity?.version ?? '';
      return buildSettingsSnapshot({ endpoint: transport.defaultBase(), workspace: workspace(status), wrenyardVersion: version,
        readHealth: async () => ({ connected: health.ok, runtimeMode: health.identity?.mode, uptimeMs: health.uptimeMs }),
      });
    },
    getStorageUsage: refresh => webRpc('storage.usage', { refresh: !!refresh }),
    getDaemon: async () => {
      const started = performance.now();
      const endpoint = transport.defaultBase();
      try {
        const health = await webRpc<HealthPingResult>('health.ping', {}, AbortSignal.timeout(5000));
        return { mode: 'connected', endpoint, state: health.ok === true ? 'running' : 'unavailable',
          version: health.identity?.version, latencyMs: Math.round(performance.now() - started) };
      } catch (error) {
        return { mode: 'connected', endpoint, state: 'unavailable', message: error instanceof Error ? error.message : '连接失败' };
      }
    },
    onDaemonChanged: cb => listen('web-daemon', cb),
    saveWorkspace: async path => {
      const result = await webRpc<{ ok: boolean; message?: string; workspace_root?: string }>('workspace.switch', { root: path });
      if (!result.ok) throw new Error(result.message);
      const status = await transport.workspaceStatus(true);
      emit('web-daemon');
      return workspace(status);
    },
    openExternal,
    agent: webRpc,
    getPreferences: async () => preferences(), setPreference: async (id, value) => {
      if (!isPreferenceId(id) || !validatePreferenceValue(id, value)) throw new Error('无效设置');
      if (id === 'notifications.enabled' && value === true) await requestPermission();
      localStorage.setItem(prefsKey, JSON.stringify({ ...JSON.parse(localStorage.getItem(prefsKey) ?? '{}'), [id]: value })); prefsChanged();
      if (id === 'notifications.enabled') await syncPush().catch(() => undefined);
      return preferences();
    }, onPreferencesChanged: cb => listen('web-preferences', cb),
  };
}
