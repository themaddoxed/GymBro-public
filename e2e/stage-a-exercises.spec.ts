import { expect, test, type Locator, type Page } from '@playwright/test'
import type { Calibration, Profile, ReadinessCheck, Session, SetLog, TimerState } from '../src/storage/workoutRepository'
import { exercises } from '../src/catalog'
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

async function openProfileSetup(page: Page, now = time) {
  await page.clock.setFixedTime(new Date(now))
  await page.goto('/')
  await page.getByRole('button', { name: 'Настроить профиль' }).click()
}

async function setupProfile(page: Page) {
  await openProfileSetup(page)
  await expect(page.getByLabel('Текущий максимум, со слов пользователя')).toHaveValue('3')
  await expect(page.getByLabel('Цель по подтягиваниям')).toHaveValue('10')
  await expect(page.getByRole('checkbox', { name: 'Турник', exact: true })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'Турник рассчитан на нагрузку в висе' })).toBeChecked()
  await page.getByRole('button', { name: 'Сохранить профиль' }).click()
}

async function confirmReadiness(page: Page, start = 'Начать') {
  const startButton = page.getByRole('button', { name: start, exact: true })
  await expect(startButton).toBeVisible()
  const before = await readDatabase(page)
  await startButton.click()
  await expect(page.getByRole('heading', { name: 'Как вы себя чувствуете?' })).toBeVisible()
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  expect(await readDatabase(page)).toEqual(before)
  await page.getByRole('button', { name: 'Готов', exact: true }).click()
  await expect(page.getByRole('heading', { name: approvedWarmup.name, exact: true })).toBeVisible()
}

async function confirmWarmup(page: Page) {
  await page.getByRole('button', { name: 'Разминка выполнена' }).click()
  await expect(page.getByRole('heading', { name: 'Подход 1 из 5' })).toBeVisible()
}

