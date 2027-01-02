import { createHash } from 'node:crypto'
import { createServer, get } from 'node:http'
import { chromium, expect, test, type Locator, type Page } from '@playwright/test'

const ready = 'Готово к работе без сети'

// Poll the same visible text without Playwright's long backoff between
// attempts. The worker and its activation deadlines use real time.
function expectStatus(status: Locator, timeout?: number) {
  return expect.poll(() => status.isVisible(), {
    message: `Expected visible offline status: ${status}`, intervals: [50], timeout,
  }).toBe(true)
}

async function endRest(page: Page, deadline: number) {
  await expect(page.getByRole('timer')).toHaveText('2:00')
  await page.clock.setFixedTime(deadline)
  // Use the app's normal focus handler to refresh the countdown immediately.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
}

for (const mode of ['prefix', 'comment', 'installing', 'healthy', 'navigation']) {
  const cases = mode === 'healthy' ? ['first install', 'late install']
    : mode === 'navigation' ? ['intact', 'damaged', 'broken fallback', 'assets', 'script', 'style', 'network fallback',
      'broken response', 'ordinary assets', 'ordinary script', 'ordinary style']
    : mode === 'installing' ? ['update']
    : ['initial', 'update', mode === 'prefix' ? 'race' : 'set', 'first visit ' + mode]
  for (const phase of cases) {
    const firstVisit = phase.startsWith('first visit')
    const install = mode === 'healthy'
    const workout = phase === 'set' || phase === 'race' || firstVisit || install
    const title = mode === 'navigation' ? 'checks offline navigation on first registration: ' + phase
      : workout ? 'defers repair from another tab during a workout: ' + phase
      : phase === 'initial'
      ? 'recovers from a ' + mode + ' worker without a fetch handler'
      : 'withdraws readiness for a broken ' + mode + ' update and recovers online'
    test(title, async ({ page, context, baseURL }) => {
      // Serve the worker itself over HTTP, including browser-managed update requests.
      const full = await (await fetch(baseURL + '/sw.js')).text()
      const cut = full.indexOf("self.addEventListener('fetch'")
      expect(cut).toBeGreaterThan(0)
      const broken = mode === 'prefix' ? full.slice(0, cut) : mode === 'comment' ? '/* incomplete */'
        : "self.addEventListener('install', event => event.waitUntil(fetch('/install-gate')))"
      const ordinary = phase.startsWith('ordinary ')
      const assetDamage = ordinary ? full.replace('if (hit) return hit', phase === 'ordinary assets'
        ? 'if (hit && challenge) return hit'
        : `if (hit && (challenge || request.destination !== '${phase.split(' ')[1]}')) return hit`)
        : phase === 'assets' ? full.replace('paths.includes(url.pathname)', 'false')
        : phase === 'script' || phase === 'style'
        ? full.replace('paths.includes(url.pathname)', `paths.includes(url.pathname) && !url.pathname.endsWith('.${phase === 'script' ? 'js' : 'css'}')`)
        : phase === 'network fallback' ? full.replace('let hit = await cached(path)', 'let hit = undefined')
        : phase === 'broken response' ? full.replace('if (hit) return hit', 'if (hit) return Response.error()')
        : undefined
      const navigationDamage = assetDamage ?? (phase === 'broken fallback'
        ? full.replace("const shell = await cached('/')", "const shell = await cached('x')")
        : full.replace("else if (request.mode === 'navigate')", "else if (request.mode === 'navigatd')"))
      if (mode === 'navigation') expect(navigationDamage).not.toBe(full)
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let damaged = phase !== 'update' && !install
      let served = 0
      const server = createServer((request, response) => {
        if (request.url === '/install-gate') {
          void gate.then(() => response.end('ok'))
          return
        }
        if (request.url?.startsWith('/sw.js?')) {
          response.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' })
          served++
          if (mode === 'navigation') response.end(served === 1 && phase !== 'intact' ? navigationDamage : full)
          else if (install || (!damaged && phase === 'race')) void gate.then(() => response.end(full))
          else response.end(damaged ? broken : full)
          return
        }
        get(baseURL + request.url!, upstream => {
          response.writeHead(upstream.statusCode!, upstream.headers)
          upstream.pipe(response)
        }).on('error', () => response.destroy())
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        const address = server.address()
        if (!address || typeof address === 'string') throw Error('Missing test port')
        const origin = 'http://127.0.0.1:' + address.port
        const unavailable = 'Офлайн-режим пока недоступен'
        let retry = page
        if (mode === 'navigation') {
          const probes: boolean[] = []
          const delivered: string[] = []
          page.on('response', response => {
            if (ordinary && response.ok() && response.frame() !== page.mainFrame()
              && new URL(response.url()).pathname.startsWith('/assets/')) {
              delivered.push(response.request().resourceType())
            }
            if (response.request().isNavigationRequest() && response.url().includes('/exercises?offline-navigation=')) {
              probes.push(response.fromServiceWorker())
            }
          })
          await page.goto(origin + '/exercises')
          if (phase !== 'intact') {
            const status = page.getByText(unavailable).or(page.getByText(ready))
            await expectStatus(status)
            expect(await status.innerText()).toBe(unavailable)
            await expect(page.getByText(ready)).toHaveCount(0)
            expect(probes).toEqual(ordinary ? [true] : phase === 'damaged' ? [false] : [])
            if (ordinary) {
              // Both requests succeed online, including the network fallback.
              expect(delivered).toEqual(expect.arrayContaining(['script', 'stylesheet']))
              await expect(page.locator('main details svg')).toHaveCount(8)
            }
            expect(served).toBe(1)
            await page.close()
            await context.setOffline(true)
            retry = await context.newPage()
            if (assetDamage) {
              const failures: string[] = []
              retry.on('requestfailed', request => failures.push(request.resourceType()))
              expect((await retry.goto(origin + '/exercises'))?.fromServiceWorker()).toBe(true)
              if (phase !== 'style' && phase !== 'ordinary style') {
                expect(failures).toContain('script')
                await expect(retry.locator('#root')).toBeEmpty()
              }
              if (phase !== 'script' && phase !== 'ordinary script') expect(failures).toContain('stylesheet')
            } else {
              await expect(retry.goto(origin + '/exercises')).rejects.toThrow(
                phase === 'damaged' ? /ERR_INTERNET_DISCONNECTED/ : /ERR_FAILED/
              )
            }
            await context.setOffline(false)
            const onlineFailures: string[] = []
            if (phase === 'broken response') {
              retry.on('requestfailed', request => {
                if (request.failure()?.errorText === 'net::ERR_FAILED') onlineFailures.push(request.resourceType())
              })
            }
            await retry.goto(origin + '/exercises')
            if (phase === 'broken response') {
              // No script can run even online. Let the browser update the
              // registration on navigation, then release the damaged worker.
              expect(onlineFailures).toEqual(expect.arrayContaining(['script', 'stylesheet']))
              await expect(retry.locator('#root')).toBeEmpty()
              await expect.poll(() => retry.evaluate(async () =>
                (await navigator.serviceWorker.ready).waiting?.state
              )).toBe('installed')
              await retry.close()
              retry = await context.newPage()
              await retry.goto(origin + '/exercises')
            }
            await expectShell(retry)
            expect(served).toBeGreaterThan(1)
          } else {
            await expectShell(page)
            expect(probes).toEqual([true])
          }
        } else if (workout) {
          const start = Date.UTC(2026, 11, 2, 12)
          await page.goto(origin)
          if (!install) await expectStatus(page.getByText(unavailable))
          if (!firstVisit && !install) {
            await page.reload()
            await expectStatus(page.getByText(unavailable))
          }
          await expect.poll(() => served).toBeGreaterThan(0)
          expect(await page.evaluate(() => navigator.serviceWorker.controller?.state ?? null))
            .toBe(firstVisit || install ? null : 'activated')
          await page.clock.setFixedTime(start)
          const original = await page.evaluateHandle(() => {
            const state = { controller: navigator.serviceWorker.controller, changes: 0 }
            navigator.serviceWorker.addEventListener('controllerchange', () => state.changes++)
            return state
          })
          const check = () => page.evaluate(({ controller, changes }) =>
            (!controller || controller.state === 'activated') && navigator.serviceWorker.controller === controller && changes === 0,
          original)
          async function activate(name: string) {
            const button = page.getByRole('button', { name, exact: true })
            await expect(button).toBeVisible()
            await expect(button).toBeEnabled()
            await button.press('Enter')
          }
          for (const name of ['Настроить профиль', 'Сохранить профиль', 'Начать']) await activate(name)
          const other = await context.newPage()
          const before = served
          damaged = false
          if (phase === 'race') {
            await other.goto(origin + '/exercises')
            await expect.poll(() => served).toBeGreaterThan(before)
          }
          await activate('Готов')
          if (phase === 'race') release()
          await activate('Разминка выполнена')
          await page.getByRole('spinbutton').fill('1')
          if (install) {
            if (phase === 'late install') await expectStatus(page.getByText(unavailable), 8000)
            release()
            await other.close()
          } else {
            if (phase === 'set' || firstVisit) await other.goto(origin + '/exercises')
            await expectStatus(other.getByText(unavailable))
            await expect.poll(() => page.evaluate(async () =>
              (await navigator.serviceWorker.ready).waiting?.state
            )).toBe('installed')
            if (phase === 'race' || firstVisit) await other.close()
          }
          if (install || firstVisit) {
            await expect.poll(() => page.evaluate(async () => {
              const registration = await navigator.serviceWorker.ready
              return !registration.waiting && registration.active?.state === 'activated'
            })).toBe(true)
            await expectStatus(page.getByText(unavailable))
          }
          await expect(page.getByRole('spinbutton')).toHaveValue('1')
          for (let set = 1; set <= 5; set++) {
            if (set > 1) await page.getByRole('spinbutton').fill('1')
            expect(await check()).toBe(true)
            await activate('Подтвердить подход')
            if (set < 5) {
              await endRest(page, start + set * 120_000)
              await activate('Можно начинать')
            }
          }
          expect(await check()).toBe(true)
          await activate('Сохранить итог')
          await expect(page.getByText('Всего повторений: 5')).toBeVisible()
          if (!other.isClosed()) await expectStatus(other.getByText(ready))
          await expectStatus(page.getByText(ready))
          const result = page.url()
          if (!other.isClosed()) await other.close()
          await page.close()
          await context.setOffline(true)
          retry = await context.newPage()
          expect((await retry.goto(result))?.fromServiceWorker()).toBe(true)
          await expect(retry.getByRole('list', { name: 'Результаты подходов' }).locator('strong'))
            .toHaveText(['1', '1', '1', '1', '1'])
        } else if (phase === 'initial') {
          await page.goto(origin)
          await expectStatus(page.getByText(unavailable))
          await expect(page.getByText(ready)).toHaveCount(0)
          expect(served).toBeGreaterThan(0)
          expect(await page.evaluate(async () =>
            (await navigator.serviceWorker.getRegistration('/'))?.active?.state
          )).toBe('activated')
          damaged = false
          await page.reload()
        } else {
          await page.goto(origin + '/exercises')
          await expectShell(page)
          const previous = await page.evaluateHandle(() => navigator.serviceWorker.controller)
          const before = served
          damaged = true
          await page.evaluate(async () => { await (await navigator.serviceWorker.ready).update() })
          expect(served).toBeGreaterThan(before)
          const state = () => page.evaluate(async () => {
            const registration = await navigator.serviceWorker.ready
            return registration.installing?.state ?? registration.waiting?.state
          })
          await expect.poll(state).toBe(mode === 'installing' ? 'installing' : 'installed')
          await expectStatus(page.getByText(unavailable))
          const other = await context.newPage()
          await other.goto(origin + '/exercises')
          await expectStatus(other.getByText(unavailable))
          await expect(other.getByText(ready)).toHaveCount(0)
          release()
          await expect.poll(state).toBe('installed')
          expect(await page.evaluate(old => navigator.serviceWorker.controller === old, previous)).toBe(true)
          await expect(page.locator('main details svg')).toHaveCount(8)
          await other.close()
          await expectStatus(page.getByText(unavailable))
          await page.close()
          await context.setOffline(true)
          retry = await context.newPage()
          await expect(retry.goto(origin + '/exercises')).rejects.toThrow(/ERR_INTERNET_DISCONNECTED/)
          damaged = false
          await context.setOffline(false)
          await retry.goto(origin + '/exercises')
        }
        await expectStatus(retry.getByText(ready))
        await retry.close()
        await context.setOffline(true)
        for (let i = 0; i < (ordinary ? 2 : 1); i++) {
          const reopened = await context.newPage()
          expect((await reopened.goto(origin + '/exercises'))?.fromServiceWorker()).toBe(true)
          await expectShell(reopened)
          if (ordinary) {
            await reopened.locator('main summary').first().click()
            await expect(reopened.locator('main details svg').first()).toBeVisible()
          }
          await reopened.close()
        }
      } finally {
        release()
        server.close()
        server.closeAllConnections()
      }
    })
  }
}

test('does not claim offline readiness when icon preparation fails', async ({ page }) => {
  await page.route('**/icon.svg', route => route.abort())
  await page.goto('/')
  await expectStatus(page.getByText('Офлайн-режим пока недоступен'))
  await expect(page.getByText(ready)).toHaveCount(0)
  await page.unroute('**/icon.svg')
  await page.reload()
  await expectStatus(page.getByText(ready))
})

test('retries an empty cached module before reporting offline readiness', async ({ page, context }) => {
  const moduleURL = '**/assets/index-*.js'
  await page.route(moduleURL, route => route.request().resourceType() === 'fetch'
    ? route.fulfill({ status: 200, contentType: 'text/javascript', body: '' })
    : route.continue())
  await page.goto('/')
  await expectStatus(page.getByText('Офлайн-режим пока недоступен'))
  await expect(page.getByText(ready)).toHaveCount(0)

  await page.unroute(moduleURL)
  await page.reload()
  await expectStatus(page.getByText(ready))
  await page.close()
  await context.setOffline(true)
  const reopened = await context.newPage()
  expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
  await expectStatus(reopened.getByText(ready))
  await expect(reopened.locator('main details svg')).toHaveCount(8)
})

test('offline build pin matches the production shell', async ({ request }) => {
  const html = await (await request.get('/')).body()
  const assets = Array.from(html.toString().matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), match => match[1])
  expect(assets[0]).toMatch(/\.js$/)
  const bodies = await Promise.all(assets.map(async path => (await request.get(path)).body()))
  const pin = [html, ...bodies].map(bytes => createHash('sha256').update(bytes).digest('hex')).join('.')
  const worker = await (await request.get('/sw.js')).text()
  expect(worker, "Update public/sw.js after npm run build: const buildPin = '" + pin + "'")
    .toContain("const buildPin = '" + pin + "'")
})

