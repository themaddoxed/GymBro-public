import { expect, test, type Locator, type Page } from '@playwright/test'
import type { Calibration, Profile, ReadinessCheck, Session, SetLog, TimerState } from '../src/storage/workoutRepository'
import approvedWarmup from '../fixtures/approved-warmup.json' with { type: 'json' }

const time = Date.UTC(2026, 11, 2, 12)

type StoredWorkoutData = {
  profiles: Profile[]
  calibrations: Calibration[]
  readinessChecks: ReadinessCheck[]
  sessions: Session[]
  setLogs: SetLog[]
  timers: TimerState[]
}

// Every test uses Playwright's fresh, disposable browser context and its own
// IndexedDB. Read the actual committed records independently of the React UI.
async function readDatabase(page: Page): Promise<StoredWorkoutData> {
  return page.evaluate(async () => {
    const request = <T>(operation: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      operation.onsuccess = () => resolve(operation.result)
      operation.onerror = () => reject(operation.error)
    })
    const database = await request(indexedDB.open('gymbro'))
    const names = ['profiles', 'calibrations', 'readinessChecks', 'sessions', 'setLogs', 'timers'] as const
    try {
      const transaction = database.transaction([...names], 'readonly')
      const entries = await Promise.all(names.map(async (name) => [name, await request(transaction.objectStore(name).getAll())]))
      return Object.fromEntries(entries) as StoredWorkoutData
    } finally {
      database.close()
    }
  })
}

async function setupProfile(page: Page) {
  await page.clock.setFixedTime(new Date(time))
  await page.goto('/')
  await page.getByRole('button', { name: 'Настроить профиль' }).click()
  await expect(page.getByText('Текущий максимум: 3. Цель: 10. Оборудование: турник.')).toBeVisible()
  await page.getByRole('button', { name: 'Сохранить профиль' }).click()
}

async function confirmReadiness(page: Page) {
  await page.getByRole('button', { name: 'Начать', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Как вы себя чувствуете?' })).toBeVisible()
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  await page.getByRole('button', { name: 'Готов', exact: true }).click()
  await expect(page.getByRole('heading', { name: approvedWarmup.name, exact: true })).toBeVisible()
}

async function confirmWarmup(page: Page) {
  await page.getByRole('button', { name: 'Разминка выполнена' }).click()
  await expect(page.getByRole('heading', { name: 'Подход 1 из 5' })).toBeVisible()
}

async function clickTwice(button: Locator) {
  await expect(button).toBeEnabled()
  await button.evaluate((element: HTMLButtonElement) => {
    element.click()
    element.click()
  })
}

function resultRows(page: Page) {
  return page.getByRole('list', { name: 'Результаты подходов' }).getByRole('listitem')
}

// Simulate tab visibility. Actions in both tabs use the same real IndexedDB.
async function setVisibility(page: Page, visibility: DocumentVisibilityState) {
  await page.evaluate((value) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value })
    document.dispatchEvent(new Event('visibilitychange'))
  }, visibility)
}

