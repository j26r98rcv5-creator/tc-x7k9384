// Service Worker للإشعارات: يعرض الإشعار مباشرة من حدث push،
// بدون الحاجة لأي إعدادات تصل من الصفحة (تعمل حتى والتطبيق مغلق).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (e) {
    try { payload = { data: { body: event.data.text() } }; } catch (e2) {}
  }
  const n = payload.notification || {};
  const d = payload.data || {};
  const title = n.title || d.title || 'سلسلة المهام';
  const body = n.body || d.body || 'لديك تحديث جديد';
  const url = d.url || './';
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      dir: 'rtl',
      lang: 'ar',
      tag: d.tag || 'task-chain-push',
      renotify: true,
      data: { url }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = (event.notification.data && event.notification.data.url) || './';
  const targetUrl = new URL(raw, self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
