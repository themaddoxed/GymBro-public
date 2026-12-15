import { expect, test, type Page } from '@playwright/test'
import type { Calibration, Profile, Session, SetLog } from '../src/storage/workoutRepository'

const start = Date.parse('2026-12-01T10:00Z')
const day = 86_400_000
const period = 14 * day
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const offer = (page: Page) => button(page, 'Пройти контрольный тест')

async function setup(page: Page, maximum = 9, goal = 10) {
  await page.clock.setFixedTime(start)
  await page.goto('/')
  await button(page, 'Настроить профиль').click()
  await page.getByLabel(/Текущий максимум/).fill(String(maximum))
  await page.getByLabel('Цель по подтягиваниям').fill(String(goal))
  await button(page, 'Сохранить профиль').click()
  await expect(page.getByText(/Источник результата/)).toBeVisible()
}

async function visit(page: Page, at: number) {
  await page.clock.setFixedTime(at)
  await page.reload()
  await expect(button(page, 'Есть боль')).toBeVisible()
}

async function read(page: Page) {
  return page.evaluate(async () => {
    const get = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await get(indexedDB.open('gymbro'))
    try {
      const tx = db.transaction(['profiles', 'calibrations', 'sessions', 'setLogs', 'readinessChecks'])
      const [[profile], calibrations, sessions, sets, checks] = await Promise.all([
        get<Profile[]>(tx.objectStore('profiles').getAll()), get<Calibration[]>(tx.objectStore('calibrations').getAll()),
        get<Session[]>(tx.objectStore('sessions').getAll()), get<SetLog[]>(tx.objectStore('setLogs').getAll()),
        get<{ id: string; readiness: string }[]>(tx.objectStore('readinessChecks').getAll()),
      ])
      return { profile, checks, calibrations, sessions, sets, current: calibrations.find(c => c.id === profile.currentCalibrationId) }
    } finally { db.close() }
  })
}

async function attempt(page: Page, reps: number) {
  await offer(page).click()
  await button(page, 'Готов').click()
  await button(page, 'Разминка выполнена').click()
  await expect(page.getByRole('heading', { name: 'Подход 1 из 1' })).toBeVisible()
  await page.getByRole('spinbutton').fill(String(reps))
  if (reps) {
    await expect(button(page, 'Подтвердить подход')).toBeDisabled()
    await page.getByLabel('Подтверждаю технику подтягиваний').check()
  }
  await button(page, 'Подтвердить подход').click()
  await expect(button(page, 'Сохранить итог')).toBeDisabled()
  await expect(page.getByRole('timer')).toHaveCount(0)
}

async function save(page: Page) {
  await page.getByLabel(/Как дались подтягивания/).selectOption('hard')
  await button(page, 'Сохранить итог').click()
  await expect(page.getByText(/· Контрольный тест/)).toBeVisible()
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
}

test('a single warm-up test updates the baseline only at save and preserves prior records and snapshots', async ({ page }) => {
  await setup(page)
  await visit(page, start + period - 1)
  await expect(button(page, 'Начать')).toBeVisible()
  await expect(offer(page)).toHaveCount(0)
  await visit(page, start + period)
  await attempt(page, 8)
  const pending = await read(page)
  expect(pending.calibrations).toHaveLength(1)
  expect(pending.current?.source).toBe('initial')
  await page.reload()
  await expect(button(page, 'Сохранить итог')).toBeDisabled()
  await page.clock.setFixedTime(start + period + day)
  await save(page)
  await expect(page.getByText('Время для восстановления')).toBeVisible()
  await expect(page.getByText(/8 из 10.*контрольный тест/)).toBeVisible()
  const first = await read(page)
  expect(first.profile.initialBaseline).toBe(9)
  expect(first.current).toMatchObject({ maxReps: 8, recordedAt: start + period, startingSets: [4, 4, 4, 4, 4] })
  expect(first.sessions).toMatchObject([{ mode: 'test', status: 'completed', planSnapshot: {
    mainSets: [], sets: [{ targetReps: null }], calibration: pending.current,
  } }])
  expect(first.sessions[0].planSnapshot.sets).toHaveLength(1)
  await visit(page, start + period + 2 * day)
  await expect(page.getByText('5 подходов по 4 повторения')).toBeVisible()
  await visit(page, start + 2 * period - 1)
  await expect(button(page, 'Начать')).toBeVisible()
  await expect(offer(page)).toHaveCount(0)
  await visit(page, start + 2 * period)
  await attempt(page, 3)
  await save(page)
  await page.reload()
  await expect(page.getByText(/3 из 10.*контрольный тест/)).toBeVisible()
  await expect(page.getByText(/Рекорд в подтягиваниях за один подход — 8/)).toBeVisible()
  const second = await read(page)
  expect(second.calibrations).toHaveLength(3)
  expect(second.sessions).toContainEqual(first.sessions[0])
  expect(second.sets).toContainEqual(first.sets[0])
  expect(second.current).toMatchObject({ maxReps: 3, startingSets: [2, 2, 2, 2, 2] })
  await visit(page, start + 2 * period + 2 * day)
  await expect(page.getByText('5 подходов по 2 повторения')).toBeVisible()
})

