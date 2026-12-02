import { expect, test, type Locator } from '@playwright/test'

test.use({ viewport: { width: 360, height: 800 }, reducedMotion: 'reduce' })

test('completes and reopens the first workout at 360 CSS px with 200% CSS text and reduced motion', async ({ page }) => {
  const start = Date.UTC(2026, 11, 2, 12)
  await page.clock.setFixedTime(new Date(start))
  await page.goto('/')

  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const heading = page.getByRole('heading', { level: 1 })
  const setup = button('Настроить профиль')
  const fontSize = (target: Locator) => target.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))
  await expect(setup).toBeVisible()
  const normalHeading = await fontSize(heading)
  const normalButton = await fontSize(setup)
  const normalRoot = await fontSize(page.locator('html'))

  // This is computed CSS text scaling in the browser, independent of OS text settings.
  await page.addStyleTag({ content: ':root { font-size: 200% !important; }' })
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    document.documentElement.style.setProperty('font-size', '200%', 'important')
  }, { once: true }))
  expect(await fontSize(heading)).toBe(normalHeading * 2)
  expect(await fontSize(setup)).toBe(normalButton * 2)

  async function checkLayout(step: string) {
    const layout = await page.evaluate(() => ({
      width: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      font: parseFloat(getComputedStyle(document.documentElement).fontSize),
      reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
      hasRunningAnimation: document.getAnimations().some((animation) => animation.playState === 'running'),
    }))
    expect(layout, step).toEqual({ width: 360, scrollWidth: 360, font: normalRoot * 2, reducedMotion: true, hasRunningAnimation: false })
  }

  async function checkKeyboardTarget(target: Locator, step: string) {
    await expect(target).toBeVisible()
    for (let count = 0; count < 20 && !await target.evaluate((element) => element === document.activeElement); count++) {
      await page.keyboard.press('Tab')
    }
    await expect(target, step).toBeFocused()
    const metrics = await target.evaluate((element) => {
      const { width, height, left, right } = element.getBoundingClientRect()
      const focusVisible = element.matches(':focus-visible') && getComputedStyle(element).outlineStyle !== 'none'
      return { width, height, left, right, focusVisible }
    })
    expect(metrics.width, step).toBeGreaterThanOrEqual(44)
    expect(metrics.height, step).toBeGreaterThanOrEqual(44)
    expect(metrics.left, step).toBeGreaterThanOrEqual(0)
    expect(metrics.right, step).toBeLessThanOrEqual(360)
    expect(metrics.focusVisible, step).toBe(true)
  }

  async function activate(name: string) {
    const target = button(name)
    await expect(target).toBeEnabled()
    await checkLayout(name)
    await checkKeyboardTarget(target, name)
    await page.keyboard.press('Enter')
  }

  await activate('Настроить профиль')
  await activate('Сохранить профиль')
  await activate('Начать')
  await activate('Готов')
  await expect(page.getByRole('heading', { name: 'Разминка плеч и кистей перед подтягиваниями' })).toBeVisible()
  await activate('Разминка выполнена')
  for (let ordinal = 1; ordinal <= 5; ordinal++) {
    await expect(page.getByRole('heading', { name: `Подход ${ordinal} из 5` })).toBeVisible()
    const input = page.getByRole('spinbutton', { name: 'Выполнено повторений' })
    await checkKeyboardTarget(input, `Ввод подхода ${ordinal}`)
    await page.keyboard.type('1')
    await activate('Подтвердить подход')
    if (ordinal < 5) {
      await expect(page.getByRole('timer')).toHaveText('2:00')
      await checkLayout(`Отдых после подхода ${ordinal}`)
      await page.clock.setFixedTime(new Date(start + ordinal * 120_000))
      await activate('Можно начинать')
    }
  }

  const total = page.getByText('Всего повторений: 5', { exact: true })
  const status = page.getByRole('status')
  await activate('Сохранить итог')
  await expect(page.getByRole('heading', { name: 'Тренировка завершена', exact: true })).toBeVisible()
  await expect(status).toHaveText('Результат сохранён на этом устройстве.')
  await expect(total).toBeVisible()
  const savedId = await page.locator('code').innerText()
  expect(savedId).toMatch(/^[a-f0-9-]+$/)
  await expect(page).toHaveURL(`/workouts/${savedId}`)
  await checkLayout('Сохранённый итог')
  await checkKeyboardTarget(page.getByRole('link', { name: 'Вернуться на сегодня' }), 'Возврат с итога')

  await page.reload()
  await expect(status).toHaveText('Результат сохранён на этом устройстве.')
  await expect(page.locator('code')).toHaveText(savedId)
  await expect(total).toBeVisible()
  await checkLayout('Повторно открытый итог')
  const navigation = page.getByRole('navigation', { name: 'Основные разделы' })
  for (const name of ['Сегодня', 'Прогресс', 'Упражнения']) {
    const link = navigation.getByRole('link', { name, exact: true })
    await checkKeyboardTarget(link, name)
    const { height, lineHeight } = await link.evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      lineHeight: parseFloat(getComputedStyle(element).lineHeight),
    }))
    expect(height, name).toBeLessThanOrEqual(lineHeight + 1)
  }
})
