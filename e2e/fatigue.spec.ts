import { expect, test, type Page } from '@playwright/test'
import type { ReadinessCheck } from '../src/storage/workoutRepository'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const saved = (page: Page) => page.getByText('Отметка «Устал» сохранена. Вы выбрали отдых.')
const now = Date.UTC(2027, 0, 15, 12)

async function snapshot(page: Page) {
  return page.evaluate(async () => {
    const read = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await read(indexedDB.open('gymbro'))
    try {
      const stores = ['sessions', 'setLogs', 'timers', 'feedback', 'workoutOwners']
      const tx = db.transaction([...stores, 'readinessChecks', 'profiles'])
      const checks = read<ReadinessCheck[]>(tx.objectStore('readinessChecks').getAll())
      const profiles = read(tx.objectStore('profiles').getAllKeys())
      const workout = await Promise.all(stores.map((name) => read(tx.objectStore(name).getAll())))
      return { checks: await checks, profileId: (await profiles)[0], workout }
    } finally {
      db.close()
    }
  })
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date(now))
  await page.goto('/')
  await button(page, 'Настроить профиль').click()
  await button(page, 'Сохранить профиль').click()
  await expect(button(page, 'Начать')).toBeVisible()
})

async function reach(page: Page, name: string) {
  const target = button(page, name)
  await expect(target).toBeEnabled()
  for (let n = 0; n < 20 && !await target.evaluate((el) => el === document.activeElement); n++) {
    await page.keyboard.press('Tab')
  }
  await expect(target).toBeFocused()
  expect(await target.evaluate((el) => {
    const { width, height, left, right } = el.getBoundingClientRect()
    return width >= 44 && height >= 44 && left >= 0 && right <= 360 && document.documentElement.scrollWidth === 360 &&
      el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'
  }), name).toBe(true)
}

for (const start of ['Начать', 'Начать с дополнениями']) {
  for (const key of ['Enter', 'Space']) {
    test(`repeated ${key} cannot choose another answer from ${start}`, async ({ page }) => {
      await button(page, start).click()
      const before = await snapshot(page)
      await reach(page, 'Устал')
      await page.keyboard.press(key)
      await page.keyboard.press(key)
      await expect(button(page, 'Отдохнуть')).toBeEnabled()
      expect(await snapshot(page)).toEqual(before)

      await reach(page, 'Назад')
      await page.keyboard.press(key)
      await page.keyboard.press(key)
      await expect(button(page, 'Готов')).toBeEnabled()
      expect(await snapshot(page)).toEqual(before)
      await expect(page.getByRole('heading', { name: 'Как вы себя чувствуете?' })).toBeFocused()

      await reach(page, 'Готов')
      await page.keyboard.press(key)
      await expect(button(page, 'Разминка выполнена')).toBeEnabled()
      const started = await snapshot(page)
      expect(started.checks).toMatchObject([{ readiness: 'ready' }])
      expect(started.workout.map((rows) => rows.length)).toEqual([1, 0, 0, 0, 1])
    })
  }

  for (const scale of [100, 200]) {
    test(`rest by keyboard at ${scale}% from ${start}`, async ({ page }) => {
      await page.addStyleTag({ content: `:root { font-size: ${scale}% !important; }` })
      await button(page, start).click()
      for (const action of ['Готов', 'Есть боль', 'Устал']) await reach(page, action)
      await page.keyboard.press('Enter')
      await reach(page, 'Отдохнуть')
      const before = await snapshot(page)
      expect(before.checks).toEqual([])
      expect(before.workout).toEqual([[], [], [], [], []])
      await page.keyboard.press('Enter')
      await expect(saved(page)).toBeVisible()
      const after = await snapshot(page)
      expect(after.workout).toEqual(before.workout)
      expect(after.checks).toEqual([{
        id: expect.any(String), profileId: before.profileId, checkedAt: now,
        readiness: 'tired', painExerciseIds: [], resolvedPainEventIds: [],
      }])
      await page.reload()
      await expect(button(page, start)).toBeVisible()
      expect(await snapshot(page)).toEqual(after)
      await button(page, start).click()
      await button(page, 'Готов').click()
      await expect(button(page, 'Разминка выполнена')).toBeEnabled()
      const started = await snapshot(page)
      expect(started.checks).toContainEqual(after.checks[0])
      expect(started.checks).toContainEqual(expect.objectContaining({ readiness: 'ready' }))
    })
  }
}

test('back, abort and double retry preserve an existing restriction', async ({ page }) => {
  await button(page, 'Есть боль').click()
  const exercise = page.getByRole('checkbox', { name: 'Отжимания на брусьях', exact: true })
  await exercise.click()
  await expect(exercise).toBeChecked()
  await button(page, 'Подтвердить упражнения').click()
  await button(page, 'Начать').click()
  const before = await snapshot(page)
  await button(page, 'Устал').click()
  await expect(button(page, 'Отдохнуть')).toBeEnabled()
  await expect(button(page, 'Начать короткую')).toHaveCount(0)
  await button(page, 'Назад').click()
  await expect(button(page, 'Готов')).toBeEnabled()
  await button(page, 'Устал').click()
  await page.evaluate(() => {
    const add = IDBObjectStore.prototype.add
    IDBObjectStore.prototype.add = function (...args: Parameters<IDBObjectStore['add']>) {
      const request = add.apply(this, args)
      if (this.name === 'readinessChecks') {
        IDBObjectStore.prototype.add = add
        this.transaction.abort()
      }
      return request
    }
  })
  const rest = button(page, 'Отдохнуть')
  await rest.click()
  await expect(page.getByRole('alert')).toContainText('Не удалось сохранить')
  expect(await snapshot(page)).toEqual(before)
  await rest.evaluate((el: HTMLButtonElement) => { el.click(); el.click() })
  await expect(saved(page)).toBeVisible()
  await page.reload()
  await expect(page.getByRole('list', { name: 'Активные отметки боли' })).toContainText('Отжимания на брусьях')
  const after = await snapshot(page)
  expect(after.workout).toEqual(before.workout)
  expect(after.checks).toHaveLength(2)
  expect(after.checks).toContainEqual(before.checks[0])
  expect(after.checks).toContainEqual(expect.objectContaining({ readiness: 'tired', resolvedPainEventIds: [] }))
})