for (const mode of ['invalid JS', 'valid JS', 'CSS', 'HTML', 'racing JS']) {
  test('rejects repeated same-size damage to ' + mode, async ({ page, context }) => {
    const target = mode === 'HTML' ? '/' : mode === 'CSS' ? '.css' : '.js'
    const damaged: string[] = []
    await page.route(url => target === '/' ? url.pathname === '/'
      : url.pathname.startsWith('/assets/') && url.pathname.endsWith(target), async route => {
      const request = route.request()
      const verify = new URL(request.url()).searchParams.has('verify')
      if (!verify && request.resourceType() !== 'fetch') return route.continue()
      const response = await route.fetch()
      const body = await response.body()
      if (mode === 'invalid JS') body[0] = 0
      else if (mode === 'CSS') {
        // Latin-1 keeps match indices aligned with bytes even after UTF-8 text.
        const color = /:\s*#[0-9a-f]{6}(?=\s*[;}])/i.exec(body.toString('latin1'))
        if (!color) throw new Error('Expected a six-digit CSS color declaration')
        const offset = color.index + color[0].length - 1
        body[offset] = body[offset] === 48 ? 49 : 48
      } else {
        const offset = body.indexOf('GymBro')
        expect(offset).toBeGreaterThan(0)
        body[offset + 1] = 120
      }
      damaged.push(createHash('sha256').update(body).digest('hex'))
      await route.fulfill({ response, body })
    })
    const other = mode === 'racing JS' ? await context.newPage() : undefined
    if (other) {
      // Hold the final independent check until another tab publishes a good shell.
      await page.route('**/sw.js', async route => {
        await other.goto('/exercises')
        await expectStatus(other.getByText(ready))
        await route.continue()
      })
    }
    await page.goto('/exercises')
    await expect(page.locator('main details svg')).toHaveCount(8)
    await expectStatus(page.getByText('Офлайн-режим пока недоступен'))
    expect(damaged).toHaveLength(2)
    expect(damaged[0]).toBe(damaged[1])
    if (other) {
      await expectStatus(other.getByText(ready))
      await other.close()
    } else {
      expect(await page.evaluate(async () => !!(await caches.match('/')))).toBe(false)
      expect(await page.evaluate(async () => !!(await caches.match(document.querySelector('script')!.src)))).toBe(false)
      expect(await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()))).toBe(false)
    }
    await page.close()
    if (!other) {
      const retry = await context.newPage()
      await retry.goto('/exercises')
      await expectStatus(retry.getByText(ready))
      await expect(retry.locator('main details svg')).toHaveCount(8)
      await retry.close()
    }
    await context.setOffline(true)
    const offline = await context.newPage()
    expect((await offline.goto('/exercises'))?.fromServiceWorker()).toBe(true)
    await expectStatus(offline.getByText(ready))
    await expect(offline.locator('main details svg')).toHaveCount(8)
  })
}

