self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

// SSE messages from several tabs and a provider push may carry the same event.
let pending = Promise.resolve()
async function show(message, push) {
  if (!message?.id || !message.tag || !message.title) return
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  // Browsers require a user-visible notification for every delivered Web Push.
  // A visible SSE client handles its device locally, before the daemon fans out push.
  if (!push && windows.some(client => client.focused && client.visibilityState === 'visible')) return
  const current = await self.registration.getNotifications({ tag: message.tag })
  if (!push && current.some(item => item.data?.id === message.id)) return
  await self.registration.showNotification(message.title, { body: message.body, tag: message.tag,
    icon: '/icon-192.png', data: { id: message.id, url: message.url } })
}
function enqueue(event, message) {
  pending = pending.catch(() => {}).then(() => show(message, event.type === 'push'))
  event.waitUntil(pending)
}
self.addEventListener('push', event => { if (event.data) enqueue(event, event.data.json()) })

// Authenticated media stream proxy: maps ephemeral same-origin URLs to verified node media endpoints so
// `<video>` streams via native HTTP Range requests without buffering whole files into JS RAM.
const MEDIA_STREAM_PREFIX = '/__wy_media_stream/'
const MAX_MEDIA_STREAMS = 16
const MAX_REVOKED_STREAMS = 64
const MEDIA_STREAM_IDLE_TTL_MS = 10 * 60 * 1000
const MEDIA_STREAM_MAX_TTL_MS = 60 * 60 * 1000
const REVOKED_STREAM_TTL_MS = 60 * 1000
const STREAM_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/
const EVIDENCE_MEDIA_PATH = /^\/api\/evidence\/[A-Z][A-Z0-9]+-\d+\/[a-f0-9]{64}$/
const CHANNEL_MEDIA_PATH = /^\/api\/channel-media\/[A-Za-z0-9_-]{1,64}\/[^/]+\/[a-f0-9]{64}$/
const MESH_NODE_PREFIX = /^\/n\/([^/]+)(\/api\/(?:evidence|channel-media)\/.+)$/
const ALLOWED_DESTINATIONS = new Set(['', 'video', 'audio'])
const BLOCKED_CONTENT_TYPES = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml'])
const mediaStreams = new Map()
const revokedStreams = new Map()

function isVerifiedMediaUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 2048 || /[\r\n\0\\]/.test(rawUrl)) return false
  let parsed
  try { parsed = new URL(rawUrl) } catch { return false }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
  const rawPathStart = rawUrl.indexOf('/', rawUrl.indexOf('://') + 3)
  const rawPath = rawPathStart === -1 ? '' : rawUrl.slice(rawPathStart)
  if (rawPath !== parsed.pathname) return false
  for (const segment of parsed.pathname.split('/').slice(1)) {
    let decoded
    try { decoded = decodeURIComponent(segment) } catch { return false }
    if (!decoded || decoded === '.' || decoded === '..' || /[/\\\0]/.test(decoded)) return false
  }
  let mediaPath = parsed.pathname
  const mesh = MESH_NODE_PREFIX.exec(mediaPath)
  if (mesh) {
    if (decodeURIComponent(mesh[1]).includes(':')) return false
    mediaPath = mesh[2]
  }
  return EVIDENCE_MEDIA_PATH.test(mediaPath) || CHANNEL_MEDIA_PATH.test(mediaPath)
}

function pruneMediaStreams(now = Date.now()) {
  for (const [id, entry] of mediaStreams) {
    if (now > entry.expiresAt || now > entry.maxExpiresAt) mediaStreams.delete(id)
  }
  for (const [id, expiresAt] of revokedStreams) {
    if (now > expiresAt) revokedStreams.delete(id)
  }
}

async function pruneDeadClientStreams() {
  if (!self.clients || typeof self.clients.matchAll !== 'function') return
  let hasOwned = false
  for (const entry of mediaStreams.values()) {
    if (entry.clientId) { hasOwned = true; break }
  }
  if (!hasOwned) return
  try {
    const clients = await self.clients.matchAll({ includeUncontrolled: true })
    const liveIds = new Set(clients.map(client => client.id).filter(Boolean))
    for (const [id, entry] of mediaStreams) {
      if (entry.clientId && !liveIds.has(entry.clientId)) mediaStreams.delete(id)
    }
  } catch { /* ignore */ }
}

function registerMediaStream(entry, clientId) {
  const now = Date.now()
  pruneMediaStreams(now)
  if (!entry || typeof entry.id !== 'string' || !STREAM_ID_PATTERN.test(entry.id)) return false
  if (revokedStreams.has(entry.id)) return false
  if (!isVerifiedMediaUrl(entry.url)) return false
  mediaStreams.delete(entry.id)
  mediaStreams.set(entry.id, {
    url: entry.url,
    token: typeof entry.token === 'string' ? entry.token : '',
    credentials: entry.credentials === 'include' ? 'include' : 'omit',
    clientId: typeof clientId === 'string' && clientId ? clientId : null,
    expiresAt: now + MEDIA_STREAM_IDLE_TTL_MS,
    maxExpiresAt: now + MEDIA_STREAM_MAX_TTL_MS,
  })
  while (mediaStreams.size > MAX_MEDIA_STREAMS) {
    mediaStreams.delete(mediaStreams.keys().next().value)
  }
  return true
}

