// sw.js — caches the app shell so Glority works offline after the first load.
// The cache name changes with every release, and pages/scripts are network-first,
// so a new HTML file can never run against an old script from the cache.
const CACHE = 'glority-v17';
const SHELL = [
  './',
  'editor',
  'manifest.webmanifest',
  'app.css',
  'i18n.js',
  'db.js',
  'dashboard.js',
  'pdfutil.js',
  'pdf-import.js',
  'pdf-tools.js',
  'templates.js',
  'backup.js',
  'editor.js',
  'insert-tools.js',
  'shapes3d.js',
  'ai-tools.js',
  'icons.js',
  'tex-svg.js',
  'fabric.min.js',
  'polygon-clipping.js',
  'opentype.js',
  'fonts-online.js',
  'upscale.js',
  'science-figures.js',
  'Cairo-400.ttf',
  'Cairo-700.ttf',
  'mammoth.browser.min.js',
  'jspdf.umd.min.js',
  'pdf.legacy.min.js',
  'pdf.worker.legacy.min.js',
  'pdf-lib.min.js',
  'Cairo.ttf',
  'icon-192.png',
  'icon-512.png',
  'gate.js',
];

async function clean(response) {
  if (!response || !response.redirected) return response;
  const body = await response.blob();
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function isCode(url, request) {
  return request.mode === 'navigate'
    || url.pathname === '/'
    || /\.(js|css|html|webmanifest)$/.test(url.pathname);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => Promise.all(SHELL.map((path) =>
      fetch(path, { cache: 'reload' }).then(clean).then((response) => {
        if (response && response.ok) return cache.put(new Request(path, { credentials: 'same-origin' }), response);
      }).catch(() => {})
    ))).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.indexOf('control') >= 0 || url.pathname.endsWith('worker.js') || url.pathname.endsWith('wrangler.jsonc')) return;

  // Pages, scripts and styles: the network wins; the cache is only a fallback for offline.
  if (isCode(url, event.request)) {
    event.respondWith(
      fetch(event.request).then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => {});
        }
        return clean(response);
      }).catch(() => caches.match(event.request, { ignoreSearch: true })
        .then((cached) => clean(cached) || caches.match('./').then(clean)))
    );
    return;
  }

  // Images, fonts and the big pdf libraries: cache first, they do not change between releases.
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return clean(cached);
      return fetch(event.request).then((response) => {
        if (response.ok && !response.redirected) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      }).catch(() => Response.error());
    })
  );
});