test('opens the catalog, saves five confirmed pull-up sets and reloads the exact direct result', async ({ page, context, baseURL }) => {
  const externalRequests: string[] = []
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === baseURL) return route.fallback()
    externalRequests.push(route.request().url())
    return route.abort()
  })

  await setupProfile(page)
  await expect(page.getByText('5 подходов по 1 повторению')).toBeVisible()
  await expect(page.getByText('Отдых между подходами: 120 секунд')).toBeVisible()
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  const setup = await readDatabase(page)
  expect(setup.profiles).toHaveLength(1)
  expect(setup.profiles[0]).toMatchObject({ initialBaseline: 3, goalReps: 10, equipment: ['pull-up-bar'] })
  expect(setup.calibrations[0]).toMatchObject({ id: setup.profiles[0].currentCalibrationId, maxReps: 3 })
  expect(setup.sessions).toEqual([])

  const tabs = page.getByRole('navigation', { name: 'Основные разделы' })
  await tabs.getByRole('link', { name: 'Упражнения' }).click()
  await expect(page).toHaveURL('/exercises')
  await expect(page.getByRole('heading', { name: 'Упражнения' })).toBeVisible()
  const catalogWarmupTitle = page.locator('summary').and(page.getByText(approvedWarmup.name, { exact: true }))
  await expect(catalogWarmupTitle).toHaveCount(1)
  await catalogWarmupTitle.click()
  const catalogWarmup = page.locator('details').filter({ has: catalogWarmupTitle })
  await expect(catalogWarmup.getByText(approvedWarmup.instructions, { exact: true })).toBeVisible()
  await expect(catalogWarmup.getByRole('link')).toHaveAttribute('href', approvedWarmup.sourceUrl)
  await tabs.getByRole('link', { name: 'Сегодня' }).click()

  await confirmReadiness(page)
  await expect(page.getByText(approvedWarmup.instructions, { exact: true })).toBeVisible()
  await expect(page.getByText('Всего повторений: 0', { exact: true })).toBeVisible()
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  const warmup = await readDatabase(page)
  const [started] = warmup.sessions
  const plan = started.planSnapshot
  expect(started).toMatchObject({ mode: 'standard', phase: 'warmup', currentSetId: plan.sets[0].id })
  expect(warmup.readinessChecks).toMatchObject([{ id: started.readinessCheckId, readiness: 'ready', painExerciseIds: [] }])
  expect(plan).toMatchObject({
    catalogVersion: 'gymbro-warmup-1', algorithmVersion: 'stage-a-1',
    calibration: setup.calibrations[0], mainSets: [1, 1, 1, 1, 1], restSeconds: 120,
  })
  expect(new Set(plan.sets.map(({ id }) => id)).size).toBe(5)
  expect(warmup.setLogs).toEqual([])

  await page.reload()
  await expect(page.getByRole('heading', { name: approvedWarmup.name, exact: true })).toBeVisible()
  await expect(page.getByText(approvedWarmup.instructions, { exact: true })).toBeVisible()
  await confirmWarmup(page)

  for (let ordinal = 1; ordinal <= 5; ordinal++) {
    await expect(page.getByRole('heading', { name: `Подход ${ordinal} из 5` })).toBeVisible()
    const input = page.getByRole('spinbutton', { name: 'Выполнено повторений' })
    const confirm = page.getByRole('button', { name: 'Подтвердить подход' })
    await expect(input).toHaveValue('')
    await expect(confirm).toBeDisabled()
    await input.fill('1')
    if (ordinal === 1) await clickTwice(confirm)
    else await confirm.click()
    if (ordinal < 5) {
      await expect(page.getByText(`Следующий подход: ${ordinal + 1}`, { exact: true })).toBeVisible()
      await expect(page.getByRole('timer')).toHaveText('2:00')
      await page.clock.setFixedTime(new Date(time + ordinal * 120_000))
      await page.getByRole('button', { name: 'Можно начинать', exact: true }).click()
    }
  }

  await expect(page.getByRole('heading', { name: 'Все подходы подтверждены' })).toBeVisible()
  await expect(page.getByText('Итог ещё не сохранён.')).toBeVisible()
  await expect(page.getByRole('timer')).toHaveCount(0)
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  const review = await readDatabase(page)
  expect(review.sessions).toMatchObject([{ id: started.id, status: 'active', phase: 'feedback', currentSetId: null }])
  expect(review.timers).toEqual([])

  await clickTwice(page.getByRole('button', { name: 'Сохранить итог' }))
  const url = `/workouts/${started.id}`
  await expect(page).toHaveURL(url)
  await expect(page.getByRole('heading', { name: 'Тренировка завершена', exact: true })).toBeVisible()
  await expect(page.getByRole('status')).toHaveText('Результат сохранён на этом устройстве.')
  await expect(page.getByText('Подтверждённые подходы: 5 из 5')).toBeVisible()
  await expect(page.getByText('Всего повторений: 5')).toBeVisible()
  await expect(resultRows(page).locator('strong')).toHaveText(['1', '1', '1', '1', '1'])

  const saved = await readDatabase(page)
  expect(saved.sessions).toMatchObject([{
    id: started.id, status: 'completed', phase: 'summary', currentSetId: null,
    endedAt: time + 480_000, revision: review.sessions[0].revision + 1,
  }])
  expect(saved.sessions[0].planSnapshot).toEqual(plan)
  expect(saved.setLogs.map(({ id, actualReps }) => ({ id, actualReps }))).toEqual(
    plan.sets.map(({ id }) => ({ id, actualReps: 1 })),
  )

  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await expect(page.getByRole('heading', { name: 'Подтягивания' })).toBeVisible()
  const directResult = await page.goto(url)
  expect(directResult?.status()).toBe(200)
  await expect(page).toHaveURL(url)
  await expect(page.locator('code')).toHaveText(started.id)
  await expect(page.getByText('Всего повторений: 5')).toBeVisible()

  const reloadedResult = await page.reload()
  expect(reloadedResult?.status()).toBe(200)
  await expect(page).toHaveURL(url)
  await expect(page.getByRole('heading', { name: 'Тренировка завершена', exact: true })).toBeVisible()
  await expect(page.getByRole('status')).toHaveText('Результат сохранён на этом устройстве.')
  await expect(page.locator('code')).toHaveText(started.id)
  await expect(page.getByText('Подтверждённые подходы: 5 из 5')).toBeVisible()
  await expect(page.getByText('Всего повторений: 5')).toBeVisible()
  await expect(resultRows(page).locator('strong')).toHaveText(['1', '1', '1', '1', '1'])
  expect(await readDatabase(page)).toEqual(saved)
  expect(externalRequests).toEqual([])
})