function revokeMediaStream(id) {
  const now = Date.now()
  pruneMediaStreams(now)
  mediaStreams.delete(id)
  if (STREAM_ID_PATTERN.test(id)) {
    revokedStreams.delete(id)
    revokedStreams.set(id, now + REVOKED_STREAM_TTL_MS)
    while (revokedStreams.size > MAX_REVOKED_STREAMS) {
      revokedStreams.delete(revokedStreams.keys().next().value)
    }
  }
}

async function isClientAlive(clientId) {
  if (!clientId || !self.clients) return true
  if (typeof self.clients.get === 'function') {
    try { return Boolean(await self.clients.get(clientId)) } catch { return false }
  }
  if (typeof self.clients.matchAll === 'function') {
    try {
      const clients = await self.clients.matchAll({ includeUncontrolled: true })
      return clients.some(client => client.id === clientId)
    } catch { return false }
  }
  return true
}

self.addEventListener('message', event => {
  if (event.origin !== self.location.origin) return
  const data = event.data
  if (data?.type === 'web.notification') { enqueue(event, data.notification); return }
  if (data?.type === 'wy.media.register') {
    const clientId = event.source && typeof event.source.id === 'string' ? event.source.id : null
    const ok = registerMediaStream(data, clientId)
    event.ports?.[0]?.postMessage({ ok })
    if (ok && typeof event.waitUntil === 'function') event.waitUntil(pruneDeadClientStreams())
    else if (ok) void pruneDeadClientStreams()
    return
  }
  if (data?.type === 'wy.media.revoke' && typeof data.id === 'string') {
    revokeMediaStream(data.id)
  }
})

self.addEventListener('fetch', event => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || !url.pathname.startsWith(MEDIA_STREAM_PREFIX)) return
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    event.respondWith(new Response(null, { status: 405 }))
    return
  }
  const secFetchMode = (request.headers.get('sec-fetch-mode') || '').toLowerCase()
  const secFetchDest = (request.headers.get('sec-fetch-dest') || '').toLowerCase()
  const destination = typeof request.destination === 'string' ? request.destination : ''
  if (
    request.mode === 'navigate'
    || secFetchMode === 'navigate'
    || !ALLOWED_DESTINATIONS.has(destination)
    || (secFetchDest && !ALLOWED_DESTINATIONS.has(secFetchDest) && secFetchDest !== 'empty')
  ) {
    event.respondWith(new Response(null, { status: 403 }))
    return
  }
  const now = Date.now()
  pruneMediaStreams(now)
  const id = url.pathname.slice(MEDIA_STREAM_PREFIX.length)
  const entry = mediaStreams.get(id)
  if (!entry || now > entry.expiresAt || now > entry.maxExpiresAt) {
    mediaStreams.delete(id)
    event.respondWith(new Response(null, { status: 404 }))
    return
  }
  if (entry.clientId && event.clientId && event.clientId !== entry.clientId) {
    event.respondWith(new Response(null, { status: 403 }))
    return
  }
  entry.expiresAt = Math.min(entry.maxExpiresAt, now + MEDIA_STREAM_IDLE_TTL_MS)
  event.respondWith((async () => {
    if (!(await isClientAlive(entry.clientId))) {
      mediaStreams.delete(id)
      return new Response(null, { status: 404 })
    }
    const headers = new Headers()
    if (entry.token) headers.set('Authorization', `Bearer ${entry.token}`)
    const range = request.headers.get('range')
    if (range) headers.set('Range', range)
    const response = await fetch(entry.url, {
      method: request.method,
      headers,
      mode: 'cors',
      credentials: entry.credentials,
      redirect: 'error',
      signal: request.signal,
    })
    const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    if (BLOCKED_CONTENT_TYPES.has(contentType)) {
      try { await response.body?.cancel() } catch { /* ignore */ }
      return new Response(null, { status: 415 })
    }
    const responseHeaders = new Headers()
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'content-disposition']) {
      const value = response.headers.get(name)
      if (value) responseHeaders.set(name, value)
    }
    responseHeaders.set('X-Content-Type-Options', 'nosniff')
    responseHeaders.set('Content-Security-Policy', "sandbox; default-src 'none'")
    const body = request.method === 'HEAD' || response.status === 204 || response.status === 304 ? null : response.body
    return new Response(body, { status: response.status, statusText: response.statusText, headers: responseHeaders })
  })())
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil((async () => {
    const target = new URL(event.notification.data?.url ?? '/', self.location.origin)
    if (target.origin !== self.location.origin) return
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const exact = windows.find(client => client.url === target.href)
    if (exact) { await exact.focus(); return }
    const client = windows.find(client => !new URL(client.url).searchParams.has('panel'))
    const navigated = client && await client.navigate(target.href)
    if (navigated) await navigated.focus()
    else await self.clients.openWindow(target.href)
  })())
})
