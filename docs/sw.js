/* AirBeam Service Worker — Offline-First App Shell + Share Target + Streaming Downloads */
const CACHE_NAME = 'airbeam-pages-v4';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/tokens.css',
  './css/base.css',
  './css/components.css',
  './js/app.js',
  './js/icons.js',
  './js/utils.js',
  './js/directPair.js',
  './js/qrVendor.js',
  './js/qrPair.js',
  './js/storage.js',
  './js/signaling.js',
  './js/transfer.js',
  './js/radar.js',
  './js/ui.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
  './icons/apple-touch-icon-180.png',
  './icons/favicon-32.png',
  './fonts/plus-jakarta-sans-latin-400-normal.woff2',
  './fonts/plus-jakarta-sans-latin-500-normal.woff2',
  './fonts/plus-jakarta-sans-latin-600-normal.woff2',
  './fonts/plus-jakarta-sans-latin-700-normal.woff2',
  './fonts/plus-jakarta-sans-latin-800-normal.woff2',
];

const SHARE_DB_NAME = 'airbeam-share-db';
const SHARE_STORE = 'pending';

function openShareDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_STORE)) {
        db.createObjectStore(SHARE_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveSharedPayload(payload) {
  const db = await openShareDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SHARE_STORE, 'readwrite');
    tx.objectStore(SHARE_STORE).put({ id: 'latest', ...payload, createdAt: Date.now() });
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

/* Streaming download registry (MessagePort -> ReadableStream) */
const streamPorts = new Map();

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => k.startsWith('airbeam-shell-') && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'REGISTER_DOWNLOAD_STREAM' && data.streamId && event.ports?.[0]) {
    streamPorts.set(data.streamId, {
      port: event.ports[0],
      filename: data.filename || 'download',
      size: data.size || 0,
      mime: data.mime || 'application/octet-stream',
    });
    // Ack back on the transferred port so client knows stream URL is ready to open
    event.ports[0].postMessage({ type: 'ready' });
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Ignore non-http(s) schemes and cross-origin requests
  if (url.origin !== self.location.origin) return;

  // 1) Web Share Target POST handler (Android/Desktop installed PWA Share Sheet)
  if (request.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(handleShareTarget(request));
    return;
  }

  // 2) Streaming Download Proxy for zero-spike large file saves
  if (request.method === 'GET' && url.pathname.startsWith('/__airbeam_dl/')) {
    const streamId = url.pathname.replace('/__airbeam_dl/', '').split('/')[0];
    event.respondWith(handleStreamingDownload(streamId));
    return;
  }

  // 3) Never cache WebSocket upgrades or live LAN API / relay endpoints
  if (url.pathname === '/ws' || url.pathname.startsWith('/api/')) {
    return;
  }

  if (request.method !== 'GET') return;

  // 4) Navigation requests for app routes only (not direct file views like /sw.js or /css/*)
  if (request.mode === 'navigate' && !/\.[a-z0-9]{2,5}$/i.test(url.pathname)) {
    event.respondWith(networkFirst(request, './index.html'));
    return;
  }

  // 5) Immutable fonts & icons: Cache-first for instantaneous offline loads
  if (url.pathname.includes('/fonts/') || url.pathname.includes('/icons/')) {
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((resp) => {
          if (resp && resp.ok && resp.type === 'basic') {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return resp;
        });
      })
    );
    return;
  }

  // 6) HTML/CSS/JS/manifest: Network-first with fast offline fallback to cache
  event.respondWith(networkFirst(request));
});

async function networkFirst(request, fallbackKey = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const resp = await fetch(request, { signal: controller.signal });
    clearTimeout(timer);
    if (resp && resp.ok && resp.type === 'basic') {
      const copy = resp.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
    }
    return resp;
  } catch {
    clearTimeout(timer);
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    if (fallbackKey) {
      const fb = await caches.match(fallbackKey);
      if (fb) return fb;
    }
    return Response.error();
  }
}

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const rawFiles = formData.getAll('files');
    const files = [];
    for (const item of rawFiles) {
      if (item && typeof item === 'object' && 'arrayBuffer' in item && item.size >= 0) {
        files.push({
          name: item.name || 'shared-file',
          type: item.type || 'application/octet-stream',
          size: item.size,
          blob: item,
        });
      }
    }
    const title = String(formData.get('title') || '').trim();
    const text = String(formData.get('text') || '').trim();
    const sharedUrl = String(formData.get('url') || '').trim();

    await saveSharedPayload({ files, title, text, url: sharedUrl });
  } catch (err) {
    // Still redirect so the app opens cleanly
    console.warn('[AirBeam SW] share-target parse failed:', err);
  }
  return Response.redirect('/?shared=1', 303);
}

function handleStreamingDownload(streamId) {
  const entry = streamPorts.get(streamId);
  if (!entry) {
    return new Response('Download stream expired or not found.', { status: 404 });
  }
  streamPorts.delete(streamId);

  const { port, filename, size, mime } = entry;
  const safeName = String(filename || 'download')
    .replace(/[/\\]/g, '_')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim() || 'download';

  const stream = new ReadableStream({
    start(controller) {
      port.onmessage = (e) => {
        const msg = e.data;
        if (!msg) return;
        if (msg.type === 'chunk' && msg.chunk) {
          controller.enqueue(new Uint8Array(msg.chunk));
        } else if (msg.type === 'end') {
          try { controller.close(); } catch {}
          port.close();
        } else if (msg.type === 'abort') {
          try { controller.error(new Error(msg.reason || 'Transfer canceled')); } catch {}
          port.close();
        }
      };
      port.postMessage({ type: 'pull-start' });
    },
    cancel() {
      try {
        port.postMessage({ type: 'cancelled' });
        port.close();
      } catch {}
    },
  });

  const headers = new Headers({
    'Content-Type': mime || 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (size > 0) {
    headers.set('Content-Length', String(size));
  }

  return new Response(stream, { status: 200, headers });
}
