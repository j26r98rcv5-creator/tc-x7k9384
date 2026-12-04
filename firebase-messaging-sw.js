importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');

let fcmInitialized = false;

function initFcm(config) {
  if (fcmInitialized || !config || !config.apiKey || !config.projectId) return;
  try {
    if (!firebase.apps.length) {
      firebase.initializeApp(config);
    }
    const messaging = firebase.messaging();
    messaging.onBackgroundMessage((payload) => {
      const n = payload.notification || {};
      const d = payload.data || {};
      const title = n.title || d.title || 'سلسلة المهام';
      const body = n.body || d.body || 'لديك تحديث جديد';
      const url = d.url || './';
      self.registration.showNotification(title, {
        body,
        dir: 'rtl',
        lang: 'ar',
        tag: d.tag || 'task-chain-push',
        data: { url }
      });
    });
    fcmInitialized = true;
  } catch (e) {
    console.warn('SW FCM init error:', e);
  }
}

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'INIT_FCM' && event.data.config) {
    initFcm(event.data.config);
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          if (targetUrl && targetUrl !== './') {
            try { client.navigate(targetUrl); } catch (e) {}
          }
          return client.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(targetUrl);
    })
  );
});
