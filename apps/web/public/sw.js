// Renaissance app shell, from this device (speed pass, 2026-12-05). A returning visit opens the page
// and its scripts from the cache, with no round trip before the first paint; the page is fetched
// again in the background, so a new build shows on the visit after it lands. Only this player's own
// page and hashed /assets/ files are kept: the hub, the FLAC proxy and the media server are never
// touched. Delete this file's registration (src/lib/sw.ts) to go back to the network every time.
const CACHE = 'renaissance-shell-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith(shell(event));
    return;
  }
  if (url.pathname.startsWith('/assets/')) event.respondWith(cacheFirst(request));
});

async function shell(event) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match('/');
  const fresh = fetch('/', { cache: 'no-cache' }).then(async (response) => {
    if (response.ok) {
      const html = await response.clone().text();
      await cache.put('/', response.clone());
      await prune(cache, html);
    }
    return response;
  });
  if (cached) {
    event.waitUntil(fresh.catch(() => undefined));
    return cached;
  }
  return fresh;
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

/** Scripts of builds the new page no longer names go; lazily loaded chunks of this build stay. */
async function prune(cache, html) {
  const entry = /\/assets\/index-[^"']+\.js/.exec(html)?.[0];
  if (!entry) return;
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/assets/index-') && path.endsWith('.js') && path !== entry) {
      await cache.delete(request);
    }
  }
}
