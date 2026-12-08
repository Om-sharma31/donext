/* DoNext service worker — makes the app work offline.
   Bump CACHE_VERSION whenever you change any app file so users get the update. */
const CACHE_VERSION = 'donext-cloud-v2';
const APP_FILES = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './ai.js',
  './planner.js',
  './game.js',
  './cloud-config.js',
  './cloud.js',
  './manifest.webmanifest',
  './icons/favicon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_VERSION).then((cache) => cache.addAll(APP_FILES)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Stale-while-revalidate: answer from the cache instantly, refresh the cache in the background.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  const network = fetch(req)
    .then(async (res) => {
      if (res && res.ok) {
        const copy = res.clone();
        const cache = await caches.open(CACHE_VERSION);
        await cache.put(req, copy);
      }
      return res;
    })
    .catch(() => null);
  event.waitUntil(network);

  event.respondWith((async () => {
    const cached = await caches.match(req, { ignoreSearch: true });
    if (cached) return cached;
    const res = await network;
    if (res) return res;
    if (req.mode === 'navigate') {
      const shell = await caches.match('./index.html');
      if (shell) return shell;
    }
    return Response.error();
  })());
});

// A push message from the server (reminder or announcement): always show it as a notification
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = {}; }
  const title = String(data.title || 'DoNext').slice(0, 80);
  const options = {
    body: String(data.body || '').slice(0, 300),
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    data: { url: './' },
  };
  if (data.tag) options.tag = String(data.tag).slice(0, 80);
  event.waitUntil(self.registration.showNotification(title, options));
});

// Tapping a reminder notification opens (or focuses) the app
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = all.find((c) => c.url.startsWith(self.registration.scope));
    if (existing) return existing.focus();
    return self.clients.openWindow('./');
  })());
});
