import { expect, test } from '@playwright/test'
import { catalogVersion, getCatalog, resolveWarmup } from '../src/catalog'
// Transcribed from the pinned source blob 44df548b015a09b38376f109e8af29ae83862410.
import approvedWarmup from '../fixtures/approved-warmup.json' with { type: 'json' }

test('serves eight exercise cards and the warmup from the production build', async ({ page, context, baseURL }) => {
  const outsideRequests: string[] = []
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === baseURL) return route.fallback()
    outsideRequests.push(route.request().url())
    return route.abort()
  })

  await page.goto('/exercises')
  const cards = page.locator('main details')
  await expect(cards).toHaveCount(9)
  const names = await cards.locator('summary').allTextContents()
  expect(new Set(names).size).toBe(9)
  for (const card of await cards.all()) {
    await card.locator('summary').click()
    await expect(card.locator('p').first()).toBeVisible()
  }
  const warmupTitle = page.locator('summary').and(page.getByText(approvedWarmup.name, { exact: true }))
  const warmupCard = cards.filter({ has: warmupTitle })
  await expect(warmupCard).toHaveCount(1)
  await expect(warmupCard.locator('summary')).toBeVisible()
  await expect(warmupCard.locator('p').first()).toHaveText(approvedWarmup.instructions)
  await expect(warmupCard.getByRole('link', { name: 'Эталон карточки для спецификации 0.1.3' })).toHaveAttribute(
    'href', approvedWarmup.sourceUrl,
  )
  const rowCard = cards.filter({ has: page.getByText('Горизонтальная тяга на устойчивой опоре', { exact: true }) })
  await expect(rowCard.getByText('Оборудование — Опора подходящей высоты с перекладиной или рукоятями для хвата.', { exact: true })).toBeVisible()
  await expect(rowCard.getByText('Подтверждена устойчивость опоры в направлении тяги', { exact: true })).toBeVisible()
  await expect(rowCard.getByText('Подходит закреплённая перекладина или другая опора, пригодность которой подтверждена для нагрузки в направлении тяги.')).toBeVisible()
  await expect(rowCard.getByText('Отдельные напольные брусья без такого подтверждения использовать нельзя.')).toBeVisible()
  await expect(page.getByText('Верхняя позиция доступна с опоры без прыжка')).toBeVisible()
  expect(outsideRequests).toEqual([])
})

test('preserves movement standards and separates reference exercises from the plan', () => {
  const catalog = getCatalog(catalogVersion)!
  expect(getCatalog('unknown')).toBeUndefined()
  expect(catalog.exercises).toHaveLength(8)
  expect(new Set(catalog.exercises.map(({ id }) => id)).size).toBe(8)
  expect(new Set(catalog.exercises.map(({ movementStandardId }) => movementStandardId)).size).toBe(8)
  expect(catalog.exercises.filter(({ assignment }) => assignment === 'main').map(({ id }) => id)).toEqual(['pullup_strict_pronated'])
  expect(catalog.exercises.filter(({ assignment }) => assignment === 'optional').map(({ id }) => id)).toEqual(['pushup_floor', 'squat_bodyweight'])
  expect(catalog.exercises.filter(({ trackingUnit }) => trackingUnit === 'seconds').map(({ id }) => id)).toEqual(['dead_hang_two_hands'])
  expect(catalog.exercises.find(({ id }) => id === 'inverted_row_supported')).toMatchObject({ assignment: 'reference', requiredCapabilities: ['Подтверждена устойчивость опоры в направлении тяги'] })
  expect(catalog.exercises.find(({ id }) => id === 'negative_pullup')).toMatchObject({ assignment: 'reference', requiredEquipment: ['Турник', 'Устойчивая опора подходящей высоты'] })
  expect(catalog.exercises.every(({ media }) => media.length === 0)).toBe(true)
})

test('resolves the published pilot snapshot to its pinned warmup card', () => {
  const pilotWarmup = resolveWarmup('gymbro-warmup-1')
  expect(pilotWarmup).toBe(getCatalog(catalogVersion)?.warmup)
  expect(pilotWarmup).toMatchObject({
    nameRu: approvedWarmup.name,
    instructionsRu: approvedWarmup.instructions,
    source: { href: approvedWarmup.sourceUrl },
  })
  expect(resolveWarmup('unknown')).toBeUndefined()
  expect(resolveWarmup('toString')).toBeUndefined()
})