for (const mode of ['partial', 'same-size corrupt']) {
  test('rejects a ' + mode + ' module and retries after closing the tab', async ({ page, context }) => {
    await page.route('**/assets/index-*.js', async route => {
      if (route.request().resourceType() !== 'fetch') return route.continue()
      const bytes = await (await route.fetch()).body()
      expect(bytes.length).toBeGreaterThan(1024)
      const body = mode === 'partial' ? bytes.subarray(0, 1024) : bytes.fill(0, 0, 1024)
      await route.fulfill({ status: 200, contentType: 'text/javascript', body })
    })
    await page.goto('/')
    await expectStatus(page.getByText('Офлайн-режим пока недоступен'))
    await expect(page.getByText(ready)).toHaveCount(0)
    expect(await page.evaluate(async () => !!(await caches.match(document.querySelector('script')!.src)))).toBe(false)
    await page.close()

    const retry = await context.newPage()
    await retry.goto('/exercises')
    await expectStatus(retry.getByText(ready))
    await retry.close()
    await context.setOffline(true)
    const reopened = await context.newPage()
    expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
    await expectStatus(reopened.getByText(ready))
    await expect(reopened.locator('main details svg')).toHaveCount(8)
  })
}

test('repairs a corrupt cached entry online before reopening offline', async ({ page, context }) => {
  await page.goto('/')
  await expectStatus(page.getByText(ready))
  const src = await page.evaluate(async () => {
    const url = document.querySelector('script')!.src
    const cache = await caches.open((await caches.keys())[0])
    const bytes = new Uint8Array(await (await cache.match(url))!.arrayBuffer())
    bytes.fill(0, 0, 1024) // Same size and media type, different content.
    await cache.put(url, new Response(bytes, { headers: { 'Content-Type': 'text/javascript' } }))
    return url
  })
  await page.close()

  const retry = await context.newPage()
  const moduleResponse = retry.waitForResponse(src)
  await retry.goto('/exercises')
  expect((await moduleResponse).fromServiceWorker()).toBe(true)
  await expect(retry.locator('main details svg')).toHaveCount(8)
  await expectStatus(retry.getByText(ready))
  await retry.close()
  await context.setOffline(true)
  const reopened = await context.newPage()
  expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
  await expectStatus(reopened.getByText(ready))
  await expect(reopened.locator('main details svg')).toHaveCount(8)
})

