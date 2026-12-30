// Quartz Mail Service Worker — enables PWA installability & Web Push notifications.

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Network pass-through fetch handler (required for Chrome PWA installability;
// intentionally avoids caching dynamic JMAP API/SSE responses).
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.pathname.includes('/api/')) return;
  event.respondWith(fetch(event.request));
});

self.addEventListener('push', (event) => {
  let data = {
    title: 'Quartz Mail',
    body: 'New update',
    url: './',
    tag: 'quartz-mail',
    requireInteraction: false,
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      data = { ...data, ...parsed };
    } catch {
      const text = event.data.text();
      if (text) data.body = text;
    }
  }

  event.waitUntil(
    self.registration.showNotification(data.title || 'Quartz Mail', {
      body: data.body || '',
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag: data.tag || 'quartz-mail',
      requireInteraction: Boolean(data.requireInteraction),
      data: { url: data.url || './' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || './';

  event.waitUntil(
    (async () => {
      const resolved = new URL(targetUrl, self.registration.scope).href;
      const isExternal = new URL(resolved).origin !== self.location.origin;
      if (isExternal) {
        await self.clients.openWindow(resolved);
        return;
      }

      const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windowClients) {
        if (client.url.startsWith(self.registration.scope)) {
          await client.focus();
          if ('navigate' in client && client.url !== resolved) {
            await client.navigate(resolved).catch(() => {});
          }
          return;
        }
      }
      await self.clients.openWindow(resolved);
    })(),
  );
});
