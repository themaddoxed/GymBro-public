// The registration URL identifies the hashed entry and styles of this build.
// Leave the previous worker in control until its last client closes.
const params = new URL(self.location.href).searchParams
const entry = params.get('file')
const expected = params.get('sha256')
params.delete('sha256')
const cacheName = 'gymbro-shell:?' + params

async function intact(response) {
  if (!response || response.status !== 200 || response.redirected) return false
  const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
  if (type !== 'text/javascript' && type !== 'application/javascript') return false
  const digest = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer())
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') === expected
}

async function loadEntry(request) {
  const hit = await caches.match(request.url, { cacheName })
  if (await intact(hit).catch(() => false)) return hit
  // Bypass a damaged HTTP cache as well. The page revalidates the full shell before publishing.
  const fresh = await fetch(request, { cache: 'reload' })
  return await intact(fresh) ? fresh : Response.error()
}

self.addEventListener('fetch', event => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin) return
  if (request.mode === 'navigate') {
    // Online navigations can discover a new build. Never reload an open page.
    event.respondWith(fetch(request).catch(async () =>
      (await caches.match('/', { cacheName })) || Response.error()
    ))
  } else if (url.pathname === entry) {
    event.respondWith(loadEntry(request))
  } else if (url.pathname.startsWith('/assets/') || ['/manifest.webmanifest', '/icon.svg'].includes(url.pathname)) {
    // Recreate the same header-free GET used for these static files at warmup.
    event.respondWith(caches.match(request.url, { cacheName }).then(hit => hit || fetch(request)))
  }
})
