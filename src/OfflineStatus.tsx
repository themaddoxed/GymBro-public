import { useEffect, useState } from 'react'

async function prepare() {
  // The catalog and its inline illustrations ship in the production entry.
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src^="/assets/"]')
  if (!entry || !('serviceWorker' in navigator) || !('caches' in window)) return false
  const files = [entry.src, ...Array.from(document.querySelectorAll<HTMLLinkElement>(
    'link[rel="stylesheet"], link[rel="modulepreload"]'
  ), link => link.href)]
  const paths = files.map(file => new URL(file).pathname)
  if (!paths.every(path => path.startsWith('/assets/'))) return false
  const build = '?' + new URLSearchParams(paths.map(path => ['file', path]))
  const script = new URL('/sw.js' + build, location.origin).href
  const cache = await caches.open('gymbro-shell:' + build)
  const resources = ['/', ...paths, '/manifest.webmanifest', '/icon.svg']
  async function complete() {
    const [shell, ...files] = await Promise.all(resources.map(path => cache.match(path)))
    const html = await shell?.text()
    if (!paths.every(path => html?.includes('"' + path + '"'))) return false
    const valid = await Promise.all(files.map(async (file, i) => {
      if (!file || !(await file.blob()).size) return false
      const type = file.headers.get('Content-Type') ?? ''
      const path = resources[i + 1]
      if (path.endsWith('.js')) return type.includes('javascript')
      if (path.endsWith('.css')) return type.startsWith('text/css')
      if (path.endsWith('.svg')) return type.startsWith('image/svg+xml')
      return type.includes('json')
    }))
    return valid.every(Boolean)
  }
  if (!(await complete())) {
    await cache.addAll(resources.map(path => new Request(path, { cache: 'reload' })))
    if (!(await complete())) return false
  }

  const workers = navigator.serviceWorker
  const current = await workers.getRegistration('/')
  if (current?.active?.scriptURL !== script) {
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