for (const mode of ['truncated HTML', 'text/plain']) {
  test('rejects ' + mode + ' during warmup and recovers offline', async ({ page, context }) => {
    await page.route('/', async route => {
      if (route.request().resourceType() !== 'fetch') return route.continue()
      const response = await route.fetch()
      const html = await response.text()
      await route.fulfill({
        status: 200,
        contentType: mode === 'text/plain' ? mode : 'text/html',
        body: mode === 'text/plain' ? html : html.split('</head>')[0] + '</head>',
      })
    })
    await page.goto('/')
    await expectStatus(page.getByText('Офлайн-режим пока недоступен'))
    await expect(page.getByText(ready)).toHaveCount(0)
    expect(await page.evaluate(async () => !!(await caches.match('/')))).toBe(false)
    await page.unroute('/')
    await page.reload()
    await expectStatus(page.getByText(ready))
    await page.close()
    await context.setOffline(true)
    const reopened = await context.newPage()
    expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
    await expectStatus(reopened.getByText(ready))
    await expect(reopened.locator('main details svg')).toHaveCount(8)
  })
}

test('a late empty module cannot overwrite another tab’s working cache', async ({ page, context }) => {
  const slow = await context.newPage()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await slow.route('**/assets/index-*.js', async route => {
    if (route.request().resourceType() !== 'fetch') return route.continue()
    await gate
    await route.fulfill({ status: 200, contentType: 'text/javascript', body: '' })
  })
  const pending = slow.waitForRequest(r => r.resourceType() === 'fetch' && r.url().endsWith('.js'))
  try {
    await slow.goto('/', { waitUntil: 'domcontentloaded' })
    await pending
    await page.goto('/')
    await expectStatus(page.getByText(ready))
  } finally {
    release()
  }
  await expectStatus(slow.getByText('Офлайн-режим пока недоступен'))
  await slow.close()
  await expectStatus(page.getByText(ready))
  await page.close()
  await context.setOffline(true)
  const reopened = await context.newPage()
  expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
  await expectStatus(reopened.getByText(ready))
  await expect(reopened.locator('main details svg')).toHaveCount(8)
})

