const CACHE_NAME = 'pdfforge-v5';

const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/icon.svg',
  './styles/tokens.css',
  './styles/app.css',
  './src/main.js',
  './src/api/local-service.js',
  './src/ui/dropzone.js',
  './src/ui/progress.js',
  './src/ui/download.js',
  './src/tools/merge.js',
  './src/tools/convert.js',
  './src/tools/pdf-export.js',
  './src/tools/compress.js',
  './src/workers/merge.worker.js',
  './vendor/pdf-lib/1.17.1/pdf-lib.min.js',
  './vendor/jszip/3.10.2/jszip.min.js',
  './vendor/pdfjs-dist/6.5.438/pdf.min.mjs',
  './vendor/pdfjs-dist/6.5.438/pdf.worker.min.mjs',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  // Pinned vendor libraries are immutable: cache-first
  if (url.pathname.includes('/vendor/')) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        });
      })
    );
    return;
  }

  // App shell & scripts: network-first with offline cache fallback
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});
