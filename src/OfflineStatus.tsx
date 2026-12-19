import { useEffect, useState } from 'react'

async function checksum(body: ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', body)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

// Check a separate script request with browser-enforced integrity, without executing it.
// A distinct URL keeps the warmup response out of this check, even in the HTTP cache.
function verifyScript(src: string, digest: string) {
  return new Promise<boolean>(resolve => {
    const link = document.createElement('link')
    link.rel = 'preload'
    link.as = 'script'
    link.crossOrigin = 'anonymous'
    link.integrity = 'sha256-' + btoa(digest.replace(/../g, byte => String.fromCharCode(parseInt(byte, 16))))
    link.href = src + '?verify=' + digest
    link.onload = () => resolve(true)
    link.onerror = () => resolve(false)
    document.head.append(link)
  })
}

async function prepare() {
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
  // Pin the digest outside Cache Storage so a damaged entry cannot authenticate itself.
  let expected = active?.startsWith(prefix) ? active.slice(prefix.length) : ''
  const timing = performance.getEntriesByName(entry.src, 'resource')[0] as PerformanceResourceTiming | undefined
  const cache = await caches.open('gymbro-shell:' + build)
  const resources = ['/', ...paths, '/manifest.webmanifest', '/icon.svg']
  async function valid(responses: (Response | undefined)[]) {
    const checks = await Promise.all(responses.map(async (response, i) => {
      if (!response || response.status !== 200 || response.redirected) return false
      const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
      const path = resources[i]
      if (path === '/') {
        if (type !== 'text/html') return false
        const shell = new DOMParser().parseFromString(await response.text(), 'text/html')
        const module = shell.querySelector('script[type="module"][src]')
        return !!shell.body.querySelector('div#root') && module?.getAttribute('src') === paths[0]
          && links.every((link, index) => Array.from(shell.querySelectorAll('link')).some(
            node => node.rel === link.rel && node.getAttribute('href') === paths[index + 1]
          ))
      }
      if (path === paths[0]) {
        if (type !== 'text/javascript' && type !== 'application/javascript') return false
        const body = await response.arrayBuffer()
        if (expected) return await checksum(body) === expected
        // Compare decoded bytes with the script that actually ran, independent of compression.
        if (!body.byteLength || body.byteLength !== timing?.decodedBodySize) return false
        const digest = await checksum(body)
        if (!(await verifyScript(paths[0], digest))) return false
        expected = digest
        return true
      }
      if (!(await response.blob()).size) return false
      if (path.endsWith('.js')) return type === 'text/javascript' || type === 'application/javascript'
      if (path.endsWith('.css')) return type === 'text/css'
      if (path.endsWith('.svg')) return type === 'image/svg+xml'
      return type === 'application/manifest+json' || type === 'application/json'
    }))
    return checks.every(Boolean)
  }
  async function complete() {
    return valid(await Promise.all(resources.map(path => cache.match(path))))
  }
  if (!expected || !(await complete())) {
    // A slower tab must never publish an invalid response over a working shell.
    const batch = await Promise.all(resources.map(path => fetch(path, { cache: 'reload' })))
    if (!(await valid(batch.map(response => response.clone())))) return false
    async function publish() {
      if (await complete()) return
      await Promise.all(batch.map((response, i) => cache.put(resources[i], response)))
    }
    if (navigator.locks) await navigator.locks.request('gymbro-shell:' + build, publish)
    else await publish()
    if (!(await complete())) return false
  }

  const script = prefix + expected
  if (active !== script) {
    await workers.register(script, { scope: '/' })
  }
  const registration = await workers.ready
  return registration.active?.scriptURL === script && await complete()
}

export function OfflineStatus() {
  const [message, setMessage] = useState('')
  useEffect(() => {
    let mounted = true
    prepare().catch(() => false).then(ready => {
      if (mounted) setMessage(ready ? 'Готово к работе без сети' : 'Офлайн-режим пока недоступен')
    })
    return () => { mounted = false }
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
