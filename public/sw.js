const CACHE_NAME = 'migo-v2'
// Downloaded Listen-tab audio lives here. It is managed by the page, and must
// survive app updates, so it is never deleted by the cleanup below.
const AUDIO_CACHE = 'migo-audio-v1'
const KEEP = [CACHE_NAME, AUDIO_CACHE]

const STATIC_ASSETS = [
  '/',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
  '/audio/silence-1s.mp3',
]

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  )
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => !KEEP.includes(k)).map((k) => caches.delete(k)))
    )
  )
  self.clients.claim()
})

self.addEventListener('fetch', (event) => {
  const req = event.request

  // Only cache GET requests
  if (req.method !== 'GET') return

  const url = new URL(req.url)

  // Only handle our own files. Supabase and other sites must always go to the
  // network so data (like progress) is never served stale.
  if (url.origin !== self.location.origin) return

  // Don't cache API calls (the Listen tab stores its own audio in AUDIO_CACHE)
  if (url.pathname.startsWith('/api/')) return

  event.respondWith(
    caches.match(req).then((cached) => {
      const fetchPromise = fetch(req)
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone()
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone))
          }
          return response
        })
        .catch(() => {
          // Offline and not cached: for page loads, fall back to the app shell.
          if (cached) return cached
          if (req.mode === 'navigate') return caches.match('/')
          return Response.error()
        })
      return cached || fetchPromise
    })
  )
})
