// The registration URL identifies the hashed entry and styles of this build.
// Leave the previous worker in control until its last client closes.
const build = new URL(self.location.href).search
const cacheName = 'gymbro-shell:' + build

self.addEventListener('fetch', event => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin) return
  if (request.mode === 'navigate') {
    // Online navigations can discover a new build. Never reload an open page.
    event.respondWith(fetch(request).catch(async () =>
      (await caches.match('/', { cacheName })) || Response.error()
    ))
  } else if (url.pathname.startsWith('/assets/') || ['/manifest.webmanifest', '/icon.svg'].includes(url.pathname)) {
    // Recreate the same header-free GET used for these static files at warmup.
    event.respondWith(caches.match(request.url, { cacheName }).then(hit => hit || fetch(request)))
  }
})