// Keep the old form visible without changing storage or the write path.
for (const winner of ['Готов', 'Есть боль', 'Отдохнуть']) {
  test(`a stale rest cannot overwrite ${winner}`, async ({ page, context }) => {
    const old = await context.newPage()
    await old.addInitScript(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden' })
      window.addEventListener('storage', (event) => event.stopImmediatePropagation(), true)
      window.BroadcastChannel = class extends BroadcastChannel {
        constructor(name: string) {
          super(name)
          this.addEventListener('message', (event) => event.stopImmediatePropagation(), true)
        }
      }
    })
    await old.goto('/')
    await button(old, 'Начать с дополнениями').click()
    await button(old, 'Устал').click()
    await button(page, 'Начать').click()
    if (winner === 'Отдохнуть') await button(page, 'Устал').click()
    await button(page, winner).click()
    if (winner === 'Есть боль') {
      const exercise = page.getByRole('checkbox', { name: 'Подтягивания', exact: true })
      await exercise.click()
      await expect(exercise).toBeChecked()
    } else if (winner === 'Готов') {
      await expect(button(page, 'Разминка выполнена')).toBeEnabled()
    } else {
      await expect(saved(page)).toBeVisible()
    }
    const before = await snapshot(page)
    await button(old, 'Отдохнуть').click()
    await expect(old.getByRole('alert')).toContainText('Не удалось сохранить')
    expect(await snapshot(old)).toEqual(before)
    await old.reload()
    if (winner === 'Есть боль') await expect(old.getByRole('checkbox', { name: 'Подтягивания', exact: true })).toBeChecked()
    if (winner === 'Готов') await expect(button(old, 'Разминка выполнена')).toBeDisabled()
    if (winner === 'Отдохнуть') await expect(button(old, 'Начать')).toBeEnabled()
    expect(await snapshot(old)).toEqual(before)
  })
}

test('rest invalidates a concurrent start already waiting for write access', async ({ page, context }) => {
  const other = await context.newPage()
  await other.goto('/')
  await button(other, 'Начать').click()
  await button(other, 'Устал').click()
  await button(page, 'Начать с дополнениями').click()
  await page.evaluate(() => {
    const request = navigator.locks.request.bind(navigator.locks)
    navigator.locks.request = (async (...args: Parameters<LockManager['request']>) => {
      navigator.locks.request = request
      await new Promise<void>((resolve) => {
        document.documentElement.dataset.start = 'waiting'
        window.addEventListener('release-start', () => resolve(), { once: true })
      })
      return request(...args)
    }) as LockManager['request']
  })
  await button(page, 'Готов').click()
  await expect(page.locator('html')).toHaveAttribute('data-start', 'waiting')
  await button(other, 'Отдохнуть').click()
  await expect(saved(other)).toBeVisible()
  const before = await snapshot(other)
  await page.evaluate(() => window.dispatchEvent(new Event('release-start')))
  await expect(page.getByRole('alert')).toContainText('Самочувствие изменилось')
  await expect(button(page, 'Начать')).toBeEnabled()
  expect(await snapshot(page)).toEqual(before)
})

test.describe('repeated taps', () => {
  test.use({ hasTouch: true })

  test('a second tap on Back cannot start a workout', async ({ page }) => {
    await button(page, 'Начать').tap()
    await button(page, 'Устал').tap()
    const before = await snapshot(page)
    const box = await button(page, 'Назад').boundingBox()
    if (!box) throw new Error('Missing back button')
    const tap = () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
    await tap()
    await tap()
    // A deliberate tap at the same position must work once the repeat window closes.
    await page.waitForTimeout(400)
    expect(await snapshot(page)).toEqual(before)
    await expect(button(page, 'Готов')).toBeEnabled()
    await button(page, 'Готов').tap()
    await expect(button(page, 'Разминка выполнена')).toBeEnabled()
    const started = await snapshot(page)
    expect(started.checks).toMatchObject([{ readiness: 'ready' }])
    expect(started.workout.map((rows) => rows.length)).toEqual([1, 0, 0, 0, 1])
  })

  test('a second tap on the previous answer cannot report pain', async ({ page }) => {
    await button(page, 'Начать').tap()
    const tired = button(page, 'Устал')
    const box = await tired.boundingBox()
    if (!box) throw new Error('Missing answer')
    const tap = () => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
    await tap()
    await tap()
    await expect(button(page, 'Отдохнуть')).toBeEnabled()
    await button(page, 'Отдохнуть').tap()
    await expect(saved(page)).toBeVisible()
    expect((await snapshot(page)).checks).toMatchObject([{ readiness: 'tired' }])
  })
})

test('a double click on fatigue cannot report pain', async ({ page }) => {
  await button(page, 'Начать').click()
  await button(page, 'Устал').dblclick()
  await button(page, 'Отдохнуть').click()
  await expect(saved(page)).toBeVisible()
  expect((await snapshot(page)).checks).toMatchObject([{ readiness: 'tired' }])
})
