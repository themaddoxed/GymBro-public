import { chromium, expect, test } from '@playwright/test'

const ready = 'Готово к работе без сети'

test('does not claim offline readiness when icon preparation fails', async ({ page }) => {
  await page.route('**/icon.svg', route => route.abort())
  await page.goto('/')
  await expect(page.getByText('Офлайн-режим пока недоступен')).toBeVisible()
  await expect(page.getByText(ready)).toHaveCount(0)
  await page.unroute('**/icon.svg')
  await page.reload()
  await expect(page.getByText(ready)).toBeVisible()
})

test('retries an empty cached module before reporting offline readiness', async ({ page, context }) => {
  const moduleURL = '**/assets/index-*.js'
  await page.route(moduleURL, route => route.request().resourceType() === 'fetch'
    ? route.fulfill({ status: 200, contentType: 'text/javascript', body: '' })
    : route.continue())
  await page.goto('/')
  await expect(page.getByText('Офлайн-режим пока недоступен')).toBeVisible()
  await expect(page.getByText(ready)).toHaveCount(0)

  await page.unroute(moduleURL)
  await page.reload()
  await expect(page.getByText(ready)).toBeVisible()
  await page.close()
  await context.setOffline(true)
  const reopened = await context.newPage()
  expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
  await expect(reopened.getByText(ready)).toBeVisible()
  await expect(reopened.locator('main details svg')).toHaveCount(8)
})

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
    await expect(page.getByText('Офлайн-режим пока недоступен')).toBeVisible()
    await expect(page.getByText(ready)).toHaveCount(0)
    expect(await page.evaluate(async () => !!(await caches.match(document.querySelector('script')!.src)))).toBe(false)
    await page.close()

    const retry = await context.newPage()
    await retry.goto('/exercises')
    await expect(retry.getByText(ready)).toBeVisible()
    await retry.close()
    await context.setOffline(true)
    const reopened = await context.newPage()
    expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
    await expect(reopened.getByText(ready)).toBeVisible()
    await expect(reopened.locator('main details svg')).toHaveCount(8)
  })
}

test('repairs a corrupt cached entry online before reopening offline', async ({ page, context }) => {
  await page.goto('/')
  await expect(page.getByText(ready)).toBeVisible()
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
  await expect(retry.getByText(ready)).toBeVisible()
  await retry.close()
  await context.setOffline(true)
  const reopened = await context.newPage()
  expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
  await expect(reopened.getByText(ready)).toBeVisible()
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
    await expect(page.getByText('Офлайн-режим пока недоступен')).toBeVisible()
    await expect(page.getByText(ready)).toHaveCount(0)
    expect(await page.evaluate(async () => !!(await caches.match('/')))).toBe(false)
    await page.unroute('/')
    await page.reload()
    await expect(page.getByText(ready)).toBeVisible()
    await page.close()
    await context.setOffline(true)
    const reopened = await context.newPage()
    expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
    await expect(reopened.getByText(ready)).toBeVisible()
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
    await expect(page.getByText(ready)).toBeVisible()
  } finally {
    release()
  }
  await expect(slow.getByText('Офлайн-режим пока недоступен')).toBeVisible()
  await slow.close()
  await expect(page.getByText(ready)).toBeVisible()
  await page.close()
  await context.setOffline(true)
  const reopened = await context.newPage()
  expect((await reopened.goto('/exercises'))?.fromServiceWorker()).toBe(true)
  await expect(reopened.getByText(ready)).toBeVisible()
  await expect(reopened.locator('main details svg')).toHaveCount(8)
})

test('is installable in a regular browser profile', async ({ baseURL, channel }, testInfo) => {
  const context = await chromium.launchPersistentContext(testInfo.outputPath('profile'), { baseURL, channel })
  try {
    const page = await context.newPage()
    await page.goto('/')
    await expect(page.getByText(ready)).toBeVisible()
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
  await expect(page.getByText(ready)).toBeVisible()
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
  await expect(workout.getByText(ready)).toBeVisible()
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
      await expect(workout.getByRole('timer')).toHaveText('2:00')
      await workout.clock.setFixedTime(start + set * 120_000)
      await click('Можно начинать')
    }
  }
  await click('Сохранить итог')
  await expect(workout).toHaveURL(/\/workouts\/[^/]+$/)
  await expect(workout.getByRole('status')).toHaveText('Результат сохранён на этом устройстве.')
  await expect(workout.getByText('Всего повторений: 5')).toBeVisible()
  const result = workout.url()
  await workout.close()

  const history = await context.newPage()
  await history.clock.setFixedTime(start + 600_000)
  expect((await history.goto('/progress'))?.fromServiceWorker()).toBe(true)
  await history.getByRole('list', { name: 'История тренировок' }).getByRole('link').click()
  await expect(history).toHaveURL(result)
  expect((await history.reload())?.fromServiceWorker()).toBe(true)
  await expect(history.getByRole('list', { name: 'Результаты подходов' }).locator('strong'))
    .toHaveText(['1', '1', '1', '1', '1'])
})
