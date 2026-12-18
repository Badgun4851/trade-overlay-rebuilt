const CACHE_NAME = 'trade-overlay-clean-v74b';

const ASSETS = [
  '/',
  '/index.html',
  '/css/styles.css?v=37',
  '/js/app.js?v=74',
  '/js/tactics.js?v=1',
  '/js/kalshi.js?v=11',
  '/js/scalper.js?v=14',
  '/js/watcher.js?v=2',
  '/js/bot.js?v=8',
  '/js/live.js?v=15',
  '/js/auth.js?v=5',
  '/manifest.json',
  '/icons/icon-192.svg',
  '/icons/icon-512.svg'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/mcp')) return;
  event.respondWith((async () => {
    // Network-first: a stale cached bundle must never block a fresh deploy.
    try {
      const res = await fetch(event.request);
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)).catch(() => {});
      }
      return res;
    } catch (_) {
      const cached = await caches.match(event.request);
      return cached || new Response('offline', { status: 503 });
    }
  })());
});