import { defaultNotificationKinds, isSavedNotificationKinds, notificationFiltersVersion, upgradeNotificationFilters, type NotificationKind, type WebNotification, type WebPushStatus } from '@wrenyard/protocol/web-push';
import { apiFetch, emit } from './web-transport';

export const webPreferencesKey = 'wrenyard.web.preferences';
const deviceKey = 'wrenyard.web.pushDevice';
const filtersKey = 'wrenyard.web.notificationFilters';
const filtersVersionKey = `${filtersKey}Version`;
const requestTimeout = 15000;

// Hidden mobile pages can be suspended with an apparently open SSE socket.
export function eventsUrl() {
  const device = document.visibilityState === 'visible' && localStorage.getItem(deviceKey);
  return device ? `/api/events?device=${encodeURIComponent(device)}` : '/api/events';
}
function setDevice(value: string) {
  if ((localStorage.getItem(deviceKey) ?? '') === value) return;
  if (value) localStorage.setItem(deviceKey, value);
  else localStorage.removeItem(deviceKey);
  window.dispatchEvent(new Event('web-device-changed'));
}

let registration: Promise<ServiceWorkerRegistration> | undefined;
function worker() {
  if (!navigator.serviceWorker) throw new Error('当前浏览器无法注册系统通知');
  registration ??= Promise.race([
    navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready),
    new Promise<never>((_, reject) => {
      const signal = AbortSignal.timeout(requestTimeout);
      signal.addEventListener('abort', () => reject(new Error('通知服务工作线程启动超时')), { once: true });
    }),
  ]).catch(error => {
    registration = undefined;
    throw error;
  });
  return registration;
}

let syncError = '';
function reportSync(error?: unknown) {
  syncError = error instanceof Error ? error.message : error === undefined ? '' : String(error);
  emit('web-push-change');
}

export function installWebWorker() { void worker().catch(reportSync); }
export function notificationFilters(): NotificationKind[] {
  try {
    const version = Number(localStorage.getItem(filtersVersionKey));
    for (const source of (version >= 4 ? [version] : [3, 2, 1])) {
      const key = source === 2 || source === 3 ? `${filtersKey}.v${source}` : filtersKey;
      const saved: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
      if (isSavedNotificationKinds(saved)) {
        const filters = upgradeNotificationFilters(saved, source);
        if (source < notificationFiltersVersion) {
          try { saveFilters(filters); } catch { /* Keep the migrated selection in this read. */ }
        }
        return filters;
      }
    }
  } catch { /* A malformed preference falls back to the defaults. */ }
  return [...defaultNotificationKinds];
}
export function saveFilters(filters: NotificationKind[]) {
  localStorage.setItem(filtersKey, JSON.stringify(filters));
  localStorage.setItem(filtersVersionKey, String(notificationFiltersVersion));
}
export function webPermission(): NotificationPermission | 'unsupported' {
  return typeof window.Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export async function requestPermission() {
  if (webPermission() === 'unsupported' || !navigator.serviceWorker) throw new Error('此浏览器不支持系统通知。iPhone 请从主屏幕打开应用。');
  if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') throw new Error('请在浏览器或系统设置中允许通知');
}

export async function showOnline(notification: WebNotification) {
  const filters = notificationFilters();
  if (webPermission() !== 'granted' || notification.kind === 'test' || (notification.kind === 'bot.alert' ? filters.length === 0 : !filters.includes(notification.kind))) return;
  if (document.visibilityState === 'visible' && document.hasFocus()) {
    emit('web-notification', { id: notification.id, level: 'info', title: notification.title, body: notification.body });
    return;
  }
  if (document.visibilityState !== 'visible' && localStorage.getItem(deviceKey)) return;
  const registration = await worker();
  await registration.showNotification(notification.title, { body: notification.body, tag: notification.tag,
    icon: '/icon-192.png', data: { id: notification.id, url: notification.url } });
}

async function pushRequest(path: string, method: string, body: unknown) {
  let res: Response;
  try {
    res = await apiFetch(`/api/push/${path}`, { method, signal: AbortSignal.timeout(requestTimeout),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error('连接 Daemon 通知服务超时');
    throw new Error('无法连接 Daemon 通知服务，请检查网络和登录状态');
  }
  if (res.status === (path === 'subscribe' ? 204 : 200)) return res;
  if (res.status === 401 || res.status === 403) throw new Error(`Daemon 通知请求未获授权（HTTP ${res.status}）`);
  if (path === 'subscribe' && res.status === 400) throw new Error('Daemon 拒绝了浏览器的推送订阅（HTTP 400）');
  if (path === 'subscribe' && res.status === 500) throw new Error('Daemon 无法保存推送订阅（HTTP 500）');
  throw new Error(`Daemon 通知请求失败（HTTP ${res.status}）`);
}

async function browserSubscription() {
  const { pushManager } = await worker();
  if (!pushManager) throw new Error('此浏览器不支持离线推送');
  return { pushManager, subscription: await pushManager.getSubscription() };
}

async function subscriptionKey() {
  const res = await apiFetch('/api/push/vapid-public-key', { signal: AbortSignal.timeout(requestTimeout) });
  if (!res.ok) throw new Error(`无法读取推送公钥（HTTP ${res.status}）`);
  const { publicKey } = await res.json();
  if (typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]{87}$/.test(publicKey)) throw new Error('Daemon 返回的推送公钥无效');
  return Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0));
}