test('keeps a confirmed zero, an absolute rest deadline and its next-set cursor across reloads', async ({ page }) => {
  await setupProfile(page)
  await confirmReadiness(page)
  await confirmWarmup(page)
  await page.getByRole('spinbutton').fill('0')
  await clickTwice(page.getByRole('button', { name: 'Подтвердить подход' }))
  await expect(page.getByRole('timer')).toHaveText('2:00')
  const resting = await readDatabase(page)
  const [session] = resting.sessions
  const [first, second] = session.planSnapshot.sets
  expect(session).toMatchObject({ phase: 'rest', currentSetId: second.id })
  expect(resting.setLogs).toMatchObject([{ id: first.id, actualReps: 0, attempted: true, status: 'done', savedAt: time }])
  expect(resting.timers).toMatchObject([{ sessionId: session.id, restStartedAt: time, restEndsAt: time + 120_000 }])

  await page.clock.setFixedTime(new Date(time + 30_000))
  await page.reload()
  await expect(page.getByText('Следующий подход: 2', { exact: true })).toBeVisible()
  await expect(page.getByRole('timer')).toHaveText('1:30')
  await expect(page.getByRole('button', { name: 'Можно начинать' })).toHaveCount(0)
  expect(await readDatabase(page)).toEqual(resting)

  await page.clock.setFixedTime(new Date(time + 120_000))
  await expect(page.getByRole('button', { name: 'Можно начинать', exact: true })).toBeVisible()
  await page.clock.setFixedTime(new Date(time + 125_000))
  await page.reload()
  await expect(page.getByRole('timer')).toHaveText('0:00')
  await expect(page.getByRole('button', { name: 'Можно начинать', exact: true })).toBeVisible()
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  expect(await readDatabase(page)).toEqual(resting)

  await page.getByRole('button', { name: 'Можно начинать', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Подход 2 из 5' })).toBeVisible()
  await expect(page.getByRole('spinbutton')).toHaveValue('')
  await expect(page.getByRole('button', { name: 'Подтвердить подход' })).toBeDisabled()
  const startedSecond = await readDatabase(page)
  expect(startedSecond.setLogs).toEqual(resting.setLogs)
  expect(startedSecond.sessions[0]).toMatchObject({ phase: 'set', currentSetId: second.id })
  expect(startedSecond.timers).toEqual([])

  await page.getByRole('button', { name: 'Завершить досрочно' }).click()
  await expect(page.getByRole('heading', { name: 'Досрочное завершение' })).toBeVisible()
  await page.getByRole('button', { name: 'Сохранить итог' }).click()
  const url = `/workouts/${session.id}`
  await expect(page).toHaveURL(url)
  await expect(page.getByRole('heading', { name: 'Неполная тренировка' })).toBeVisible()
  await expect(page.getByText('Подтверждённые подходы: 1 из 5')).toBeVisible()
  await expect(page.getByText('Всего повторений: 0')).toBeVisible()
  await expect(resultRows(page).locator('strong')).toHaveText(['0', 'Не выполнен', 'Не выполнен', 'Не выполнен', 'Не выполнен'])
  const saved = await readDatabase(page)
  expect(saved.sessions).toMatchObject([{ id: session.id, status: 'partial', phase: 'summary', currentSetId: null }])
  expect(saved.setLogs).toEqual(resting.setLogs)

  // Save a different result, then reopen the first ID to rule out a latest-result fallback.
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await confirmReadiness(page)
  await confirmWarmup(page)
  await page.getByRole('spinbutton').fill('2')
  await page.getByRole('button', { name: 'Подтвердить подход' }).click()
  await expect(page.getByRole('heading', { name: 'Отдых' })).toBeVisible()
  await page.getByRole('button', { name: 'Завершить досрочно' }).click()
  await page.getByRole('button', { name: 'Сохранить итог' }).click()
  await expect(page.getByRole('status')).toHaveText('Результат сохранён на этом устройстве.')
  await expect(page.getByText('Всего повторений: 2')).toBeVisible()
  expect(page.url()).not.toContain(session.id)

  await page.goto(url)
  await expect(page.getByRole('status')).toHaveText('Результат сохранён на этом устройстве.')
  await expect(page.locator('code')).toHaveText(session.id)
  await expect(page.getByText('Всего повторений: 0')).toBeVisible()
  await expect(resultRows(page).locator('strong').first()).toHaveText('0')
  await page.goto('/workouts/unknown-id')
  await expect(page.getByText('Результат не найден в локальном хранилище.')).toBeVisible()
  await expect(resultRows(page)).toHaveCount(0)
})

test('saves and reopens a partial result when all five sets are confirmed but one target is missed', async ({ page }) => {
  await setupProfile(page)
  await confirmReadiness(page)
  await confirmWarmup(page)
  const { sessions: [session] } = await readDatabase(page)
  const actuals = [0, 1, 1, 1, 1]

  for (const [index, actual] of actuals.entries()) {
    const ordinal = index + 1
    await expect(page.getByRole('heading', { name: `Подход ${ordinal} из 5` })).toBeVisible()
    await page.getByRole('spinbutton').fill(String(actual))
    await page.getByRole('button', { name: 'Подтвердить подход' }).click()
    if (ordinal < actuals.length) {
      await expect(page.getByRole('timer')).toHaveText('2:00')
      await page.clock.setFixedTime(new Date(time + ordinal * 120_000))
      await page.getByRole('button', { name: 'Можно начинать', exact: true }).click()
    }
  }

  await expect(page.getByRole('heading', { name: 'Все подходы подтверждены' })).toBeVisible()
  await page.getByRole('button', { name: 'Сохранить итог' }).click()
  const url = `/workouts/${session.id}`
  const partialHeading = page.getByRole('heading', { name: 'Неполная тренировка', exact: true })
  await expect(page).toHaveURL(url)
  await expect(partialHeading).toBeVisible()
  await expect(page.getByText('Подтверждённые подходы: 5 из 5')).toBeVisible()
  await expect(page.getByText('Всего повторений: 4')).toBeVisible()
  await expect(resultRows(page).locator('strong')).toHaveText(actuals.map(String))

  const saved = await readDatabase(page)
  expect(saved.sessions).toMatchObject([{ id: session.id, status: 'partial', phase: 'summary', currentSetId: null }])
  expect(saved.setLogs).toMatchObject(session.planSnapshot.sets.map(({ id }, index) => ({
    id, actualReps: actuals[index], attempted: true, status: 'done',
  })))

  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await expect(page.getByRole('heading', { name: 'Подтягивания' })).toBeVisible()
  await page.goto(url)
  await expect(partialHeading).toBeVisible()
  await expect(page.locator('code')).toHaveText(session.id)
  await expect(resultRows(page).locator('strong')).toHaveText(actuals.map(String))
})

test('saves and reopens an abandoned result when finishing after warm-up without any confirmed set', async ({ page }) => {
  await setupProfile(page)
  await confirmReadiness(page)
  await confirmWarmup(page)
  const { sessions: [session] } = await readDatabase(page)

  await page.getByRole('button', { name: 'Завершить досрочно' }).click()
  await expect(page.getByRole('heading', { name: 'Досрочное завершение' })).toBeVisible()
  await page.getByRole('button', { name: 'Сохранить итог' }).click()
  const url = `/workouts/${session.id}`
  const abandonedHeading = page.getByRole('heading', { name: 'Тренировка отменена', exact: true })
  const unperformed = Array.from({ length: 5 }, () => 'Не выполнен')
  await expect(page).toHaveURL(url)
  await expect(abandonedHeading).toBeVisible()
  await expect(page.getByText('Подтверждённые подходы: 0 из 5')).toBeVisible()
  await expect(page.getByText('Всего повторений: 0')).toBeVisible()
  await expect(resultRows(page).locator('strong')).toHaveText(unperformed)

  const saved = await readDatabase(page)
  expect(saved.sessions).toMatchObject([{ id: session.id, status: 'abandoned', phase: 'summary', currentSetId: null }])
  expect(saved.setLogs).toEqual([])
  expect(saved.timers).toEqual([])

  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await expect(page.getByRole('heading', { name: 'Подтягивания' })).toBeVisible()
  await page.goto(url)
  await expect(abandonedHeading).toBeVisible()
  await expect(page.locator('code')).toHaveText(session.id)
  await expect(resultRows(page).locator('strong')).toHaveText(unperformed)
})

test('retains the input on a failed set transaction and saves it once on retry', async ({ page }) => {
  await setupProfile(page)
  await confirmReadiness(page)
  await confirmWarmup(page)
  await page.evaluate(() => {
    const add = IDBObjectStore.prototype.add
    IDBObjectStore.prototype.add = function (...args: Parameters<IDBObjectStore['add']>) {
      const request = add.apply(this, args)
      if (this.name === 'setLogs') {
        IDBObjectStore.prototype.add = add
        this.transaction.abort()
      }
      return request
    }
  })

  const input = page.getByRole('spinbutton')
  await input.fill('2')
  await page.getByRole('button', { name: 'Подтвердить подход' }).click()
  await expect(page.getByRole('alert')).toContainText('Не удалось сохранить.')
  await expect(input).toHaveValue('2')
  const failed = await readDatabase(page)
  expect(failed.setLogs).toEqual([])
  expect(failed.timers).toEqual([])
  expect(failed.sessions[0]).toMatchObject({ phase: 'set', currentSetId: failed.sessions[0].planSnapshot.sets[0].id })

  await page.getByRole('button', { name: 'Подтвердить подход' }).click()
  await expect(page.getByRole('timer')).toHaveText('2:00')
  await expect(page.getByRole('alert')).toHaveCount(0)
  const retried = await readDatabase(page)
  expect(retried.setLogs).toMatchObject([{ id: failed.sessions[0].currentSetId, actualReps: 2 }])
  expect(retried.sessions[0].revision).toBe(failed.sessions[0].revision + 1)
})

test('refreshes the saved phase and cursor when returning to a tab with an open session', async ({ page, context }) => {
  await setupProfile(page)
  await confirmReadiness(page)
  await confirmWarmup(page)
  const other = await context.newPage()
  await other.clock.setFixedTime(new Date(time))
  await other.goto('/')
  await expect(other.getByRole('heading', { name: 'Подход 1 из 5' })).toBeVisible()

  const input = page.getByRole('spinbutton')
  await input.fill('2')
  const firstSet = await readDatabase(page)
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible')
  expect(await readDatabase(page)).toEqual(firstSet)
  await expect(input).toHaveValue('2')

  await setVisibility(page, 'hidden')
  await other.getByRole('spinbutton').fill('1')
  await other.getByRole('button', { name: 'Подтвердить подход' }).click()
  await expect(other.getByRole('timer')).toHaveText('2:00')
  const resting = await readDatabase(other)
  await expect(input).toHaveValue('2')
  await setVisibility(page, 'visible')
  await expect(page.getByRole('timer'), 'tab A restores the timer saved by tab B').toHaveText('2:00', { timeout: 3_000 })
  await expect(page.getByText('Следующий подход: 2', { exact: true })).toBeVisible()
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  expect(await readDatabase(page)).toEqual(resting)

  await setVisibility(page, 'hidden')
  await other.getByRole('button', { name: 'Завершить досрочно' }).click()
  await other.getByRole('button', { name: 'Сохранить итог' }).click()
  await expect(other.getByRole('status')).toHaveText('Результат сохранён на этом устройстве.')
  const saved = await readDatabase(other)
  await expect(page.getByRole('heading', { name: 'Отдых' })).toBeVisible()
  await setVisibility(page, 'visible')
  await expect(page, 'tab A opens the result saved by tab B').toHaveURL(other.url(), { timeout: 3_000 })
  await expect(page.getByRole('status')).toHaveText('Результат сохранён на этом устройстве.')
  await expect(page.getByText('Всего повторений: 1', { exact: true })).toBeVisible()
  expect(await readDatabase(page)).toEqual(saved)
})

test('discovers a workout started in another tab while Today was on the start screen', async ({ page, context }) => {
  await setupProfile(page)
  const start = page.getByRole('button', { name: 'Начать', exact: true })
  await expect(start).toBeVisible()
  expect((await readDatabase(page)).sessions).toEqual([])
  await setVisibility(page, 'hidden')

  const other = await context.newPage()
  await other.clock.setFixedTime(new Date(time))
  await other.goto('/')
  await confirmReadiness(other)
  await confirmWarmup(other)
  await other.getByRole('spinbutton').fill('1')
  await other.getByRole('button', { name: 'Подтвердить подход' }).click()
  await expect(other.getByRole('timer')).toHaveText('2:00')
  const resting = await readDatabase(other)
  expect(resting.sessions).toHaveLength(1)
  expect(resting.setLogs).toHaveLength(1)
  expect(resting.timers).toHaveLength(1)

  await expect(start).toBeVisible()
  await page.clock.setFixedTime(new Date(time + 30_000))
  await setVisibility(page, 'visible')
  await expect(page.getByRole('timer'), 'tab A discovers the workout started in tab B').toHaveText('1:30', { timeout: 3_000 })
  await expect(page.getByText('Следующий подход: 2', { exact: true })).toBeVisible()
  await expect(page.getByText('Всего повторений: 1', { exact: true })).toBeVisible()
  await expect(start).toHaveCount(0)
  expect(await readDatabase(page)).toEqual(resting)
})

test('discovers the first profile and its open workout after returning to an unconfigured Today', async ({ page, context }) => {
  await page.clock.setFixedTime(new Date(time))
  await page.goto('/')
  const setup = page.getByRole('button', { name: 'Настроить профиль', exact: true })
  await expect(setup).toBeVisible()
  const empty = await readDatabase(page)
  expect(empty.profiles).toEqual([])
  expect(empty.sessions).toEqual([])
  await setVisibility(page, 'hidden')

  const other = await context.newPage()
  await setupProfile(other)
  await confirmReadiness(other)
  await confirmWarmup(other)
  await other.getByRole('spinbutton').fill('1')
  await other.getByRole('button', { name: 'Подтвердить подход' }).click()
  await expect(other.getByRole('timer')).toHaveText('2:00')
  const resting = await readDatabase(other)
  expect(resting.profiles).toHaveLength(1)
  expect(resting.setLogs).toHaveLength(1)

  await expect(setup).toBeVisible()
  await page.clock.setFixedTime(new Date(time + 30_000))
  await setVisibility(page, 'visible')
  await expect(page.getByRole('timer'), 'tab A discovers the profile and workout created by tab B').toHaveText('1:30', { timeout: 3_000 })
  await expect(page.getByText('Следующий подход: 2', { exact: true })).toBeVisible()
  await expect(page.getByText('Всего повторений: 1', { exact: true })).toBeVisible()
  await expect(setup).toHaveCount(0)
  expect(await readDatabase(page)).toEqual(resting)
})

test('keeps unsaved setup open until a profile is saved in another tab', async ({ page, context }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Настроить профиль', exact: true }).click()
  const setup = page.getByRole('heading', { name: 'Настройка тренировки' })
  await expect(setup).toBeVisible()
  const empty = await readDatabase(page)
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible')
  expect(await readDatabase(page)).toEqual(empty)
  await expect(setup).toBeVisible()

  await setVisibility(page, 'hidden')
  const other = await context.newPage()
  await setupProfile(other)
  const start = other.getByRole('button', { name: 'Начать', exact: true })
  await expect(start).toBeVisible()
  const saved = await readDatabase(other)
  expect(saved.profiles).toHaveLength(1)
  expect(saved.sessions).toEqual([])

  await expect(setup).toBeVisible()
  await setVisibility(page, 'visible')
  await expect(page.getByRole('button', { name: 'Начать', exact: true }), 'tab A shows the plan saved by tab B').toBeVisible({ timeout: 3_000 })
  await expect(setup).toHaveCount(0)
  expect(await readDatabase(page)).toEqual(saved)
})