test('zero is a completed attempt and resets the test period even without a positive rep', async ({ page }) => {
  await setup(page)
  await visit(page, start + period)
  await attempt(page, 0)
  await save(page)
  await expect(page.getByText(/0 из 10.*контрольный тест/)).toBeVisible()
  const zero = await read(page)
  expect(zero.sessions).toMatchObject([{ status: 'completed' }])
  expect(zero.sets).toMatchObject([{ attempted: true, actualReps: 0 }])
  expect(zero.current).toMatchObject({ maxReps: 0, sourceSessionId: zero.sessions[0].id })
  await visit(page, start + 2 * period - 1)
  await expect(offer(page)).toHaveCount(0)
  await visit(page, start + 2 * period)
  await attempt(page, 0)
  await save(page)
  expect((await read(page)).current?.id).not.toBe(zero.current?.id)
})

for (const goal of [10, 20]) {
  test('ten reps ends automatic prescriptions for goal ' + goal, async ({ page }) => {
    await setup(page, 9, goal)
    await visit(page, start + period)
    await attempt(page, 10)
    await save(page)
    await visit(page, start + period + 2 * day)
    await expect(page.getByText('10 из ' + goal, { exact: false })).toBeVisible()
    await expect(page.getByRole('heading', { name: goal === 10 ? 'Цель достигнута' : 'Журнал тренировок' })).toBeVisible()
    await expect(button(page, 'Начать')).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Открыть журнал' })).toBeVisible()
  })
}

test('recent zero pull and unrelated pain gate the offer, cancelling before the attempt leaves no calibration', async ({ page }) => {
  await setup(page)
  await visit(page, start + period - day)
  await button(page, 'Начать').click()
  await button(page, 'Готов').click()
  await button(page, 'Разминка выполнена').click()
  await page.getByRole('spinbutton').fill('0')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toBeVisible()
  await button(page, 'Завершить досрочно').click()
  await button(page, 'Сохранить итог').click()
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await visit(page, start + period + day - 1)
  await expect(page.getByText('Время для восстановления')).toBeVisible()
  await expect(offer(page)).toHaveCount(0)
  await visit(page, start + period + day)
  await expect(offer(page)).toBeVisible()
  await button(page, 'Есть боль').click()
  const exercise = page.getByRole('checkbox', { name: /Приседания/ }).first()
  await exercise.click()
  await expect(exercise).toBeChecked()
  await button(page, 'Подтвердить упражнения').click()
  await expect(button(page, 'Начать')).toBeVisible()
  await expect(offer(page)).toHaveCount(0)
  await button(page, 'Снять отметку').click()
  await button(page, 'Подтвердить отсутствие боли').click()
  await offer(page).click()
  await button(page, 'Готов').click()
  await button(page, 'Завершить досрочно').click()
  await button(page, 'Сохранить итог').click()
  await expect(page.getByRole('heading', { name: 'Тренировка отменена' })).toBeVisible()
  expect((await read(page)).calibrations).toHaveLength(1)
})

test('fatigue switches the voluntary test to a short session without recalibrating', async ({ page }) => {
  await setup(page)
  await visit(page, start + period)
  await offer(page).click()
  await button(page, 'Устал').click()
  await expect(button(page, 'Готов')).toHaveCount(0)
  await button(page, 'Начать короткую').click()
  await button(page, 'Разминка выполнена').click()
  await expect(page.getByRole('heading', { name: 'Подход 1 из 2' })).toBeVisible()
  expect((await read(page)).sessions).toMatchObject([{ mode: 'quick' }])
})

