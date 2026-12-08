/* Service worker: lets the app open with no internet.
 * Strategy: try the network first (so updates arrive), fall back to the cached
 * copy after a short wait or when offline.
 * When you change any app file, bump CACHE_VERSION so phones drop the old copy.
 */
const CACHE_VERSION = 'ksci-costing-v2';
const APP_FILES = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];
const NETWORK_WAIT_MS = 3000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(cache => cache.addAll(APP_FILES.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // Only handle our own GET requests; sync POSTs to Google go straight out.
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_VERSION);
    const cached = await cache.match(req, { ignoreSearch: true }) ||
      (req.mode === 'navigate' ? await cache.match('./index.html') : undefined);

    const network = fetch(req).then(res => {
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    });

    if (!cached) return network;
    // Use the network if it answers quickly, otherwise the cached copy.
    const timeout = new Promise(resolve => setTimeout(() => resolve(cached), NETWORK_WAIT_MS));
    try {
      return await Promise.race([network.catch(() => cached), timeout]);
    } catch {
      return cached;
    }
  })());
});
