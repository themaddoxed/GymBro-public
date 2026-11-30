import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { catalogVersion, getCatalog } from '../src/catalog'

const warmupSource = readFileSync(new URL('../docs/domain-and-warmup.md', import.meta.url), 'utf8')
const approvedWarmup = warmupSource.match(/^## Карточка разминки\r?\n([\s\S]*?)^## /m)?.[1]
const approvedName = approvedWarmup?.match(/^\*\*Название\*\* — «([^»]+)»\.$/m)?.[1]
const approvedInstructions = approvedWarmup?.match(/^\*\*Инструкция\*\* — «([^»]+)»$/m)?.[1]

test('serves eight exercise cards and the warmup from the production build', async ({ page }) => {
  if (!approvedName || !approvedInstructions) throw new Error('В источнике разминки отсутствует эталонное название или инструкция.')

  const outsideRequests: string[] = []
  await page.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === new URL(page.url()).origin) return route.continue()
    if (route.request().isNavigationRequest() && page.url() === 'about:blank') return route.continue()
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
  const warmupTitle = page.getByText(approvedName, { exact: true })
  const warmupCard = cards.filter({ has: warmupTitle })
  await expect(warmupTitle).toHaveCount(1)
  await expect(warmupTitle).toBeVisible()
  await expect(warmupCard.getByText(approvedInstructions, { exact: true })).toBeVisible()
  await expect(warmupCard.getByRole('link', { name: 'Эталон карточки для спецификации 0.1.3' })).toHaveAttribute(
    'href', 'https://github.com/themaddoxed/GymBro-public/blob/b1af02cd4b9c31abb9600411bee776e8e4131910/docs/domain-and-warmup.md#карточка-разминки',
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
