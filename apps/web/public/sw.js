// Renaissance app shell, from this device (speed pass, 2026-12-05). A returning visit opens the page
// and its scripts from the cache, with no round trip before the first paint; the page is fetched
// again in the background, so a new build shows on the visit after it lands. Only this player's own
// page and hashed /assets/ files are kept: the hub, the FLAC proxy and the media server are never
// touched. Remove the registration (src/lib/sw.ts) to go back to the network every time.
const CACHE = 'renaissance-shell-v1';
const PAGE = '/';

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
  if (url.pathname.startsWith('/assets/')) event.respondWith(cacheFirst(request, url));
});

async function shell(event) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(PAGE);
  const fresh = fetch(PAGE, { cache: 'no-cache' }).then(async (response) => {
    if (response.ok && isType(response, 'text/html')) {
      const html = await response.clone().text();
      const before = cached ? await cached.clone().text() : '';
      await cache.put(PAGE, response.clone());
      // Scripts neither the page shown now nor the new one names go; the page still loading
      // from the old copy keeps everything it names.
      if (before && before !== html) await prune(cache, [before, html]);
    }
    return response;
  });
  if (cached) {
    event.waitUntil(fresh.catch(() => undefined));
    return cached;
  }
  return fresh;
}

/** A hashed file never changes: from the cache when held, else fetched and kept if it is what it says. */
async function cacheFirst(request, url) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  const wanted = url.pathname.endsWith('.css')
    ? 'text/css'
    : url.pathname.endsWith('.js')
      ? 'javascript'
      : '';
  // Never keep a page under a script's name (a server that answers a missing file with the page).
  if (response.ok && (!wanted || isType(response, wanted)))
    await cache.put(request, response.clone());
  return response;
}

function isType(response, part) {
  return (response.headers.get('content-type') || '').includes(part);
}

async function prune(cache, pages) {
  const named = new Set(
    pages.flatMap((html) => [...html.matchAll(/\/assets\/[^"'\s)]+/g)].map((m) => m[0])),
  );
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/assets/') && !named.has(path)) await cache.delete(request);
  }
}
