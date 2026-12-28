import { createHash, ECDH, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { FileDurabilityError, FileMutationQueue, readOptionalText, replaceFile } from '../core/workspace/file-io.mts'
import { Agent } from 'node:https'
import { join } from 'node:path'
import webpush from 'web-push'
import { isSavedNotificationKinds, isTaskFlowKind, notificationFiltersVersion, taskFlowLabels, notificationTestBody, notificationTestTitle, upgradeNotificationFilters, type NotificationKind, type WebNotification, type WebPushDelivery, type WebPushStatus } from '@wrenyard/protocol/web-push'
import { TICKET_TYPES, ticketOutcomeLabels } from '@wrenyard/protocol/common'
import { MIN_ADMISSION_DISK_GB } from '@wrenyard/protocol/workspace'
import type { WrenyardEvent } from '../events/event-types.mts'
import { alertPreview, sendBark, type BarkLog } from '../daemon/services/bot-agents/alerts.mts'
import type { BotAlertsConfig } from '../config/types.mts'

const labels = { ...taskFlowLabels, 'ticket.escalated': '需要处理', 'rsi_update.failed': '更新失败' }

function systemSummary(kind: string, data: Record<string, unknown>) {
  if (kind === 'workspace_sync.failed') {
    if (data.status === 'conflict') return { title: '工作区同步冲突', body: '工作区变基已中止，请处理文件冲突以恢复多设备同步。' }
    if (data.category === 'push') return { title: '工作区同步失败', body: '本地更改未能推送到远端，请检查网络和仓库权限。' }
    return { title: '工作区同步失败', body: '请检查工作区同步状态，其他设备可能未收到最新更改。' }
  }
  if (kind === 'system.resource_brake' && data.reason === 'disk') {
    return { title: '磁盘空间不足', body: `可用磁盘空间低于 ${MIN_ADMISSION_DISK_GB} GB，已暂停启动新任务。` }
  }
  let reason = '系统资源紧张'
  if (data.reason === 'swap') reason = '交换空间用量增长过快'
  if (data.reason === 'memory') reason = '内存占用过高'
  if (data.reason === 'cpu') reason = 'CPU 负载过高'
  if (data.reason === 'sampler') reason = '资源采样连续失败'
  if (kind === 'system.resource_brake') return { title: '新任务启动已暂停', body: `暂停已超过 10 分钟，当前原因是${reason}。` }
  return { title: '系统性能瓶颈', body: `${reason}，已暂停启动新任务。` }
}

export function eventNotification(event: WrenyardEvent, envName = '啾啾工坊'): WebNotification | undefined {
  const { id, data = {} } = event
  const kind: string = event.kind
  if (kind === 'workspace_sync.failed' || kind === 'system.resource_brake' || kind === 'system.resource_pressure') {
    const node = /^[\p{L}\p{N}_. -]{1,48}$/u.test(envName) ? envName : '啾啾工坊'
    const { title, body } = systemSummary(kind, data)
    return { id, kind, title: `${node} · ${title}`, body, tag: id, url: '/settings' }
  }
  if (kind === 'bot.alert') {
    const { botId, title, detail, app, channelId, messageId, threadRootId } = data
    if (app === false || typeof botId !== 'string' || typeof title !== 'string' || typeof detail !== 'string') return
    const hasChannel = typeof channelId === 'string' && channelId.length > 0
    const query = new URLSearchParams({ id: hasChannel ? channelId : botId })
    if (hasChannel && typeof threadRootId === 'string' && threadRootId.length > 0) query.set('thread', threadRootId)
    if (typeof messageId === 'string' && messageId.length > 0) query.set('message', messageId)
    const fallback = hasChannel ? '请打开工坊频道查看详情。' : '请打开工坊私聊查看详情。'
    return { id, kind: 'bot.alert', title: alertPreview(title, 40, '工坊巡检提醒'),
      body: alertPreview(detail, 120, fallback), tag: id, url: `${hasChannel ? '/channel' : '/dm'}?${query}` }
  }
  if (kind === 'channel.bot_message') {
    const { channelId, channelName, botName, threadRootId, summary, decision } = data
    if (typeof channelId !== 'string' || typeof channelName !== 'string' || typeof botName !== 'string' || typeof threadRootId !== 'string' || typeof summary !== 'string') return
    const query = new URLSearchParams({ id: channelId, thread: threadRootId, message: id })
    const channelTitle = `#${channelName}`
    const title = decision === true ? `需要关注 · ${channelTitle}` : botName === channelTitle ? channelTitle : `${channelTitle} · ${botName}`
    return { id, kind: decision === true ? 'review' : 'channel.bot_message', title,
      body: summary, tag: `channel:${channelId}:${id}`, url: `/channel?${query}` }
  }
  const status = data.status
  const key = data.key ?? data.ticketKey
  const ticket = typeof key === 'string' && /^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/.test(key) ? key : undefined
  if (!ticket && kind !== 'rsi_update.failed') return
  let category: NotificationKind
  let ticketPage = 'board'
  if (kind === 'ticket.status_changed') {
    if (!isTaskFlowKind(status)) return
    const ticketType = TICKET_TYPES.find(type => type === data.ticketType)
    if (status === 'done' && ticketType && ticket) {
      const closed = data.resolution === 'wontfix' || data.resolution === 'duplicate'
      const title = ticketOutcomeLabels[ticketType][closed ? 'closed' : 'done']
      const outcome = ticketType === 'story' ? 'story.done' : ticketType === 'bug' && !data.storyKey ? 'bug.done' : 'done'
      const page = ticketType === 'story' || ticketType === 'epic' ? 'board' : 'tasks'
      return { id, kind: outcome, ticketType, title: `${title} · ${ticket}`, body: String(data.title ?? '').slice(0, 180),
        tag: `ticket:${ticket}`, url: `/${page}?ticket=${ticket}` }
    }
    if (data.type !== undefined && data.type !== 'story') {
      if (data.type !== 'task' && data.type !== 'subtask' && data.type !== 'bug') return
      ticketPage = 'tasks'
    }
    category = status
  } else if (kind === 'ticket.escalated') category = 'ticket.escalated'
  else if (kind === 'rsi_update.failed') category = 'rsi_update.failed'
  else return
  if (ticket && kind === 'ticket.escalated' && data.reason === 'review_requested') {
    return { id, kind: category, title: `需要你验收：${String(data.title ?? ticket).slice(0, 150)}`,
      body: '请到频道话题回复，告诉项目 Bot 如何处理。', tag: `review:${ticket}`, url: `/needs-review?ticket=${ticket}` }
  }
  const channel = typeof data.channelId === 'string' ? data.channelId : undefined
  return { id, kind: category, title: `${ticket ?? '啾啾工坊'} · ${labels[category]}`,
    body: String(data.title ?? data.reason ?? data.message ?? '').slice(0, 180), tag: ticket ? `ticket:${ticket}` : `rsi_update:${channel ?? 'failed'}`,
    url: ticket ? `/${ticketPage}?ticket=${ticket}` : channel ? `/channel?id=${encodeURIComponent(channel)}` : '/settings' }
}

export async function sendOutcomeBark(
  notification: WebNotification,
  resolution: unknown,
  bark: BotAlertsConfig['bark'],
  log?: BarkLog,
) {
  if (!bark?.enabled || resolution === 'wontfix' || resolution === 'duplicate') return
  if (notification.kind !== 'story.done' && notification.kind !== 'bug.done') return
  await sendBark({ severity: 'warning', title: notification.title, text: notification.body }, bark, log)
}

type Device = webpush.PushSubscription & { filters: NotificationKind[] }

export function endpointHost(endpoint: string) {
  const url = new URL(endpoint)
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
    !/^(?:fcm\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.apple\.com|(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com)$/.test(url.hostname)) throw new Error('Invalid push service')
  return url.hostname
}

export function pushTransport(endpoint: string, direct: Agent) {
  const proxy = endpointHost(endpoint) === 'fcm.googleapis.com' && (process.env.HTTPS_PROXY || process.env.https_proxy)
  return proxy ? { proxy } : { agent: direct }
}

// Unversioned subscription requests can still come from a v6 page after the store has migrated.
export function parseDevice(input: Partial<webpush.PushSubscription> & { filters?: unknown; filtersVersion?: number }, version = input?.filtersVersion ?? 6): Device {
  if (typeof input?.endpoint !== 'string' || !input.keys) throw new Error('Invalid subscription')
  endpointHost(input.endpoint)
  const { auth, p256dh } = input.keys
  if (typeof auth !== 'string' || typeof p256dh !== 'string' || !/^[A-Za-z0-9_-]{22}(?:==)?$/.test(auth) || !/^[A-Za-z0-9_-]{87}=?$/.test(p256dh)) throw new Error('Invalid push keys')
  const point = Buffer.from(p256dh, 'base64url')
  ECDH.convertKey(point, 'prime256v1')
  const filters = input.filters ?? undefined
  if (filters !== undefined && !isSavedNotificationKinds(filters)) throw new Error('Invalid filters')
  return { endpoint: input.endpoint, keys: { auth: Buffer.from(auth, 'base64url').toString('base64url'), p256dh: point.toString('base64url') },
    filters: upgradeNotificationFilters(filters, version) }
}

type PushLog = (level: 'info' | 'warn', message: string, fields: Record<string, unknown>) => void

function deviceId(endpoint: string) { return createHash('sha256').update(endpoint).digest('hex') }

export function pushErrorCode(error: unknown) {
  if (error instanceof Error && error.message === 'Socket timeout') return 'ETIMEDOUT'
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : undefined
}

const pushWrites = new FileMutationQueue()

function storeClosedError() {
  return Object.assign(new Error('Web Push store is closed'), { code: 'store_closed' })
}

export class WebPushStore {
  private readonly deliveries = new Map<string, WebPushDelivery>()
  // An explicit direct agent also bypasses Node's optional global env-proxy agent for APNs.
  private readonly direct = new Agent({ keepAlive: true })
  private readonly writes = new Set<Promise<void>>()
  private closed = false

  private constructor(private readonly path: string, private readonly vapid: webpush.VapidKeys,
    private devices: Device[], private readonly log: PushLog) {}

  static async open(root: string, log: PushLog): Promise<WebPushStore> {
    await mkdir(root, { recursive: true, mode: 0o700 })
    const keys = join(root, 'web-push-vapid.json')
    const vapid = await pushWrites.run(keys, async () => {
      const existing = await readOptionalText(keys)
      if (existing !== null) return JSON.parse(existing) as webpush.VapidKeys
      const generated = webpush.generateVAPIDKeys()
      await replaceFile(keys, JSON.stringify(generated))
      return generated
    })
    const path = join(root, 'web-push-subscriptions.json')
    return pushWrites.run(path, async () => {
      const saved = JSON.parse(await readOptionalText(path) ?? '[]')
      const version = Array.isArray(saved) ? 1 : saved.version
      const devices: Device[] = Array.isArray(saved) ? saved : saved.devices
      const store = new WebPushStore(path, vapid, devices.map(input => parseDevice(input, version)), log)
      try {
        if (devices.length && version < notificationFiltersVersion) await store.replace(store.devices)
        return store
      } catch (error) {
        await store.close()
        throw error
      }
    })
  }

  get publicKey() { return this.vapid.publicKey }

  private runWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = pushWrites.run(this.path, task)
    const done: Promise<void> = run.then(() => undefined, () => undefined).then(() => {
      this.writes.delete(done)
    })
    this.writes.add(done)
    return run
  }

  private async replace(devices: Device[]) {
    try {
      await replaceFile(this.path, JSON.stringify({ version: notificationFiltersVersion, devices }))
    } catch (error) {
      if (error instanceof FileDurabilityError) this.devices = devices
      throw error
    }
    this.devices = devices
  }

  subscribe(device: Device) {
    if (this.closed) return Promise.reject(storeClosedError())
    return this.runWrite(async () => {
      if (this.closed) throw storeClosedError()
      const previous = this.devices.find(old => old.endpoint === device.endpoint)
      if (previous && previous.keys.auth === device.keys.auth && previous.keys.p256dh === device.keys.p256dh &&
        previous.filters.length === device.filters.length && previous.filters.every(kind => device.filters.includes(kind))) return
      await this.replace([...this.devices.filter(old => old.endpoint !== device.endpoint), device])
      this.log('info', 'Web Push subscription saved', { host: endpointHost(device.endpoint) })
    })
  }

  remove(endpoint: string, expected?: Device) {
    if (this.closed) return expected === undefined ? Promise.reject(storeClosedError()) : Promise.resolve()
    return this.runWrite(async () => {
      if (this.closed) {
        if (expected === undefined) throw storeClosedError()
        return
      }
      const current = this.devices.find(device => device.endpoint === endpoint)
      if (expected !== undefined && current !== expected) return
      if (current) await this.replace(this.devices.filter(device => device !== current))
      this.deliveries.delete(endpoint)
    })
  }

  status(endpoint: string): WebPushStatus {
    return { registered: this.devices.some(device => device.endpoint === endpoint), lastDelivery: this.deliveries.get(endpoint) }
  }

  async test(endpoint: string): Promise<WebPushStatus> {
    if (this.closed) return this.status(endpoint)
    const device = this.devices.find(device => device.endpoint === endpoint)
    if (!device) return this.status(endpoint)
    const id = randomUUID()
    const lastDelivery = await this.send(device, { id, kind: 'test', title: notificationTestTitle,
      body: notificationTestBody, tag: `test:${id}`, url: '/settings' })
    return { ...this.status(endpoint), lastDelivery }
  }

  async close(): Promise<void> {
    this.closed = true
    this.direct.destroy()
    while (this.writes.size > 0) await Promise.all([...this.writes])
  }

  private record(device: Device, notification: WebNotification, delivery: Omit<WebPushDelivery, 'kind' | 'at'>) {
    const result = { ...delivery, kind: notification.kind, at: new Date().toISOString() }
    const current = this.devices.find(current => current.endpoint === device.endpoint)
    if (current === device || (!current && delivery.outcome === 'expired')) {
      this.deliveries.delete(device.endpoint)
      this.deliveries.set(device.endpoint, result)
      // Limit retained diagnostics, including for devices removed by the provider.
      if (this.deliveries.size > 256) this.deliveries.delete(this.deliveries.keys().next().value!)
    }
    this.log(delivery.outcome === 'failed' || delivery.outcome === 'expired' ? 'warn' : 'info', 'Web Push delivery', {
      id: notification.id, host: endpointHost(device.endpoint), ...result,
    })
    return result
  }

  private async send(device: Device, notification: WebNotification) {
    try {
      const response = await webpush.sendNotification(device, JSON.stringify(notification), { timeout: 10000, TTL: 3600,
        ...pushTransport(device.endpoint, this.direct), vapidDetails: { ...this.vapid, subject: 'https://github.com/wrenyard/wrenyard' } })
      if (this.closed) return { outcome: 'accepted' as const, status: response.statusCode, kind: notification.kind, at: new Date().toISOString() }
      return this.record(device, notification, { outcome: 'accepted', status: response.statusCode })
    } catch (error) {
      const status = (error as Partial<webpush.WebPushError> | undefined)?.statusCode
      const expired = status === 404 || status === 410
      if (expired && !this.closed) {
        try { await this.remove(device.endpoint, device) }
        catch (cause) { this.log('warn', 'Web Push expired subscription removal failed', { code: pushErrorCode(cause) }) }
      }
      if (this.closed) {
        return { outcome: expired ? 'expired' as const : 'failed' as const, status, code: pushErrorCode(error), kind: notification.kind, at: new Date().toISOString() }
      }
      return this.record(device, notification, { outcome: expired ? 'expired' : 'failed', status, code: pushErrorCode(error) })
    }
  }

  async dispatch(notification: WebNotification, online: ReadonlySet<string>) {
    if (this.closed || notification.kind === 'test') return
    const kind = notification.kind
    const devices = this.devices.filter(device => kind === 'bot.alert' ? device.filters.length > 0 : device.filters.includes(kind))
    if (devices.length === 0) {
      this.log('info', 'Web Push delivery skipped', { id: notification.id, kind, reason: this.devices.length ? 'filtered' : 'no_subscribers' })
      return
    }
    await Promise.all(devices.map(device => {
      if (online.has(deviceId(device.endpoint))) return this.record(device, notification, { outcome: 'online' })
      return this.send(device, notification)
    }))
  }
}