async function finishRest(page: Page, ordinal: number) {
  await expect(page.getByRole('timer')).toHaveText('2:00')
  await page.clock.setFixedTime(new Date(time + ordinal * 120_000))
  // Fixed Date keeps exact stored timestamps. Advance the running interval as well.
  await page.clock.fastForward(120_000)
  await page.getByRole('button', { name: 'Можно начинать', exact: true }).click()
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
  expect(setup.profiles[0]).toMatchObject({
    initialBaseline: 3, goalReps: 10, equipment: ['pull-up-bar', 'separate-parallel-bars'],
    capabilities: ['Перекладина допускает вертикальную нагрузку в висе'],
  })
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
  expect(plan.sets.map(({ targetReps }) => targetReps)).toEqual([1, 1, 1, 1, 1])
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
      await finishRest(page, ordinal)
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

test('switches back to the main plan before starting and saves no optional exercises', async ({ page }) => {
  await setupProfile(page)
  await page.getByRole('button', { name: 'Начать с дополнениями' }).click()
  await expect(page.getByText('Отжимания от пола 2×6', { exact: true })).toBeVisible()
  await expect(page.getByText('Приседания с собственным весом 2×8', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Назад' }).click()
  await expect(page.getByText('Без дополнительных упражнений', { exact: true })).toBeVisible()
  await confirmReadiness(page)
  await page.reload()
  await expect(page.getByRole('heading', { name: approvedWarmup.name })).toBeVisible()
  const { sessions: [session] } = await readDatabase(page)
  expect(session.planSnapshot.sets.map(set => set.exerciseId)).toEqual(Array(5).fill('pull-up'))
  await confirmWarmup(page)
})

test('includes only confirmed extras and keeps pull-up targets, key and volume separate', async ({ page }) => {
  await setupProfile(page)
  await confirmReadiness(page, 'Начать с дополнениями')
  const { sessions: [session], calibrations: [calibration] } = await readDatabase(page)
  const { planSnapshot: plan } = session
  const mainSets = [1, 1, 1, 1, 1]
  expect(plan.mainSets).toEqual(mainSets)
  expect(plan.prescriptionKey).toBe(JSON.stringify(['pull-up', 'stage-a-1', calibration.id, mainSets, 120]))
  expect(plan.sets.slice(5).map(set => [set.exerciseId, set.targetReps])).toEqual([
    ['pushup_floor', 6], ['pushup_floor', 6], ['squat_bodyweight', 8], ['squat_bodyweight', 8],
  ])
  await page.getByRole('button', { name: 'Разминка выполнена' }).click()
  const targets = [...mainSets, 6, 6, 8, 8]
  for (const [index, target] of targets.entries()) {
    const ordinal = index + 1
    await expect(page.getByRole('heading', { name: `Подход ${ordinal} из 9` })).toBeVisible()
    const name = ordinal <= 5 ? 'Подтягивания' : ordinal <= 7 ? 'Отжимания от пола' : 'Приседания с собственным весом'
    await expect(page.getByText(name, { exact: true })).toBeVisible()
    await expect(page.getByText(`Повторений по плану: ${target}`)).toBeVisible()
    await page.getByRole('spinbutton').fill(String(target))
    await page.getByRole('button', { name: 'Подтвердить подход' }).click()
    if (ordinal < 5) await finishRest(page, ordinal)
  }
  await page.getByRole('button', { name: 'Сохранить итог' }).click()
  await expect(page.getByRole('heading', { name: 'Тренировка завершена' })).toBeVisible()
  await expect(page.getByText('Всего подтягиваний: 5', { exact: true })).toBeVisible()
  await expect(resultRows(page).locator('strong')).toHaveText(targets.map(String))
  expect((await readDatabase(page)).sessions[0].planSnapshot).toEqual(plan)
})

async function checkExerciseText(text: Locator) {
  await expect(text).toBeVisible()
  const bounds = await text.evaluate(element => {
    const { top, bottom, left, right } = element.getBoundingClientRect()
    const covered = Array.from(document.querySelectorAll('body *')).some(other => {
      if (!['sticky', 'fixed'].includes(getComputedStyle(other).position) || other.contains(element)) return false
      const box = other.getBoundingClientRect()
      return box.left < right && box.right > left && box.top < bottom && box.bottom > top
    })
    return { top, bottom, left, right, covered, fullyInside: top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth }
  })
  expect.soft(bounds, `${await text.innerText()} ${JSON.stringify(bounds)}`).toMatchObject({ fullyInside: true, covered: false })
}

test.describe('exercise changes at 360×800', () => {
  test.use({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' })

  const extrasStep = (page: Page, ordinal: number) => page.getByRole('heading', { name: `Подход ${ordinal} из 9` })

  async function completePullUpsWithExtras(page: Page) {
    await setupProfile(page)
    await confirmReadiness(page, 'Начать с дополнениями')
    await page.getByRole('button', { name: 'Разминка выполнена' }).tap()
    for (let ordinal = 1; ordinal <= 5; ordinal += 1) {
      await expect(extrasStep(page, ordinal)).toBeVisible()
      await page.getByRole('spinbutton').fill('1')
      await page.getByRole('button', { name: 'Подтвердить подход' }).tap()
      if (ordinal < 5) await finishRest(page, ordinal)
    }
  }

  test('keeps one skip when a second touch lands on the next set after commit', ({ page }) =>
    checkDoubleTouchSkip(page))

  test('keeps one skip when the next exercise label wraps', async ({ page }) => {
    await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style')
      style.textContent = '#current-exercise { max-inline-size: 12rem }'
      document.head.append(style)
    }))
    await checkDoubleTouchSkip(page, true)
  })

  async function checkDoubleTouchSkip(page: Page, wrappedTitle = false) {
    const skip = page.getByRole('button', { name: 'Пропустить подход', exact: true })
    const input = page.getByRole('spinbutton')
    const exerciseLabel = page.locator('#current-exercise')
    const hitArea = (point: { x: number; y: number }) => skip.evaluate((button, { x, y }) => {
      const { left, top, right, bottom } = button.getBoundingClientRect()
      return { left, top, right, bottom, hit: button.contains(document.elementFromPoint(x, y)) }
    }, point)
    await completePullUpsWithExtras(page)
    expect(await page.evaluate(() => [innerWidth, innerHeight, navigator.maxTouchPoints]))
      .toEqual([360, 800, 1])

    // Observe the trusted click on window even when the guard stops propagation.
    async function tapSkip(point: { x: number; y: number }) {
      const click = await skip.evaluateHandle(button => {
        const observed = { at: 0, hit: false }
        window.addEventListener('click', event => {
          observed.at = performance.now()
          observed.hit = event.isTrusted && event.composedPath().includes(button)
        }, { capture: true, once: true })
        return observed
      })
      await page.touchscreen.tap(point.x, point.y)
      const { at, hit } = await click.jsonValue()
      await click.dispose()
      expect(hit).toBe(true)
      return at
    }

    // Keep database and rendering latency outside the 300 ms repeat window.
    await expect(extrasStep(page, 6)).toBeVisible()
    await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 350)
    let previousRepeat = 0
    for (const ordinal of [6, 7, 8]) {
      await expect(extrasStep(page, ordinal)).toBeVisible()
      await skip.scrollIntoViewIfNeeded()
      const box = (await skip.boundingBox())!
      // On 7→8 the longer label can move the next button down one line.
      // Choose the midpoint of the portion of the button common to both layouts.
      const shift = ordinal === 7
        ? await exerciseLabel.evaluate(label => parseFloat(getComputedStyle(label).lineHeight))
        : 0
      const point = { x: box.x + box.width / 2, y: box.y + (box.height + shift) / 2 }
      expect(await hitArea(point), `Set ${ordinal} at ${JSON.stringify(point)}`).toMatchObject({ hit: true })
      const touchAt = await tapSkip(point)
      if (ordinal === 8) expect(touchAt - previousRepeat).toBe(350)
      await expect(extrasStep(page, ordinal + 1)).toBeVisible()
      const committed = await readDatabase(page)
      const { sessions: [session], setLogs } = committed
      expect(session.currentSetId).toBe(session.planSnapshot.sets[ordinal].id)
      expect(setLogs).toHaveLength(ordinal)
      expect(setLogs.filter(log => log.ordinal === ordinal)).toMatchObject([{
        id: session.planSnapshot.sets[ordinal - 1].id, exerciseId: session.planSnapshot.sets[ordinal - 1].exerciseId,
        status: 'skipped', attempted: false, actualReps: null,
      }])
      const nextHitArea = await hitArea(point)
      if (wrappedTitle && ordinal === 7) {
        expect(await exerciseLabel.evaluate(label => label.getBoundingClientRect().height)).toBe(2 * shift)
        expect(nextHitArea.top - box.y).toBe(shift)
      }
      expect(nextHitArea, `Set ${ordinal + 1} at ${JSON.stringify(point)}`).toMatchObject({ hit: true })

      // Repeat the actual touch point after IndexedDB and the UI have both advanced.
      await page.clock.fastForward(105)
      previousRepeat = await tapSkip(point)
      expect(previousRepeat - touchAt).toBe(105)
      expect(await readDatabase(page)).toEqual(committed)
      await expect(extrasStep(page, ordinal + 1)).toBeVisible()

      if (ordinal === 6) {
        // A small offset still hits the next skip button, outside the same-point guard.
        const shiftedPoint = { x: point.x + 16, y: point.y }
        expect(await hitArea(shiftedPoint)).toMatchObject({ hit: true })
        await page.clock.fastForward(105)
        expect(await tapSkip(shiftedPoint) - touchAt).toBe(210)
        expect(await readDatabase(page)).toEqual(committed)
      }

      if (ordinal === 6 || ordinal === 8) {
        await page.reload()
        await expect(extrasStep(page, ordinal + 1)).toBeVisible()
        expect(await readDatabase(page)).toEqual(committed)
      } else {
        // The next loop deliberately skips set 8 on the same page after the guard expires.
        await page.clock.fastForward(350)
      }
    }

    await input.fill('8')
    await input.press('Enter')
    await expect(page.getByRole('heading', { name: 'Подходы завершены' })).toBeVisible()
    const { sessions: [session], setLogs } = await readDatabase(page)
    expect(setLogs).toHaveLength(9)
    expect(setLogs.filter(log => log.ordinal === 9)).toMatchObject([{
      id: session.planSnapshot.sets[8].id, exerciseId: 'squat_bodyweight', actualReps: 8, status: 'done',
    }])
  }

  // Only the default layout shares this prefix. Wrapped and zoomed pages
  // still run the full sequence with their own initialization scripts.
  async function prepareExtras(page: Page) {
    const seed = await page.context().browser()!.newPage()
    try {
      await completePullUpsWithExtras(seed)
      await expect(extrasStep(seed, 6)).toBeVisible()
      return {
        records: await readDatabase(seed),
        state: await seed.context().storageState({ indexedDB: true }),
      }
    } finally {
      await seed.close()
    }
  }

  let extras: Awaited<ReturnType<typeof prepareExtras>> | undefined
  async function openExtras(page: Page) {
    extras ??= await test.step('Prepare five pull-ups and snapshot', () => prepareExtras(page))
    const { state, records } = extras
    await test.step('Restore extras in a fresh context', async () => {
      await page.context().setStorageState(state)
      await page.clock.setFixedTime(new Date(time + 4 * 120_000))
      await page.goto('/')
      await page.getByRole('button', { name: 'Продолжить здесь', exact: true }).click()
      await expect(page.getByRole('spinbutton')).toBeEnabled()
      expect(await readDatabase(page)).toEqual(records)
    })
  }

  const earlyFinishTouchCases = [
    ...[false, true].flatMap(alternateMetrics =>
      [0, 13, 16].map(offset => ({ alternateMetrics, offset, nearEdge: false }))),
    { alternateMetrics: false, offset: 0, nearEdge: true },
  ]
  for (const { alternateMetrics, offset, nearEdge } of earlyFinishTouchCases) {
    const metrics = alternateMetrics ? 'different font metrics' : 'default font metrics'
    const position = nearEdge ? 'near the original button edge' : `with ${metrics} and offset ${offset}`
    test(`keeps the next set when a second touch hits early finish ${position}`, async ({ page }, testInfo) => {
      const technique = page.getByText('Техника выполнения', { exact: true })
      const skip = page.getByRole('button', { name: 'Пропустить подход', exact: true })
      const finish = page.getByRole('button', { name: 'Завершить досрочно', exact: true })
      await openExtras(page)
      await expect(extrasStep(page, 6)).toBeVisible()
      if (alternateMetrics) {
        await page.addStyleTag({ content: '.workout-card details p { font: 17px/1.5 Arial, sans-serif; max-inline-size: 16rem }' })
      }
      if (nearEdge) {
        await page.addStyleTag({ content: '.workout-card details p { block-size: 96px; overflow: auto }' })
      }

      // Set 7 has the same exercise and starts with its instructions closed.
      const closedFinish = (await finish.boundingBox())!
      await technique.tap()
      await expect(page.locator('details')).toHaveAttribute('open', '')
      const openSkip = (await skip.boundingBox())!
      const top = Math.max(openSkip.y, closedFinish.y)
      const bottom = Math.min(openSkip.y + openSkip.height, closedFinish.y + closedFinish.height)
      expect(bottom - top, JSON.stringify({ openSkip, closedFinish })).toBeGreaterThan(4)
      const y = nearEdge ? Math.ceil(openSkip.y) + 1 : (top + bottom) / 2
      const point = { x: openSkip.x + openSkip.width / 2, y }
      const repeatPoint = { x: point.x + offset, y: nearEdge ? y - 4 : y }
      const hits = (control: Locator, touchPoint: typeof point) => control.evaluate((element, { x, y }) =>
        element.contains(document.elementFromPoint(x, y)), touchPoint)
      expect(await hits(skip, point)).toBe(true)
      expect(await hits(skip, repeatPoint)).toBe(!nearEdge)

      type Touch = { x: number; y: number; time: number; target: string }
      await page.evaluate(() => {
        const touches: Touch[] = []
        document.addEventListener('pointerdown', event => {
          const target = (event.target as Element).closest('button, summary')
          touches.push({
            x: event.clientX, y: event.clientY, time: event.timeStamp, target: target?.textContent?.trim() ?? '',
          })
          document.documentElement.dataset.earlyFinishTouches = JSON.stringify(touches)
        }, true)
      })
      const readTouches = async (): Promise<Touch[]> =>
        JSON.parse((await page.locator('html').getAttribute('data-early-finish-touches'))!)

      const touchAt = performance.now()
      await page.touchscreen.tap(point.x, point.y)
      await expect(extrasStep(page, 7)).toBeVisible()
      await expect(page.locator('details')).not.toHaveAttribute('open')
      const committed = await readDatabase(page)
      expect(committed.setLogs).toHaveLength(6)
      const { sessions: [session] } = committed
      expect(session.currentSetId).toBe(session.planSnapshot.sets[6].id)
      expect(committed.setLogs.filter(log => log.ordinal === 6)).toMatchObject([{
        id: session.planSnapshot.sets[5].id, status: 'skipped', attempted: false,
      }])
      expect(await hits(finish, repeatPoint)).toBe(true)

      const remaining = 105 - (performance.now() - touchAt)
      if (remaining > 0) await page.waitForTimeout(remaining)
      await page.touchscreen.tap(repeatPoint.x, repeatPoint.y)
      const touches = await readTouches()
      expect(touches.map(touch => touch.target)).toEqual(['Пропустить подход', 'Завершить досрочно'])
      expect(touches[1].x - touches[0].x).toBe(offset)
      expect(touches[1].y - touches[0].y).toBe(nearEdge ? -4 : 0)
      expect(touches[1].time - touches[0].time).toBeLessThan(300)
      await testInfo.attach('touch-geometry', {
        body: JSON.stringify({ openSkip, closedFinish, point, repeatPoint, touches }),
        contentType: 'application/json',
      })
      expect(await readDatabase(page)).toEqual(committed)
      await expect(extrasStep(page, 7)).toBeVisible()
      await expect(page.getByRole('heading', { name: 'Досрочное завершение' })).toHaveCount(0)

      await technique.tap()
      const otherTouch = (await readTouches())[2]
      expect(otherTouch.target).toBe('Техника выполнения')
      expect(otherTouch.y).toBeLessThan(openSkip.y)
      await expect(page.locator('details')).toHaveAttribute('open', '')
      await technique.press('Tab')
      await expect(page.getByRole('spinbutton')).toBeFocused()

      if (offset === 16) {
        await technique.press('Enter')
        await expect(page.locator('details')).not.toHaveAttribute('open')
        const untilLateTouch = 500 - (performance.now() - touchAt)
        if (untilLateTouch > 0) await page.waitForTimeout(untilLateTouch)
        expect(await hits(finish, repeatPoint)).toBe(true)
        await page.touchscreen.tap(repeatPoint.x, repeatPoint.y)
        const lateTouch = (await readTouches())[3]
        expect(lateTouch.target).toBe('Завершить досрочно')
        expect(lateTouch.time - touches[0].time).toBeGreaterThan(300)
        await expect(page.getByRole('heading', { name: 'Досрочное завершение' })).toBeVisible()
        expect(await readDatabase(page)).toEqual(committed)
        await page.getByRole('button', { name: 'Продолжить тренировку' }).press('Enter')
        await expect(extrasStep(page, 7)).toBeVisible()
      }
      await testInfo.attach('deliberate-touches', {
        body: JSON.stringify((await readTouches()).slice(2)),
        contentType: 'application/json',
      })
      await page.reload()
      await expect(extrasStep(page, 7)).toBeVisible()
      expect(await readDatabase(page)).toEqual(committed)
    })
  }

  test('accepts a deliberate keyboard skip after a touch skip', async ({ page }) => {
    const skip = page.getByRole('button', { name: 'Пропустить подход', exact: true })
    await openExtras(page)

    await expect(extrasStep(page, 6)).toBeVisible()
    await skip.tap()
    await expect(extrasStep(page, 7)).toBeVisible()
    await skip.press('Enter')
    await expect(extrasStep(page, 8)).toBeVisible()
    const { sessions: [session], setLogs } = await readDatabase(page)
    expect(setLogs).toHaveLength(7)
    expect(setLogs.filter(log => log.status === 'skipped').map(log => log.id))
      .toEqual(session.planSnapshot.sets.slice(5, 7).map(set => set.id))
  })

  for (const zoom of [100, 200]) {
    test(`opens technique with the first mouse click after a touch skip at ${zoom}%`, async ({ page }, testInfo) => {
      await page.addInitScript(scale => document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.style.setProperty('font-size', `${scale}%`, 'important')
      }), zoom)
      await completePullUpsWithExtras(page)
      await expect(extrasStep(page, 6)).toBeVisible()
      const input = page.getByRole('spinbutton')
      const confirm = page.getByRole('button', { name: 'Подтвердить подход', exact: true })
      const skip = page.getByRole('button', { name: 'Пропустить подход', exact: true })
      const technique = page.getByText('Техника выполнения', { exact: true })
      const details = page.locator('.workout-card details')
      await input.fill('6')
      await confirm.tap()
      await expect(extrasStep(page, 7)).toBeVisible()
      expect(await page.evaluate(() => [innerWidth, innerHeight, getComputedStyle(document.documentElement).fontSize]))
        .toEqual([360, 800, zoom === 200 ? '32px' : '16px'])

      const closedTechniqueCenter = await technique.evaluate(element => {
        const { top, height } = element.getBoundingClientRect()
        return scrollY + top + height / 2
      })
      await technique.tap()
      await expect(details).toHaveAttribute('open', '')
      if (zoom === 200) {
        // Align the open skip button with the closed summary's height in the viewport.
        await skip.evaluate((element, center) => {
          const { top, height } = element.getBoundingClientRect()
          scrollBy(0, top + height / 2 - center)
        }, closedTechniqueCenter)
      } else {
        await skip.scrollIntoViewIfNeeded()
      }
      const scroll = await page.evaluate(() => scrollY)
      if (zoom === 200) expect(scroll).toBeGreaterThan(0)
      const oldSkip = (await skip.boundingBox())!
      const touch = { x: Math.round(oldSkip.x + oldSkip.width / 2), y: Math.round(oldSkip.y + oldSkip.height / 2) }
      const hits = (control: Locator, point: typeof touch) => control.evaluate((element, { x, y }) =>
        element.contains(document.elementFromPoint(x, y)), point)
      expect(await hits(skip, touch), JSON.stringify({ oldSkip, touch, scroll })).toBe(true)

      type PointerHit = { pointerType: string; target: string; time: number; x: number; y: number }
      await page.evaluate(() => {
        const hits: PointerHit[] = []
        document.addEventListener('pointerdown', event => {
          const target = (event.target as Element).closest('button, summary')
          hits.push({
            pointerType: event.pointerType, target: target?.textContent?.trim() ?? '',
            time: event.timeStamp, x: event.clientX, y: event.clientY,
          })
          document.documentElement.dataset.mixedPointerHits = JSON.stringify(hits)
        }, true)
      })
      await page.touchscreen.tap(touch.x, touch.y)
      await expect(extrasStep(page, 8)).toBeVisible()
      const committed = await readDatabase(page)
      const nextTechnique = (await technique.boundingBox())!
      const mouse = { x: Math.round(nextTechnique.x + nextTechnique.width / 2) + 16,
        y: Math.round(nextTechnique.y + nextTechnique.height / 2) }
      expect(await hits(technique, mouse), JSON.stringify({ nextTechnique, mouse })).toBe(true)
      if (zoom === 200) {
        expect(mouse.x).toBeGreaterThanOrEqual(oldSkip.x)
        expect(mouse.x).toBeLessThan(oldSkip.x + oldSkip.width)
        expect(mouse.y).toBeGreaterThanOrEqual(oldSkip.y)
        expect(mouse.y).toBeLessThan(oldSkip.y + oldSkip.height)
      }
      await page.mouse.click(mouse.x, mouse.y)
      const pointerHits: PointerHit[] = JSON.parse((await page.locator('html').getAttribute('data-mixed-pointer-hits'))!)
      const elapsed = pointerHits[1]?.time - pointerHits[0]?.time
      await testInfo.attach('mixed-pointer-geometry', {
        body: JSON.stringify({ scroll, oldSkip, nextTechnique, pointerHits, elapsed }),
        contentType: 'application/json',
      })
      expect(pointerHits).toMatchObject([
        { pointerType: 'touch', target: 'Пропустить подход', ...touch },
        { pointerType: 'mouse', target: 'Техника выполнения', ...mouse },
      ])
      expect(elapsed).toBeGreaterThan(0)
      expect(elapsed).toBeLessThan(300)
      await expect(details, 'the first mouse click opens the next technique').toHaveAttribute('open', '')
      await expect(extrasStep(page, 8)).toBeVisible()
      expect(await readDatabase(page)).toEqual(committed)
      const { sessions: [session], setLogs } = committed
      const skipped = { id: session.planSnapshot.sets[6].id, sessionId: session.id, ordinal: 7,
        exerciseId: 'pushup_floor', status: 'skipped', attempted: false, actualReps: null }
      expect(session.currentSetId).toBe(session.planSnapshot.sets[7].id)
      expect(setLogs).toHaveLength(7)
      expect(setLogs.filter(log => log.ordinal === 7)).toMatchObject([skipped])

      await page.reload()
      await expect(extrasStep(page, 8)).toBeVisible()
      expect(await readDatabase(page)).toEqual(committed)
      await input.fill('8')
      await confirm.tap()
      await expect(extrasStep(page, 9)).toBeVisible()
      await page.reload()
      await expect(extrasStep(page, 9)).toBeVisible()
      const saved = await readDatabase(page)
      expect(saved.setLogs).toHaveLength(8)
      expect(saved.setLogs.filter(log => log.ordinal === 7)).toMatchObject([skipped])
      expect(saved.setLogs.filter(log => log.ordinal === 8)).toMatchObject([{
        id: session.planSnapshot.sets[7].id, sessionId: session.id, ordinal: 8,
        exerciseId: 'squat_bodyweight', actualReps: 8, status: 'done',
      }])
    })

    test(`shows 5→6 and 7→8 before input and saves each new exercise once at ${zoom}%`, async ({ page }) => {
      await page.addInitScript(scale => document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.style.setProperty('font-size', `${scale}%`, 'important')
      }), zoom)
      const tap = (name: string) => page.getByRole('button', { name, exact: true }).tap()
      const step = (ordinal: number) => page.getByRole('heading', { name: `Подход ${ordinal} из 9` })
      await openProfileSetup(page)
      await page.getByLabel('Текущий максимум, со слов пользователя').fill('9')
      await tap('Сохранить профиль')
      await tap('Начать с дополнениями')
      await tap('Готов')
      await expect(page.getByRole('heading', { name: approvedWarmup.name })).toBeVisible()
      await page.reload()
      await tap('Разминка выполнена')

      const changes = new Map([
        [6, { name: 'Отжимания от пола', exerciseId: 'pushup_floor', target: 6 }],
        [8, { name: 'Приседания с собственным весом', exerciseId: 'squat_bodyweight', target: 8 }],
      ])
      for (const [index, actualReps] of [5, 4, 4, 4, 4, 6, 0, 8].entries()) {
        const ordinal = index + 1
        await expect(step(ordinal)).toBeVisible()
        const change = changes.get(ordinal)
        if (change) {
          // Read the new screen before any action that could reveal it by scrolling or focusing.
          expect(await page.evaluate(() => [innerWidth, innerHeight, getComputedStyle(document.documentElement).fontSize]))
            .toEqual([360, 800, zoom === 200 ? '32px' : '16px'])
          await checkExerciseText(page.getByText(change.name, { exact: true }))
          await checkExerciseText(page.getByText(`Повторений по плану: ${change.target}`, { exact: true }))
        }
        if (ordinal === 7) {
          await page.getByRole('link', { name: 'Прогресс' }).tap()
          await page.getByRole('link', { name: 'Сегодня' }).tap()
          await expect(step(7)).toBeVisible()
          await page.reload()
          await expect(step(7)).toBeVisible()
        }
        await page.getByRole('spinbutton').tap()
        await page.keyboard.type(String(actualReps))
        if (zoom === 200 && changes.has(ordinal + 1)) {
          await page.mouse.move(180, 400)
          await page.mouse.wheel(0, 480)
          await expect(page.locator('.workout-card > strong')).not.toBeInViewport()
        }
        await tap('Подтвердить подход')
        if (ordinal < 5) await finishRest(page, ordinal)
        if (change) {
          await expect(step(ordinal + 1)).toBeVisible()
          await page.reload()
          await expect(step(ordinal + 1)).toBeVisible()
          const { sessions: [session], setLogs } = await readDatabase(page)
          expect(setLogs).toHaveLength(ordinal)
          expect(setLogs.filter(log => log.ordinal === ordinal)).toMatchObject([{
            id: session.planSnapshot.sets[index].id, sessionId: session.id, ordinal,
            exerciseId: change.exerciseId, actualReps, status: 'done',
          }])
        }
      }
    })

    test(`shows instructions for the current exercise without changing the saved sets at ${zoom}%`, async ({ page }) => {
      await page.addInitScript(scale => document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.style.setProperty('font-size', `${scale}%`, 'important')
      }), zoom)
      const technique = page.locator('summary').filter({ hasText: 'Техника выполнения' })
      const input = page.getByRole('spinbutton')
      const confirm = page.getByRole('button', { name: 'Подтвердить подход' })
      const plans = [
        ...Array.from({ length: 5 }, () => ({ exerciseId: 'pull-up', catalogId: 'pullup_strict_pronated', reps: 1 })),
        ...Array.from({ length: 2 }, () => ({ exerciseId: 'pushup_floor', catalogId: 'pushup_floor', reps: 6 })),
        { exerciseId: 'squat_bodyweight', catalogId: 'squat_bodyweight', reps: 8 },
      ]

      await setupProfile(page)
      await confirmReadiness(page, 'Начать с дополнениями')
      await page.getByRole('button', { name: 'Разминка выполнена' }).tap()
      const workoutUrl = page.url()

      for (const [index, plan] of plans.entries()) {
        const ordinal = index + 1
        await expect(page.getByRole('heading', { name: `Подход ${ordinal} из 9` })).toBeVisible()
        const exercise = exercises.find(exercise => exercise.id === plan.catalogId)!
        const currentText = page.getByText(exercise.instructionsRu, { exact: true })
        if (ordinal >= 5) {
          expect(await page.evaluate(() => [innerWidth, innerHeight, getComputedStyle(document.documentElement).fontSize]))
            .toEqual([360, 800, zoom === 200 ? '32px' : '16px'])
          if (ordinal === 6 || ordinal === 8) {
            await checkExerciseText(page.getByText(exercise.nameRu, { exact: true }))
            await checkExerciseText(page.getByText(`Повторений по плану: ${plan.reps}`, { exact: true }))
            await checkExerciseText(technique)
          }
          await expect(technique).toBeVisible()
          expect((await technique.boundingBox())?.height).toBeGreaterThanOrEqual(44)
          await expect(currentText).toBeHidden()

          const before = await readDatabase(page)
          expect(before.setLogs).toHaveLength(index)
          await input.fill(String(plan.reps))
          await technique.press('Enter')
          await expect(technique).toBeFocused()
          await expect(currentText).toBeVisible()
          await expect(input).toHaveValue(String(plan.reps))
          await expect(page).toHaveURL(workoutUrl)
          expect(await readDatabase(page)).toEqual(before)
          await technique.press('Space')
          await expect(technique).toBeFocused()
          await expect(currentText).toBeHidden()
          await expect(input).toHaveValue(String(plan.reps))
          await technique.tap()
          await expect(currentText).toBeVisible()
          await expect(input).toHaveValue(String(plan.reps))
          for (const other of exercises.filter(exercise => exercise.id !== plan.catalogId)) {
            await expect(page.getByText(other.instructionsRu, { exact: true })).toHaveCount(0)
          }
        } else {
          await input.fill(String(plan.reps))
        }
        await confirm.tap()
        if (ordinal < 5) await finishRest(page, ordinal)
      }

      await expect(page.getByRole('heading', { name: 'Подход 9 из 9' })).toBeVisible()
      await page.reload()
      await expect(page.getByRole('heading', { name: 'Подход 9 из 9' })).toBeVisible()
      const { sessions: [session], setLogs } = await readDatabase(page)
      expect(setLogs).toHaveLength(plans.length)
      for (const [index, { exerciseId, reps }] of plans.entries()) {
        expect(setLogs.filter(log => log.ordinal === index + 1)).toMatchObject([{
          id: session.planSnapshot.sets[index].id, sessionId: session.id, exerciseId, actualReps: reps, status: 'done',
        }])
      }
    })

    test(`skips both push-up sets and saves a partial workout at ${zoom}%`, async ({ page }) => {
      await page.addInitScript(scale => document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.style.setProperty('font-size', `${scale}%`, 'important')
      }), zoom)
      const step = (ordinal: number) => page.getByRole('heading', { name: `Подход ${ordinal} из 9` })
      const skip = page.getByRole('button', { name: 'Пропустить подход', exact: true })
      const confirm = page.getByRole('button', { name: 'Подтвердить подход' })
      await setupProfile(page)
      await confirmReadiness(page, 'Начать с дополнениями')
      await page.getByRole('button', { name: 'Разминка выполнена' }).tap()

      for (let ordinal = 1; ordinal <= 5; ordinal += 1) {
        await expect(step(ordinal)).toBeVisible()
        await expect(skip).toHaveCount(0)
        await page.getByRole('spinbutton').fill('1')
        await confirm.tap()
        if (ordinal < 5) await finishRest(page, ordinal)
      }

      for (const ordinal of [6, 7]) {
        await expect(step(ordinal)).toBeVisible()
        await checkExerciseText(page.getByText('Отжимания от пола', { exact: true }))
        await expect(confirm).toBeDisabled()
        await expect(skip).toBeEnabled()
        await skip.tap()
        await expect(step(ordinal + 1)).toBeVisible()
        if (ordinal === 7) {
          expect(await page.evaluate(() => [innerWidth, innerHeight, getComputedStyle(document.documentElement).fontSize]))
            .toEqual([360, 800, zoom === 200 ? '32px' : '16px'])
          await checkExerciseText(page.getByText('Приседания с собственным весом', { exact: true }))
        }
        await page.reload()
        await expect(step(ordinal + 1)).toBeVisible()
        const { sessions: [session], setLogs } = await readDatabase(page)
        expect(setLogs).toHaveLength(ordinal)
        expect(setLogs.filter(log => log.ordinal === ordinal)).toMatchObject([{
          id: session.planSnapshot.sets[ordinal - 1].id, sessionId: session.id, ordinal,
          exerciseId: 'pushup_floor', status: 'skipped', attempted: false,
          actualReps: null, actualSeconds: null, performedAt: null, formConfirmed: false,
        }])
      }

      // At 100% compare skipped, zero and unperformed. At 200% meet all
      // remaining targets so the skips alone cause the partial result.
      const finishEarly = zoom === 100
      const squatReps = finishEarly ? [0] : [8, 8]
      for (const [index, actualReps] of squatReps.entries()) {
        await expect(step(8 + index)).toBeVisible()
        await page.getByRole('spinbutton').fill(String(actualReps))
        await confirm.tap()
      }
      if (finishEarly) {
        await expect(step(9)).toBeVisible()
        await page.getByRole('button', { name: 'Завершить досрочно' }).tap()
      } else {
        await expect(page.getByRole('heading', { name: 'Подходы завершены' })).toBeVisible()
      }

      await page.getByRole('button', { name: 'Сохранить итог' }).tap()
      const summaryHeading = page.getByRole('heading', { name: 'Неполная тренировка' })
      await expect(summaryHeading).toBeVisible()
      const saved = await readDatabase(page)
      expect(saved.sessions).toMatchObject([{ phase: 'summary', status: 'partial' }])
      expect(saved.setLogs).toHaveLength(7 + squatReps.length)
      for (const [index, actualReps] of squatReps.entries()) {
        const ordinal = 8 + index
        expect(saved.setLogs.filter(log => log.ordinal === ordinal)).toMatchObject([{
          id: saved.sessions[0].planSnapshot.sets[ordinal - 1].id, sessionId: saved.sessions[0].id, ordinal,
          exerciseId: 'squat_bodyweight', status: 'done', attempted: true, actualReps, performedAt: time + 4 * 120_000,
        }])
      }
      await page.reload()
      await expect(summaryHeading).toBeVisible()
      await expect(page.getByText(`Подтверждённые подходы: ${5 + squatReps.length} из 9`)).toBeVisible()
      await expect(page.getByText('Всего подтягиваний: 5', { exact: true })).toBeVisible()
      await expect(resultRows(page).locator('span')).toHaveText([
        ...[1, 2, 3, 4, 5].map(ordinal => `Подход ${ordinal} · Подтягивания`),
        'Подход 6 · Отжимания от пола', 'Подход 7 · Отжимания от пола',
        'Подход 8 · Приседания с собственным весом', 'Подход 9 · Приседания с собственным весом',
      ])
      const squatResults = finishEarly ? ['0', 'Не выполнен'] : ['8', '8']
      await expect(resultRows(page).locator('strong')).toHaveText(['1', '1', '1', '1', '1', 'Пропущен', 'Пропущен', ...squatResults])
      expect(await readDatabase(page)).toEqual(saved)
    })
  }
})