for (const [action, sets] of [
  ['Принять предложенный план', [4, 3]],
  ['Оставить прежний план', [4, 4]],
] as const) {
  test(`fatigue after a break preserves readiness through plan choice: ${action}`, async ({ page }) => {
    await setup(page)
    await visit(page, start + period)
    await attempt(page, 8)
    await save(page)
    const previous = await read(page)
    await visit(page, start + 2 * period)
    await offer(page).click()
    await button(page, 'Устал').click()
    await expect(button(page, 'Отдохнуть')).toBeVisible()
    await expect(page.getByText('Предлагаем — 4 · 3 · 3 · 3 · 3')).toBeVisible()
    await expect(button(page, 'Начать короткую')).toHaveCount(0)
    await button(page, action).click()
    await button(page, 'Начать короткую').click()
    await button(page, 'Разминка выполнена').click()
    await expect(page.getByRole('heading', { name: 'Подход 1 из 2' })).toBeVisible()
    const result = await read(page)
    expect(result.calibrations).toEqual(previous.calibrations)
    expect(result.current).toEqual(previous.current)
    expect(result.sessions).toHaveLength(2)
    const quick = result.sessions.find(session => session.mode === 'quick')
    expect(quick?.planSnapshot.mainSets).toEqual(sets)
    expect(result.checks.find(check => check.id === quick?.readinessCheckId)?.readiness).toBe('tired')
  })
}

test('interrupted final save is atomic and retry creates only one new calibration', async ({ page }) => {
  await setup(page)
  await visit(page, start + period)
  await attempt(page, 5)
  await page.getByLabel(/Как дались подтягивания/).selectOption('normal')
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      const result = original.apply(this, args)
      if (this.name === 'profiles') {
        IDBObjectStore.prototype.put = original
        this.transaction.abort()
      }
      return result
    }
  })
  await button(page, 'Сохранить итог').click()
  await expect(page.getByRole('alert')).toBeVisible()
  const pending = await read(page)
  expect(pending.calibrations).toHaveLength(1)
  expect(pending.sessions).toMatchObject([{ status: 'active', phase: 'feedback' }])
  expect(pending.sets).toMatchObject([{ attempted: true, actualReps: 5 }])
  await button(page, 'Сохранить итог').click()
  await expect(page.getByRole('heading', { name: 'Тренировка завершена' })).toBeVisible()
  const saved = await read(page)
  expect(saved.calibrations).toHaveLength(2)
  expect(saved.current?.maxReps).toBe(5)
  expect(saved.sets).toEqual(pending.sets)
})

test('the accepted plan supplies the volume, but no previous signal can raise the new baseline', async ({ page }) => {
  await setup(page, 4)
  for (const offset of [0, 3 * day]) {
    await visit(page, start + offset)
    await button(page, 'Начать').click()
    await button(page, 'Готов').click()
    await button(page, 'Разминка выполнена').click()
    for (let i = 0; i < 5; i++) {
      if (i) {
        await expect(page.getByRole('timer')).toBeVisible()
        await page.clock.setFixedTime(start + offset + i * 120_000)
        await button(page, 'Можно начинать').click()
      }
      await page.getByRole('spinbutton').fill('2')
      await page.getByLabel('Подтверждаю технику подтягиваний').check()
      await button(page, 'Подтвердить подход').click()
    }
    await page.getByLabel(/Как дались подтягивания/).selectOption('easy')
    await button(page, 'Сохранить итог').click()
    await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  }
  await visit(page, start + 6 * day)
  await button(page, 'Принять и начать').click()
  await button(page, 'Назад').click()
  await visit(page, start + period)
  await attempt(page, 6)
  await save(page)
  expect((await read(page)).current?.startingSets).toEqual([3, 2, 2, 2, 2])
  await visit(page, start + period + 2 * day)
  await expect(page.getByText('Повторения по подходам — 3 · 2 · 2 · 2 · 2')).toBeVisible()
  await expect(button(page, 'Принять и начать')).toHaveCount(0)
})
