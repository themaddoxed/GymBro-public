import { liveQuery } from 'dexie'
import { WorkoutDatabase } from './storage/workoutDatabase'
import { useEffect, useState } from 'react'

async function checksum(body: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', body)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

// Public files have stable names. Pin their exact production bytes in the bundle.
// Updating either file must also update its digest, producing a new build.
const staticDigests: Record<string, string> = {
  '/manifest.webmanifest': 'f581258f0f07df1118a0994894d6f6180149eb1c2430b3c03578a87f5bd836e9',
  '/icon.svg': '5ce9a55ac993bc1ee2ebb89465f6b47824cb84be29c904aa4343e05ad2b4ba18',
}

function integrity(digest: string) {
  return 'sha256-' + btoa(digest.replace(/../g, byte => String.fromCharCode(parseInt(byte, 16))))
}

// The worker is copied verbatim, outside the bundle it authenticates.
// Read its build pin as data before publishing anything to Cache Storage.
// Subsequent offline visits already have these pins in the registration URL.
async function matchesBuild(digests: string[]) {
  const response = await fetch('/sw.js', {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4000),
  })
  if (response.status !== 200) return false
  const pin = /^const buildPin = '([a-f0-9.]+)'$/m.exec(await response.text())
  return pin?.[1] === digests.join('.')
}

// Compare a separate browser request without executing the script or applying the style.
function verifyAsset(path: string, digest: string, doc = document) {
  return new Promise<boolean>(resolve => {
    const link = doc.createElement('link')
    link.rel = 'preload'
    link.as = path.endsWith('.css') ? 'style' : 'script'
    link.crossOrigin = 'anonymous'
    link.integrity = integrity(digest)
    link.href = doc === document ? path + '?verify=' + digest : path
    link.onload = () => resolve(true)
    link.onerror = () => resolve(false)
    doc.head.append(link)
  })
}

// Use a real navigation without starting a second app or a second workout.
// A server returning the same index.html cannot satisfy the worker's challenge.
function verifyNavigation(signal: AbortSignal, paths: string[], pinned: string[]) {
  if (signal.aborted) return false
  return new Promise<boolean>(resolve => {
    const challenge = crypto.randomUUID()
    const frame = document.createElement('iframe')
    frame.hidden = true
    frame.sandbox.add('allow-same-origin')
    const timer = window.setTimeout(fail, 1500)
    function finish(ok: boolean) {
      clearTimeout(timer)
      signal.removeEventListener('abort', fail)
      frame.remove()
      resolve(ok)
    }
    function fail() { finish(false) }
    signal.addEventListener('abort', fail, { once: true })
    frame.onerror = fail
    frame.onload = async () => {
      const doc = frame.contentDocument
      const client = frame.contentWindow
      if (!client || !doc?.getElementById('root')
        || doc.querySelector<HTMLMetaElement>('meta[name="offline-navigation"]')?.content !== challenge) return fail()
      // The sandbox loads styles but cannot run the entry. Preload scripts
      // with the normal destination and no probe header, without executing them.
      try {
        const loaded = await Promise.all(paths.map((path, i) => path.endsWith('.css')
          ? Array.from(doc.styleSheets).some(sheet => sheet.href === location.origin + path && sheet.cssRules.length)
          : verifyAsset(path, pinned[i + 1], doc)))
        if (!loaded.every(Boolean)) return fail()
        const proof = await client.fetch('/?offline-assets=' + challenge, { cache: 'no-store', signal, redirect: 'error' })
        finish(await proof.text() === challenge)
      } catch { fail() }
    }
    frame.src = '/exercises?offline-navigation=' + challenge
    document.body.append(frame)
  })
}

// A first claim or same-build repair may outlast the bounded
// readiness check. Retry after it ends, without reloading either document.
function whenIdle(worker: ServiceWorker, signal: AbortSignal, state: 'installed' | 'activated') {
  if (signal.aborted) return
  const db = new WorkoutDatabase('gymbro')
  const subscription = liveQuery(() => db.sessions.orderBy('openProfileId').count()).subscribe({
    next(count) {
      if (!count && worker.state === state) {
        worker.postMessage(state === 'installed' ? 'repair-same-build' : 'claim-when-idle')
      }
    },
    error: stop,
  })
  function stop() {
    subscription.unsubscribe()
    db.close()
    signal.removeEventListener('abort', stop)
    worker.removeEventListener('statechange', stop)
    navigator.serviceWorker.removeEventListener('controllerchange', stop)
  }
  signal.addEventListener('abort', stop)
  worker.addEventListener('statechange', stop)
  if (state === 'activated') navigator.serviceWorker.addEventListener('controllerchange', stop)
}

