/* SMART BMSIT service worker: offline app shell + push notifications */
const CACHE = 'smartbmsit-v3';
const SHELL = ['/', '/index.html', '/style.css', '/app.js', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network first for the app shell (so updates show up), cache as offline fallback. API calls are never cached.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && !url.pathname.startsWith('/uploads/')) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('/index.html')))
  );
});

/* ---- tiny key/value store shared with the page (holds the login token for background pushes) ---- */
function idb() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('smartbmsit', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}
async function kvGet(key) {
  const db = await idb();
  return new Promise((resolve) => {
    const r = db.transaction('kv').objectStore('kv').get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => resolve(undefined);
  });
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let title = 'SMART BMSIT';
    let body = 'You have a new update. Open the app to see the details.';
    let issueId = null;
    let link = null;
    try {
      const token = await kvGet('token');
      if (token) {
        const res = await fetch('/api/notifications', { headers: { Authorization: `Bearer ${token}` } });
        if (res.ok) {
          const data = await res.json();
          const latest = data.notifications.find((n) => !n.is_read);
          if (latest) { title = latest.title; body = latest.message; issueId = latest.issue_id; link = latest.link || null; }
        }
      }
    } catch (e) { /* fall back to the generic text */ }
    await self.registration.showNotification(title, {
      body,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      tag: 'smartbmsit-update',
      renotify: true,
      vibrate: [200, 100, 200],
      data: { issueId, link }
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const issueId = event.notification.data && event.notification.data.issueId;
  const link = event.notification.data && event.notification.data.link;
  const target = link ? `/#${link}` : issueId ? `/#/issue/${issueId}` : '/#/alerts';
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of list) {
      if ('focus' in client) {
        await client.focus();
        client.postMessage({ type: 'goto', hash: target.slice(1) });
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
