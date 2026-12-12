// Renaissance app shell, from this device (speed pass, 2026-12-05, ADR 0014). A returning visit opens
// the page and its scripts from the cache, with no round trip before the first paint; the page is
// fetched again in the background, so a new build shows on the visit after it lands. Only this
// player's own page and hashed /assets/ files are kept: the hub, the FLAC proxy and the media server
// are never touched. To take it out, ship a sw.js that unregisters itself (removing the register
// call alone leaves installed copies running).
const CACHE = 'renaissance-shell-v1';
const PAGE = '/';
/** Files of earlier builds stay this long after the page that named them was replaced. */
const KEEP_OLD_MS = 7 * 24 * 60 * 60 * 1000;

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

// Offline mode (Q19) asks for the page and the files a page loaded before this worker controlled it
// (the first visit's scripts, the screens that work offline), so a reload without a connection opens.
// Only this origin's page and /assets/ files are taken; anything else in the list is ignored.
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'keep' || !Array.isArray(data.urls)) return;
  event.waitUntil(keep(data.urls).catch(() => undefined));
});

async function keep(urls) {
  const cache = await caches.open(CACHE);
  for (const href of urls) {
    if (typeof href !== 'string') continue;
    const url = new URL(href, self.location.origin);
    if (url.origin !== self.location.origin) continue;
    try {
      if (url.pathname === PAGE) {
        if (await cache.match(PAGE)) continue;
        const response = await fetch(PAGE, { cache: 'no-cache' });
        if (response.ok && !response.redirected && isType(response, 'text/html'))
          await cache.put(PAGE, response);
      } else if (url.pathname.startsWith('/assets/')) {
        await cacheFirst(new Request(url.href), url);
      }
    } catch {
      // Offline or gone: the next keep tries again.
    }
  }
}

async function shell(event) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(PAGE);
  if (!cached) {
    // First visit: the browser's own request (it follows any redirect itself); every route of
    // the app is the same page, so it is kept as the page.
    const response = await fetch(event.request);
    if (response.ok && !response.redirected && isType(response, 'text/html'))
      event.waitUntil(cache.put(PAGE, response.clone()));
    return response;
  }
  // Read the copy shown now before it is handed to the page: its body can be read only once.
  const before = await cached.clone().text();
  const fresh = fetch(PAGE, { cache: 'no-cache' }).then(async (response) => {
    // A redirect (a sign-in page in front of the player) or an error is never kept as the page.
    if (!response.ok || response.redirected || !isType(response, 'text/html')) return;
    const html = await response.text();
    if (html === before) return;
    // The new page replaces the old one only once the files it names are kept too, so a reload
    // without a connection (offline mode, Q19) never opens a page whose scripts are not here.
    try {
      for (const path of named(html)) {
        const url = new URL(path, self.location.origin);
        const request = new Request(url.href);
        if (await cache.match(request, { ignoreVary: true })) continue;
        const file = await fetch(request);
        if (!storable(file, url)) return;
        await cache.put(request, file);
      }
    } catch {
      return;
    }
    await cache.put(PAGE, new Response(html, { headers: response.headers }));
    await prune(cache, [before, html]);
  });
  event.waitUntil(fresh.catch(() => undefined));
  return cached;
}

/** A hashed file never changes: from the cache when held, else fetched and kept if it is what it says. */
async function cacheFirst(request, url) {
  const cache = await caches.open(CACHE);
  // A hashed name is one file whoever asks: a server that answers `Vary: Origin` (CORS for module
  // scripts) must not hide a file kept for one request from another (Q19 keeps them by name).
  const hit = await cache.match(request, { ignoreVary: true });
  if (hit) return hit;
  const response = await fetch(request);
  if (storable(response, url)) await cache.put(request, response.clone());
  return response;
}

/**
 * Is this the file its name says? Never keep a page under a script's or a catalog's name (a server
 * that answers a missing file with the page), a redirect or an error.
 */
function storable(response, url) {
  const wanted = url.pathname.endsWith('.css')
    ? 'text/css'
    : url.pathname.endsWith('.js')
      ? 'javascript'
      : url.pathname.endsWith('.json')
        ? 'json'
        : '';
  return response.ok && !response.redirected && (!wanted || isType(response, wanted));
}

/** The /assets/ files a page names. */
function named(html) {
  return [...html.matchAll(/\/assets\/[^"'\s)]+/g)].map((m) => m[0]);
}

function isType(response, part) {
  return (response.headers.get('content-type') || '').toLowerCase().includes(part);
}

/**
 * Files no current page names (lazily loaded chunks are never named) go only once they are a week
 * old, so a page still open from the build before keeps the chunks it loads later.
 */
async function prune(cache, pages) {
  const names = new Set(pages.flatMap(named));
  const now = Date.now();
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/assets/') || names.has(path)) continue;
    const response = await cache.match(request);
    const date = Date.parse(response?.headers.get('date') || '');
    if (!Number.isFinite(date) || now - date > KEEP_OLD_MS) await cache.delete(request);
  }
}
