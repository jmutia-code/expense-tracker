const CACHE_NAME = 'expense-log-v3.0.0';
const SCOPE_URL = self.registration.scope;
const INDEX_URL = new URL('index.html', SCOPE_URL).href;
const MANIFEST_URL = new URL('manifest.json', SCOPE_URL).href;
const SW_URL = new URL('sw.js', SCOPE_URL).href;

function isCacheable(res) {
  return Boolean(res && res.ok && (res.type === 'basic' || res.type === 'default'));
}

async function cacheAppShell(cache) {
  // Always bypass GitHub Pages HTTP cache during SW install
  const indexRes = await fetch(new Request(INDEX_URL, { cache: 'reload' }));
  if (!isCacheable(indexRes)) {
    throw new Error('Failed to fetch index.html for offline cache');
  }
  await cache.put(INDEX_URL, indexRes.clone());
  await cache.put(SCOPE_URL, indexRes);
}

async function notifyClients(payload) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) {
    client.postMessage(payload);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Core app shell MUST succeed so offline mode is guaranteed
    await cacheAppShell(cache);
    // Best-effort cache for manifest.json (keeps 3-file setup fault-tolerant)
    try {
      const manifestRes = await fetch(new Request(MANIFEST_URL, { cache: 'reload' }));
      if (isCacheable(manifestRes)) {
        await cache.put(MANIFEST_URL, manifestRes);
      }
    } catch (_) {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Delete older caches belonging only to this app (safe across sibling github.io repos)
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k !== CACHE_NAME && k.startsWith('expense-log-'))
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
    const cache = await caches.open(CACHE_NAME);
    const hasIndex = Boolean(await cache.match(INDEX_URL));
    await notifyClients({ type: 'OFFLINE_READY', version: CACHE_NAME, cached: hasIndex });
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (data.type === 'GET_STATUS' && event.ports && event.ports[0]) {
    event.waitUntil((async () => {
      const cache = await caches.open(CACHE_NAME);
      const hasIndex = Boolean((await cache.match(INDEX_URL)) || (await cache.match(SCOPE_URL)));
      event.ports[0].postMessage({ type: 'SW_STATUS', version: CACHE_NAME, cached: hasIndex });
    })());
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Restrict handling strictly to this GitHub Pages repo scope and never intercept sw.js itself
  if (url.origin !== self.location.origin || !url.href.startsWith(SCOPE_URL)) return;
  if (url.href.split('?')[0] === SW_URL) return;

  const isNavigation =
    req.mode === 'navigate' ||
    (req.headers.get('accept') || '').includes('text/html') ||
    url.href === SCOPE_URL ||
    url.href.split('?')[0] === INDEX_URL;

  if (isNavigation) {
    // Offline-first (stale-while-revalidate): opens immediately offline or on weak signal,
    // and silently refreshes index.html in the background when online.
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached =
        (await cache.match(INDEX_URL)) ||
        (await cache.match(SCOPE_URL)) ||
        (await cache.match(req, { ignoreSearch: true }));

      const refreshPromise = fetch(new Request(INDEX_URL, { cache: 'no-cache' }))
        .then(async (netRes) => {
          if (isCacheable(netRes)) {
            await cache.put(INDEX_URL, netRes.clone());
            await cache.put(SCOPE_URL, netRes.clone());
          }
          return netRes;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(refreshPromise);
        return cached;
      }

      const fresh = await refreshPromise;
      if (fresh) return fresh;
      return new Response('Offline and no cached copy available yet. Connect once to load the app.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    })());
    return;
  }

  // Cache-first for manifest.json (ignore query strings)
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req, { ignoreSearch: true });
    if (cached) return cached;

    try {
      const netRes = await fetch(req);
      if (isCacheable(netRes)) {
        await cache.put(req, netRes.clone());
      }
      return netRes;
    } catch (_) {
      return Response.error();
    }
  })());
});