async function prepare(
  signal: AbortSignal, invalidate: () => void, probing: (worker: ServiceWorker | null) => void,
) {
  // The catalog and its inline illustrations ship in the production entry.
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src^="/assets/"]')
  if (!entry || !('serviceWorker' in navigator) || !('caches' in window)) return false
  const links = Array.from(document.querySelectorAll<HTMLLinkElement>(
    'link[rel="stylesheet"], link[rel="modulepreload"]'
  ))
  const paths = [entry.src, ...links.map(link => link.href)].map(file => new URL(file).pathname)
  if (!paths.every(path => path.startsWith('/assets/'))) return false
  const build = '?' + new URLSearchParams(paths.map(path => ['file', path]))
  const workers = navigator.serviceWorker
  const current = await workers.getRegistration('/')
  const prefix = new URL('/sw.js' + build, location.origin).href + '&sha256='
  const active = current?.active?.scriptURL
  const resources = ['/', ...paths, ...Object.keys(staticDigests)]
  // Keep the trusted digests outside Cache Storage, in the registration URL.
  const pinned = active?.startsWith(prefix) ? active.slice(prefix.length).split('.') : []
  const cache = await caches.open('gymbro-shell:' + build)

  async function validate(response: Response | undefined, i: number): Promise<string> {
    if (!response || response.status !== 200 || response.redirected) return ''
    const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
    const path = resources[i]
    const body = await response.arrayBuffer()
    if (!body.byteLength) return ''
    const digest = await checksum(body)
    if (pinned.length && digest !== pinned[i]) return ''
    if (path === '/') {
      if (type !== 'text/html') return ''
      const shell = new DOMParser().parseFromString(new TextDecoder().decode(body), 'text/html')
      const module = shell.querySelector('script[type="module"][src]')
      if (!shell.body.querySelector('div#root') || module?.getAttribute('src') !== paths[0]
        || !links.every((link, index) => Array.from(shell.querySelectorAll('link')).some(
          node => node.rel === link.rel && node.getAttribute('href') === paths[index + 1]
        ))) return ''
      if (!pinned.length) {
        const check = await fetch('/?verify=' + digest, { cache: 'reload', integrity: integrity(digest) })
        if (!check.ok) return ''
      }
    } else if (path in staticDigests) {
      if (digest !== staticDigests[path]) return ''
      if (path === '/icon.svg' ? type !== 'image/svg+xml'
        : type !== 'application/manifest+json' && type !== 'application/json') return ''
    } else {
      if (path.endsWith('.css') ? type !== 'text/css'
        : type !== 'text/javascript' && type !== 'application/javascript') return ''
      if (!pinned.length) {
        const url = new URL(path, location.origin).href
        const timing = performance.getEntriesByName(url, 'resource')[0] as PerformanceResourceTiming | undefined
        if (body.byteLength !== timing?.decodedBodySize || !(await verifyAsset(path, digest))) return ''
      }
    }
    return digest
  }

  async function complete() {
    const stored = await Promise.all(resources.map(path => cache.match(path)))
    const digests = await Promise.all(stored.map(validate))
    return digests.every(Boolean) && digests.join('.') === pinned.join('.')
  }
  if (!pinned.length || !(await complete())) {
    // A previous build may still control this tab. Fetch its replacement directly.
    const batch = await Promise.all(resources.map(path => {
      const url = active && !pinned.length ? path + '?build=' + encodeURIComponent(paths[0]) : path
      return fetch(url, { cache: 'reload' })
    }))
    const digests = await Promise.all(batch.map((response, i) => validate(response.clone(), i)))
    if (!digests.every(Boolean)) return false
    if (!pinned.length) {
      if (!(await matchesBuild(digests.slice(0, 1 + paths.length)))) return false
      pinned.push(...digests)
    }
    async function publish() {
      if (await complete()) return
      await Promise.all(batch.map((response, i) => cache.put(resources[i], response)))
    }
    if (navigator.locks) await navigator.locks.request('gymbro-shell:' + build, publish)
    else await publish()
    if (!(await complete())) return false
  }

  const script = prefix + pinned.join('.')
  async function confirmWorker() {
    // A controller change cannot rescue a failed resource validation.
    // Arm recovery only after the entire batch has been verified.
    probing(workers.controller)
    const registration = active === script && current
      ? current : await workers.register(script, { scope: '/' })

    // A first visit has no controller. Even a damaged active script can
    // be replaced automatically when the last controlled tab closes.
    if (!workers.controller) {
      const observed = new WeakSet<ServiceWorker>()
      function watch(worker: ServiceWorker | null) {
        if (!worker || observed.has(worker) || worker.scriptURL !== script) return
        observed.add(worker)
        const candidate = worker
        function activated() {
          if (candidate.state !== 'activated') return
          candidate.removeEventListener('statechange', activated)
          if (!workers.controller) whenIdle(candidate, signal, 'activated')
        }
        candidate.addEventListener('statechange', activated, { signal })
        activated()
      }
      registration.addEventListener('updatefound', () => watch(registration.installing), { signal })
      watch(registration.installing)
      watch(registration.waiting)
      watch(registration.active)
    }

    async function probe() {
      const worker = registration.active
      if (worker?.scriptURL !== script || worker.state !== 'activated'
        || workers.controller !== worker) return false
      // Only a fetch intercepted by this build should return the challenge
      // together with the intact cached document, even on the first visit.
      probing(worker)
      const challenge = crypto.randomUUID()
      // Fetch the exact asset URLs used by script and link. Their shared
      // worker route acknowledges only validated cache hits, never a network retry.
      const timeout = AbortSignal.timeout(1500)
      const delivered = await Promise.all(resources.map(async (path, i) => {
        const response = await fetch(i ? path : '/?offline-probe=' + challenge, {
          cache: 'no-store', signal: timeout, redirect: 'error',
          headers: i ? { 'X-GymBro-Probe': challenge } : {},
        })
        return response.headers.get('X-GymBro-Probe') === challenge
          && await validate(response, i) === pinned[i]
      }))
      if (!delivered.every(Boolean) || !(await verifyNavigation(signal, paths, pinned))) return false

      // A working controller says nothing about the worker that will take
      // over once the last tab closes. Never force it past a healthy client.
      return () => {
        const stillCurrent = () => {
          return !registration.installing && !registration.waiting
            && registration.active === worker && workers.controller === worker
            && worker.state === 'activated'
        }
        function recheck() {
          if (!stillCurrent()) invalidate()
        }
        registration.addEventListener('updatefound', recheck, { signal })
        workers.addEventListener('controllerchange', recheck, { signal })
        worker.addEventListener('statechange', recheck, { signal })
        window.addEventListener('pageshow', recheck, { signal })
        return stillCurrent()
      }
    }

    async function waitForActivation(previous?: ServiceWorker) {
      for (let i = 0; i < 60; i++) {
        const worker = registration.active
        if (worker && worker !== previous && worker.state === 'activated' && workers.controller) return probe().catch(() => false as const)
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      return false
    }

    const monitor = await waitForActivation()
    if (monitor) return monitor
    // A valid but truncated script can activate without handling requests.
    // Retry on a subsequent online visit, never displacing a different build.
    const broken = registration.active
    if (active !== script || broken?.scriptURL !== script || !navigator.onLine) return false
    // The tab that initiated the update may close before the workout ends.
    // Every client that failed its own probe can observe the replacement.
    function observeRepair() {
      const replacement = registration.installing ?? registration.waiting
      if (replacement?.scriptURL !== script || registration.active !== broken) return
      function installed() {
        if (replacement?.state === 'installed' && registration.active === broken) {
          whenIdle(replacement, signal, 'installed')
        }
      }
      if (replacement.state === 'installing') {
        replacement.addEventListener('statechange', installed, { once: true, signal })
      } else installed()
    }
    registration.addEventListener('updatefound', observeRepair, { signal })
    if (registration.waiting || registration.installing) observeRepair()
    else await registration.update()
    return waitForActivation(broken)
  }

  let timer: number | undefined
  try {
    const confirmed = await Promise.race([
      confirmWorker(),
      new Promise<false>(resolve => { timer = window.setTimeout(() => resolve(false), 4000) }),
    ])
    return confirmed && await complete() && confirmed()
  } finally {
    clearTimeout(timer)
  }
}

