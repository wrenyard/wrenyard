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
self.addEventListener('message', event => {
  if (event.origin === self.location.origin && event.data?.type === 'web.notification') enqueue(event, event.data.notification)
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
