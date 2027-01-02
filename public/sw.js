// The registration URL identifies this build and pins the whole shell.
// Leave the previous worker in control until its last client closes.
const params = new URL(self.location.href).searchParams
const paths = ['/', ...params.getAll('file'), '/manifest.webmanifest', '/icon.svg']
const digests = (params.get('sha256') || '').split('.')
// Automatic updates reuse the old script URL. Keep the previous worker if its
// registration only pins the module instead of the entire shell.
if (digests.length !== paths.length || !digests.every(value => /^[a-f0-9]{64}$/.test(value))) {
  throw new Error('Incomplete shell registration')
}
// SHA-256 of dist/index.html, its entry and linked assets in document order.
// After a production build change, copy the pin from the offline build test.
// An automatic update runs with the previous URL. Never take over that build.
const buildPin = '144ff8234077c899188661554215f65492d346a1faf66371f880c53deee9a78a.8deabcc97a393b7bd85c2819f33d4471a280674d9dfff73b2d622147e88e32a4.1660c8a5e9b45d653ab0d9912590060074e66ddfea784126b8f86b664e1bb1a9'
if (digests.slice(0, -2).join('.') !== buildPin) throw new Error('Different shell build')
params.delete('sha256')
const cacheName = 'gymbro-shell:?' + params

function validType(path, type) {
  if (path === '/') return type === 'text/html'
  if (path === '/manifest.webmanifest') return type === 'application/manifest+json' || type === 'application/json'
  if (path === '/icon.svg') return type === 'image/svg+xml'
  if (path.endsWith('.css')) return type === 'text/css'
  return type === 'text/javascript' || type === 'application/javascript'
}

async function intact(response, path) {
  if (!response || response.status !== 200 || response.redirected) return false
  const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
  if (!validType(path, type)) return false
  const digest = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer())
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') === digests[paths.indexOf(path)]
}

async function cached(path) {
  const hit = await caches.match(path, { cacheName })
  if (await intact(hit, path).catch(() => false)) return hit
}

// Only the actual returned cache object counts, never a successful network retry.
const hits = new WeakSet()
const navigations = new Map()

async function loadAsset(request, path) {
  let hit = await cached(path)
  if (hit) hits.add(hit)
  const challenge = request.headers.get('X-GymBro-Probe')
  if (challenge && /^[a-f0-9-]{36}$/.test(challenge)) {
    if (!hit) return Response.error()
    hit = new Response(hit.body, { headers: {
      'Content-Type': hit.headers.get('Content-Type'), 'Cache-Control': 'no-store', 'X-GymBro-Probe': challenge,
    } })
  }
  if (hit) return hit
  // Bypass a damaged HTTP cache as well. The page republishes only a complete validated batch.
  const fresh = await fetch(request, { cache: 'reload' })
  return await intact(fresh, path) ? fresh : Response.error()
}

self.addEventListener('fetch', event => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin) return
  const challenge = url.searchParams.get('offline-probe')
  if (request.mode !== 'navigate' && url.pathname === '/' && challenge && /^[a-f0-9-]{36}$/.test(challenge)) {
    event.respondWith(cached('/').then(hit => hit
      ? new Response(hit.body, { headers: {
        'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'X-GymBro-Probe': challenge,
      } })
      : Response.error()))
  } else if (request.mode !== 'navigate' && url.pathname === '/' && url.searchParams.has('offline-assets')) {
    const delivery = navigations.get(event.clientId)
    navigations.delete(event.clientId)
    const valid = delivery && delivery.token === url.searchParams.get('offline-assets')
      && params.getAll('file').every(path => delivery.assets.has(path))
    event.respondWith(valid ? new Response(delivery.token, { headers: { 'Cache-Control': 'no-store' } }) : Response.error())
  } else if (request.mode === 'navigate') {
    // Online navigations can discover a new build. Never reload an open page.
    // Abort the frame's network leg to exercise the same fallback as an offline visit.
    const token = url.searchParams.get('offline-navigation')
    const probe = request.destination === 'iframe' && url.pathname === '/exercises'
      && token && /^[a-f0-9-]{36}$/.test(token)
    event.respondWith(fetch(request, probe ? { signal: AbortSignal.abort() } : {}).catch(async () => {
      const shell = await cached('/')
      if (!shell) return Response.error()
      // Each frame must prove its own deliveries, even with concurrent tabs.
      if (probe && event.resultingClientId) {
        const id = event.resultingClientId
        navigations.set(id, { token, assets: new Set() })
        setTimeout(() => navigations.delete(id), 4000)
      }
      // Keep one document delivery path for the probe and normal offline visits.
      const marker = probe ? '<meta name="offline-navigation" content="' + token + '">' : ''
      const headers = new Headers(shell.headers)
      headers.delete('Content-Encoding')
      headers.delete('Content-Length')
      headers.set('Cache-Control', 'no-store')
      return new Response((await shell.text()).replace('<head>', '<head>' + marker), { headers })
    }))
  } else if (!url.search && url.pathname !== '/' && paths.includes(url.pathname)) {
    event.respondWith(loadAsset(request, url.pathname).then(response => {
      const delivery = navigations.get(event.clientId)
      const destination = url.pathname.endsWith('.css') ? 'style' : 'script'
      if (delivery && request.destination === destination && hits.has(response)) delivery.assets.add(url.pathname)
      return response
    }))
  }
})

// Automatic activation can happen while an uncontrolled first visit has
// a workout open. Never claim clients on activation. Let that page request
// control when idle, then check again here just like a waiting repair.
// Check at delivery, even if the requesting tab has closed. A read transaction
// on sessions serializes with startSession in every tab. Keep it alive until
// the browser accepts activation, so a new workout cannot start in between.
function repairWhenIdle(claim) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('gymbro')
    open.onupgradeneeded = () => open.transaction.abort()
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('sessions')
        tx.onabort = () => reject(tx.error)
        tx.oncomplete = resolve
        const sessions = tx.objectStore('sessions').index('openProfileId')
        const check = sessions.count()
        check.onsuccess = () => {
          const previous = self.registration.active
          if (check.result || previous?.scriptURL !== self.location.href) return
          if (claim ? previous.state !== 'activated'
            : self.registration.waiting?.scriptURL !== self.location.href) return
          let pending = true
          const deadline = performance.now() + 1500
          function hold() {
            if (pending && performance.now() < deadline) sessions.count().onsuccess = hold
          }
          hold()
          if (claim) {
            self.clients.claim().finally(() => { pending = false }).catch(reject)
            return
          }
          self.skipWaiting().then(() => {
            const active = self.registration.active
            if (active && active !== previous && active.state === 'activating') {
              active.addEventListener('statechange', () => { pending = false }, { once: true })
            } else pending = false
          }, () => { pending = false })
        }
      } catch (error) {
        reject(error)
      } finally {
        db.close()
      }
    }
  })
}

self.addEventListener('message', event => {
  if (event.data === 'repair-same-build' || event.data === 'claim-when-idle') {
    event.waitUntil(repairWhenIdle(event.data === 'claim-when-idle'))
  }
})