test('is installable in a regular browser profile', async ({ baseURL, channel }, testInfo) => {
  const context = await chromium.launchPersistentContext(testInfo.outputPath('profile'), { baseURL, channel })
  try {
    const page = await context.newPage()
    await page.goto('/')
    await expectStatus(page.getByText(ready))
    const cdp = await context.newCDPSession(page)
    await cdp.send('Page.enable')
    expect((await cdp.send('Page.getInstallabilityErrors')).installabilityErrors).toEqual([])
  } finally {
    await context.close()
  }
})

test('cold start, offline exercises, workout and persistent history', async ({ page, context, baseURL }) => {
  await context.setOffline(true)
  await expect(page.goto('/')).rejects.toThrow(/ERR_INTERNET_DISCONNECTED/)
  await context.setOffline(false)
  await page.goto('/')
  await expectStatus(page.getByText(ready))
  await expect(page.locator('head link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest')
  const manifest = await page.evaluate(async () => (await fetch('/manifest.webmanifest')).json())
  expect(manifest).toMatchObject({
    name: 'GymBro', start_url: '/', scope: '/', display: 'standalone',
    icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
  })
  expect(await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    return [registration.scope, registration.active?.state, new URL(registration.active!.scriptURL).pathname]
  })).toEqual([baseURL + '/', 'activated', '/sw.js'])
  await page.close()
  await context.setOffline(true)

  const workout = await context.newPage()
  const start = Date.UTC(2026, 11, 2, 12)
  await workout.clock.setFixedTime(start)
  expect((await workout.goto('/exercises'))?.fromServiceWorker()).toBe(true)
  expect(await workout.evaluate(() => navigator.onLine)).toBe(false)
  await expectStatus(workout.getByText(ready))
  const cards = workout.locator('main details').filter({ has: workout.locator('svg') })
  await expect(cards).toHaveCount(8)
  for (const card of await cards.all()) {
    await card.locator('summary').click()
    await expect(card.getByRole('img')).toBeVisible()
    await expect(card.locator('p').first()).toBeVisible()
  }
  await workout.getByRole('link', { name: 'Сегодня' }).click()
  const click = (name: string) => workout.getByRole('button', { name, exact: true }).click()
  for (const name of ['Настроить профиль', 'Сохранить профиль', 'Начать', 'Готов', 'Разминка выполнена']) {
    await click(name)
  }
  await workout.getByText('Техника выполнения', { exact: true }).click()
  await expect(workout.getByText(/Возьмитесь за перекладину прямым хватом/)).toBeVisible()
  for (let set = 1; set <= 5; set++) {
    await workout.getByRole('spinbutton').fill('1')
    await click('Подтвердить подход')
    if (set < 5) {
      await endRest(workout, start + set * 120_000)
      await click('Можно начинать')
    }
  }
  await click('Сохранить итог')
  await expect(workout).toHaveURL(/\/workouts\/[^/]+$/)
  await expect(workout.getByRole('status')).toHaveText('Результат сохранён на этом устройстве.')
  await expect(workout.getByText('Всего повторений: 5')).toBeVisible()
  const result = workout.url()
  const id = await workout.locator('.workout-id code').innerText()
  expect(result).toBe(baseURL + '/workouts/' + encodeURIComponent(id))
  await workout.close()

  const direct = await context.newPage()
  const selected = '/workouts/id/selected#' + encodeURIComponent(JSON.stringify(id))
  expect((await direct.goto(selected))?.fromServiceWorker()).toBe(true)
  const expectSaved = async () => {
    await expect(direct).toHaveURL(selected)
    await expect(direct.locator('.workout-id code')).toHaveText(id)
    await expect(direct.getByText('Всего повторений: 5')).toBeVisible()
    await expect(direct.getByRole('list', { name: 'Результаты подходов' }).locator('strong'))
      .toHaveText(['1', '1', '1', '1', '1'])
  }
  await expectSaved()
  await direct.goto('/workouts/id/selected#%FF')
  await expect(direct.getByText('Результат не найден в локальном хранилище.')).toBeVisible()
  await expect(direct.locator('.workout-id code')).toHaveCount(0)
  await direct.goBack()
  await expectSaved()
  await direct.close()

  const history = await context.newPage()
  await history.clock.setFixedTime(start + 600_000)
  expect((await history.goto('/progress'))?.fromServiceWorker()).toBe(true)
  await history.getByRole('list', { name: 'История тренировок' }).getByRole('link').click()
  await expect(history).toHaveURL(result)
  expect((await history.reload())?.fromServiceWorker()).toBe(true)
  await expect(history.getByRole('list', { name: 'Результаты подходов' }).locator('strong'))
    .toHaveText(['1', '1', '1', '1', '1'])
})