let localQueue = Promise.resolve<unknown>(undefined);
async function withPushLock<T>(run: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request('wrenyard.web.push', run);
  const next = localQueue.then(run);
  localQueue = next.catch(() => undefined);
  return next;
}

let prepared: { pushManager: PushManager; applicationServerKey: Uint8Array<ArrayBuffer> } | undefined;
let gestureSubscription: Promise<PushSubscription> | undefined;

function subscribeInGesture() {
  if (!prepared || gestureSubscription || webPermission() !== 'granted') return;
  const { pushManager, applicationServerKey } = prepared;
  // WebKit can require a fresh user gesture when creating the browser subscription.
  gestureSubscription = pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  void gestureSubscription.catch(() => undefined);
}

export function syncPush() {
  return withPushLock(reconcilePush).then(subscription => {
    reportSync();
    return subscription;
  }, error => {
    reportSync(error);
    throw error;
  });
}

async function reconcilePush() {
  const enabled = JSON.parse(localStorage.getItem(webPreferencesKey) ?? '{}')['notifications.enabled'] === true;
  try {
    const pending = gestureSubscription;
    if (pending) {
      try { await pending } finally { if (gestureSubscription === pending) gestureSubscription = undefined; }
    }
    let { pushManager, subscription } = await browserSubscription();
    if (!enabled || webPermission() !== 'granted') {
      if (subscription) {
        try { await pushRequest('subscribe', 'DELETE', { endpoint: subscription.endpoint }); }
        finally { await subscription.unsubscribe(); }
      }
      return null;
    }
    const applicationServerKey = await subscriptionKey();
    const previousKey = subscription?.options.applicationServerKey;
    if (subscription && (!previousKey || previousKey.byteLength !== applicationServerKey.length ||
        !new Uint8Array(previousKey).every((byte, index) => byte === applicationServerKey[index]))) {
      await pushRequest('subscribe', 'DELETE', { endpoint: subscription.endpoint });
      await subscription.unsubscribe();
      subscription = null;
    }
    if (!subscription) {
      prepared = { pushManager, applicationServerKey };
      subscription = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    }
    prepared = undefined;
    const { keys } = subscription.toJSON();
    await pushRequest('subscribe', 'POST', { endpoint: subscription.endpoint, keys, filters: notificationFilters(), filtersVersion: notificationFiltersVersion });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subscription.endpoint));
    setDevice(Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(''));
    return subscription;
  } catch (error) {
    setDevice('');
    if (error instanceof Error && error.name === 'NotAllowedError') throw new Error('浏览器未创建推送订阅，请点击「发送测试通知」重试，或在系统设置中检查通知权限');
    throw error;
  } finally {
    if (!enabled || webPermission() !== 'granted') setDevice('');
  }
}

async function pushStatus(path: 'status' | 'test', endpoint: string): Promise<WebPushStatus> {
  const response = await pushRequest(path, 'POST', { endpoint });
  const result = await response.json().catch(() => undefined);
  if (typeof result?.registered !== 'boolean') throw new Error('Daemon 返回的通知状态无效');
  return result;
}

export async function readWebPushStatus(): Promise<WebPushStatus & { error: string }> {
  if (webPermission() === 'unsupported') return { registered: false, error: syncError };
  const { subscription } = await browserSubscription();
  if (!subscription) return { registered: false, error: syncError };
  return { ...await pushStatus('status', subscription.endpoint), error: syncError };
}

export async function sendWebPushTest(): Promise<WebPushStatus> {
  subscribeInGesture();
  await requestPermission();
  const subscription = await syncPush();
  if (!subscription) throw new Error('请先开启系统通知');
  return pushStatus('test', subscription.endpoint);
}