export function OfflineStatus() {
  const [message, setMessage] = useState('')
  useEffect(() => {
    let lifecycle: AbortController
    function check() {
      lifecycle?.abort()
      lifecycle = new AbortController()
      const { signal } = lifecycle
      const unavailable = () => setMessage('Офлайн-режим пока недоступен')
      // Only retry for a controller we have not already probed. A hanging
      // probe on the first claim must not restart its own deadline.
      let previous: ServiceWorker | null | undefined
      prepare(signal, unavailable, worker => { previous = worker }).catch(() => false).then(ready => {
        if (signal.aborted) return
        if (ready) setMessage('Готово к работе без сети')
        else {
          unavailable()
          // A deferred repair must pass the full probe again after activation.
          if (previous !== undefined) {
            if (navigator.serviceWorker.controller !== previous) check()
            else navigator.serviceWorker.addEventListener('controllerchange', check, { once: true, signal })
          }
        }
      })
    }
    check()
    return () => lifecycle.abort()
  }, [])

  return (
    <>
      <link rel="manifest" href="/manifest.webmanifest" />
      <small aria-live="polite" style={{
        display: 'block', marginTop: '1rem', minHeight: '2lh', overflowWrap: 'anywhere',
      }}>
        {message}
      </small>
    </>
  )
}