async function expectShell(page: Page) {
  await expectStatus(page.getByText(ready))
  await expect(page.locator('main details svg')).toHaveCount(8)
  const shell = await page.evaluate(async () => {
    const manifest = await (await fetch('/manifest.webmanifest')).json()
    const icon = new Image()
    icon.src = manifest.icons[0].src
    await icon.decode()
    const styles = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]')
    return [manifest.name, icon.naturalWidth, (styles?.sheet?.cssRules.length ?? 0) > 0]
  })
  expect(shell).toEqual(['GymBro', 512, true])
}

for (const [pattern, mode] of [
  ['**/manifest.webmanifest', 'first byte'],
  ['**/icon.svg', 'first byte'],
  ['**/assets/index-*.css', 'first byte'],
  ['**/assets/index-*.css', 'same size'],
]) {
  test('rejects broken ' + pattern + ' (' + mode + ') and retries after closing', async ({ page, context }) => {
    let intercepted = false
    await page.route(pattern, async route => {
      if (route.request().resourceType() !== 'fetch') return route.continue()
      const response = await route.fetch()
      const bytes = await response.body()
      const body = mode === 'first byte' ? bytes.subarray(0, 1) : bytes.fill(32)
      intercepted = true
      await route.fulfill({ status: 200, contentType: response.headers()['content-type'], body })
    })
    await page.goto('/')
    await expectStatus(page.getByText('Офлайн-режим пока недоступен'))
    expect(intercepted).toBe(true)
    await expect(page.getByText(ready)).toHaveCount(0)
    expect(await page.evaluate(async () => !!(await caches.match('/')))).toBe(false)
    await page.close()

    const retry = await context.newPage()
    await retry.goto('/exercises')
    await expectShell(retry)
    await retry.close()
    await context.setOffline(true)
    const offline = await context.newPage()
    expect((await offline.goto('/exercises'))?.fromServiceWorker()).toBe(true)
    await expectShell(offline)
  })
}

test('rebuilds damaged HTML, stylesheet, manifest and icon with an active worker', async ({ page, context }) => {
  await page.goto('/exercises')
  await expectShell(page)
  const originals = await page.evaluate(async () => {
    const cache = await caches.open((await caches.keys())[0])
    const css = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]')!.href
    return Promise.all(['/', css, '/manifest.webmanifest', '/icon.svg'].map(async url => {
      const response = (await cache.match(url))!
      const text = await response.text()
      const body = url === css ? '' : text.slice(0, 1)
      await cache.put(url, new Response(body, { headers: { 'Content-Type': response.headers.get('Content-Type')! } }))
      return { url, text }
    }))
  })
  await page.close()

  for (const offline of [false, true]) {
    await context.setOffline(offline)
    const reopened = await context.newPage()
    expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
    await expectShell(reopened)
    const restored = await reopened.evaluate(async entries => Promise.all(entries.map(async ({ url }) =>
      (await caches.match(url))?.text()
    )), originals)
    expect(restored).toEqual(originals.map(({ text }) => text))
    await reopened.close()
  }
})

test('rejects a worker update with only the old module digest', async ({ page, context }) => {
  await page.goto('/exercises')
  await expectShell(page)
  const rejected = await page.evaluate(async () => {
    const current = (await navigator.serviceWorker.ready).active!.scriptURL
    const old = new URL(current)
    old.searchParams.set('sha256', old.searchParams.get('sha256')!.split('.')[1])
    try {
      await navigator.serviceWorker.register(old, { scope: '/' })
      return false
    } catch {
      return (await navigator.serviceWorker.ready).active?.scriptURL === current
    }
  })
  expect(rejected).toBe(true)
  // Even a well-formed registration cannot pin an unrelated production module.
  expect(await page.evaluate(async () => {
    const current = (await navigator.serviceWorker.ready).active!.scriptURL
    const wrong = new URL(current)
    const hashes = wrong.searchParams.get('sha256')!.split('.')
    hashes[1] = '0'.repeat(64)
    wrong.searchParams.set('sha256', hashes.join('.'))
    try {
      await navigator.serviceWorker.register(wrong, { scope: '/' })
      return false
    } catch {
      return (await navigator.serviceWorker.ready).active?.scriptURL === current
    }
  })).toBe(true)
  await page.close()
  await context.setOffline(true)
  const reopened = await context.newPage()
  expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
  await expectShell(reopened)
})
