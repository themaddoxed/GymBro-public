import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'
import type { Feedback, ReadinessCheck, Session, SetLog, TimerState } from '../src/storage/workoutRepository'

// Each scenario owns its entire context, including both sides of any lock handoff.
test.describe.configure({ mode: 'parallel' })

const startedAt = Date.UTC(2027, 0, 15, 12)
const restMs = 120_000
// Readers check for a released browser lock every 500 ms while visible.
const recoveryTimeout = 5_000
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const takeOver = (page: Page) => button(page, 'Продолжить здесь')
const warmup = (page: Page) => button(page, 'Разминка выполнена')
const input = (page: Page) => page.getByRole('spinbutton', { name: 'Выполнено повторений' })
const confirm = (page: Page) => button(page, 'Подтвердить подход')

// Observe the reader's real refresh without waiting through the click retry backoff.
// Discovery and the normal Playwright click share the original recovery deadline.
async function clickTakeOver(page: Page) {
  const deadline = performance.now() + recoveryTimeout
  await expectTakeOverReady(page)
  const timeout = Math.floor(deadline - performance.now())
  expect(timeout, 'Time left for the takeover click').toBeGreaterThan(0)
  await takeOver(page).click({ timeout })
}

async function expectTakeOverReady(page: Page) {
  const target = takeOver(page)
  await expect.poll(async () => await target.isVisible() && await target.isEnabled({ timeout: recoveryTimeout }), {
    timeout: recoveryTimeout,
    intervals: [20],
    message: 'Expected the reader to offer an enabled takeover button',
  }).toBe(true)
}

async function expectReaderDisabled(target: Locator) {
  await expect.poll(async () => await target.isVisible() && await target.isDisabled(), {
    intervals: [20],
    message: `Expected disabled reader control: ${target}`,
  }).toBe(true)
}

async function readWorkout(page: Page) {
  return page.evaluate(async () => {
    const read = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await read(indexedDB.open('gymbro'))
    try {
      const tx = db.transaction(['sessions', 'setLogs', 'timers', 'readinessChecks', 'feedback'], 'readonly')
      const [sessions, sets, timers, readiness, feedback] = await Promise.all([
        read<Session[]>(tx.objectStore('sessions').getAll()),
        read<SetLog[]>(tx.objectStore('setLogs').getAll()),
        read<TimerState[]>(tx.objectStore('timers').getAll()),
        read<ReadinessCheck[]>(tx.objectStore('readinessChecks').getAll()),
        read<Feedback[]>(tx.objectStore('feedback').getAll()),
      ])
      return { sessions, sets: sets.sort((a, b) => a.ordinal - b.ordinal), timers, readiness, feedback }
    } finally {
      db.close()
    }
  })
}

async function setup(page: Page) {
  await test.step('Prepare profile', async () => {
    await page.clock.setFixedTime(new Date(startedAt))
    await page.goto('/')
    await button(page, 'Настроить профиль').click()
    await button(page, 'Сохранить профиль').click()
    await expect(button(page, 'Начать')).toBeVisible()
  })
}

async function newToday(context: BrowserContext, now = startedAt) {
  const page = await context.newPage()
  await page.clock.setFixedTime(new Date(now))
  await page.goto('/')
  return page
}

async function visibility(page: Page, value: DocumentVisibilityState) {
  await page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
    document.dispatchEvent(new Event('visibilitychange'))
  }, value)
}

async function firstSet(page: Page) {
  await button(page, 'Начать').click()
  await button(page, 'Готов').click()
  await warmup(page).click()
  await expect(input(page)).toBeEnabled()
}

test('serializes starts and paused takeovers, preserves rest, and saves one final result', async ({ page, context }) => {
  await setup(page)
  const second = await newToday(context)
  const tabs = [page, second]
  await Promise.all(tabs.map((tab) => button(tab, 'Начать').click()))
  await Promise.all(tabs.map((tab) => button(tab, 'Готов').click()))
  await Promise.all(tabs.map((tab) => expect(warmup(tab)).toBeVisible()))
  const owner = await warmup(page).isEnabled() ? page : second
  const reader = tabs.find((tab) => tab !== owner)!
  await expect(warmup(owner)).toBeEnabled()
  await expect(warmup(reader)).toBeDisabled()
  await expect(takeOver(reader)).toBeDisabled()
  const started = await readWorkout(reader)
  expect(started.sessions).toMatchObject([{ status: 'active', phase: 'warmup', revision: 0 }])
  expect(started.readiness).toHaveLength(1)
  expect(started.sets).toEqual([])
  expect(started.timers).toEqual([])

  await visibility(owner, 'hidden')
  await expect(takeOver(reader)).toBeDisabled()
  await visibility(owner, 'visible')
  await owner.reload()
  await expect(warmup(owner)).toBeEnabled()
  await expect(warmup(reader)).toBeDisabled()
  expect(await readWorkout(reader)).toEqual(started)

  await warmup(owner).click()
  await expectReaderDisabled(input(reader))
  await expect(confirm(reader)).toBeDisabled()
  await expect(button(reader, 'Пауза')).toBeDisabled()
  await expect(button(reader, 'Завершить досрочно')).toBeDisabled()
  await input(owner).fill('1')
  await confirm(owner).click()
  await expect(owner.getByRole('timer')).toHaveText('2:00')
  await reader.clock.setFixedTime(new Date(startedAt + restMs))
  await expect(button(reader, 'Можно начинать')).toBeDisabled()
  // The clock is shared by the browser context. Restore it before timestamping the pause.
  await owner.clock.setFixedTime(new Date(startedAt))
  await expect(owner.getByRole('timer')).toHaveText('2:00')
  const resting = await readWorkout(reader)
  expect(resting.sets).toMatchObject([{ ordinal: 1, actualReps: 1, savedAt: startedAt }])
  expect(resting.timers).toMatchObject([{ restStartedAt: startedAt, restEndsAt: startedAt + restMs }])

  await button(owner, 'Пауза').click()
  await expectReaderDisabled(button(reader, 'Продолжить тренировку'))
  const paused = await readWorkout(reader)
  expect(paused.sessions).toMatchObject([{ id: started.sessions[0].id, status: 'paused', phase: 'rest' }])
  expect(paused.sessions[0].pauseIntervals).toEqual([{ startedAt, endedAt: null }])
  expect(paused.sets).toEqual(resting.sets)
  expect(paused.timers).toEqual(resting.timers)
  const third = await newToday(context, startedAt + 30_000)
  await expect(button(third, 'Продолжить тренировку')).toBeDisabled()
  await owner.close()
  const contenders = [reader, third]
  await Promise.all(contenders.map((tab) => expectTakeOverReady(tab)))
  await Promise.all(contenders.map((tab) => takeOver(tab).evaluate((element: HTMLButtonElement) => element.click())))
  await expect.poll(async () => {
    const enabled = await Promise.all(contenders.map((tab) => button(tab, 'Продолжить тренировку').isEnabled()))
    return enabled.filter(Boolean).length
  }).toBe(1)
  const writer = await button(reader, 'Продолжить тренировку').isEnabled() ? reader : third
  const viewer = contenders.find((tab) => tab !== writer)!
  await expect(button(viewer, 'Продолжить тренировку')).toBeDisabled()
  await expect(takeOver(viewer)).toBeDisabled()
  expect(await readWorkout(writer)).toEqual(paused)

  await button(writer, 'Продолжить тренировку').click()
  await expect(writer.getByRole('timer')).toHaveText('1:30')
  await expect(button(writer, 'Завершить досрочно')).toBeEnabled()
  await expect(button(viewer, 'Завершить досрочно')).toBeDisabled()
  await button(writer, 'Завершить досрочно').click()
  await button(writer, 'Сохранить итог').evaluate((element: HTMLButtonElement) => {
    element.click()
    element.click()
  })
  await expect(writer.getByRole('heading', { name: 'Неполная тренировка' })).toBeVisible()
  await expect.poll(() => viewer.url(), { intervals: [20] }).toBe(writer.url())
  const finalized = await readWorkout(viewer)
  expect(finalized.sessions).toMatchObject([{
    id: started.sessions[0].id, status: 'partial', phase: 'summary',
    revision: paused.sessions[0].revision + 2, endedAt: startedAt + 30_000,
    pauseIntervals: [{ startedAt, endedAt: startedAt + 30_000 }],
  }])
  expect(finalized.sets).toEqual(resting.sets)
  expect(finalized.timers).toEqual([])
  expect(finalized.feedback).toEqual([])
  expect(finalized.readiness).toEqual(started.readiness)
  await viewer.reload()
  await expect(viewer.getByText('Всего повторений: 1', { exact: true })).toBeVisible()
  expect(await readWorkout(viewer)).toEqual(finalized)
})

test('rejects a submit from the old rendered form at the same workout revision', async ({ page, context }) => {
  await setup(page)
  await firstSet(page)
  const reader = await newToday(context)
  await expect(input(reader)).toBeDisabled()
  await input(page).fill('2')
  const before = await readWorkout(page)
  await visibility(page, 'hidden')
  // Exercise the pagehide release while preserving the original DOM and handler.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
  await expectTakeOverReady(reader)
  await takeOver(reader).click()
  await expect(input(reader)).toBeEnabled()
  expect(await readWorkout(reader)).toEqual(before)

  await expect(confirm(page)).toBeEnabled()
  await confirm(page).evaluate((element: HTMLButtonElement) => element.click())
  await expect(page.getByRole('alert')).toContainText('Право записи изменилось')
  await expect(input(page)).toHaveValue('2')
  expect(await readWorkout(reader)).toEqual(before)

  await input(reader).fill('1')
  await confirm(reader).click()
  await expect(reader.getByRole('timer')).toHaveText('2:00')
  const saved = await readWorkout(reader)
  expect(saved.sets).toMatchObject([{ id: before.sessions[0].currentSetId, ordinal: 1, actualReps: 1, savedAt: startedAt }])
  expect(saved.sessions).toMatchObject([{ phase: 'rest', revision: before.sessions[0].revision + 1 }])
  expect(saved.timers).toMatchObject([{ restEndsAt: startedAt + restMs }])
  await visibility(page, 'visible')
  await expect(page.getByRole('timer')).toHaveText('2:00')
  await expect(takeOver(page)).toBeDisabled()
  expect(await readWorkout(page)).toEqual(saved)
})

test('recovers the committed rest after abrupt renderer loss', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Page.crash is available through Chromium CDP')
  // Use a dedicated owned page so the test fixture remains usable after the crash.
  const owner = await context.newPage()
  await setup(owner)
  await firstSet(owner)
  await input(owner).fill('1')
  await confirm(owner).click()
  await expect(owner.getByRole('timer')).toHaveText('2:00')
  const reader = await newToday(context, startedAt + 25_000)
  await expect(reader.getByRole('timer')).toHaveText('1:35')
  await expect(takeOver(reader)).toBeDisabled()
  const committed = await readWorkout(reader)

  const cdp = await context.newCDPSession(owner)
  const crashed = owner.waitForEvent('crash')
  // The disconnected target can terminate the protocol command itself.
  void cdp.send('Page.crash').catch(() => undefined)
  await crashed
  await expectTakeOverReady(reader)
  await takeOver(reader).click()
  await expect(button(reader, 'Пауза')).toBeEnabled()
  await expect(reader.getByRole('timer')).toHaveText('1:35')
  expect(await readWorkout(reader)).toEqual(committed)
})
for (const action of ['Пауза', 'Продолжить тренировку', 'Можно начинать', 'Продлить на 30 с', 'Пропустить отдых', 'Сохранить итог']) {
  test(`rejects a stale “${action}” at the original revision after a takeover`, async ({ page, context }) => {
    await setup(page)
    await firstSet(page)
    await input(page).fill('1')
    await confirm(page).click()
    await expect(page.getByRole('timer')).toHaveText('2:00')
    if (action === 'Продолжить тренировку') await button(page, 'Пауза').click()
    if (action === 'Сохранить итог') await button(page, 'Завершить досрочно').click()
    const reader = await newToday(context, startedAt + (action === 'Можно начинать' ? restMs : 0))
    const stale = button(page, action)
    await expect(stale).toBeEnabled()
    await expect(takeOver(reader)).toBeDisabled()
    await expect(button(reader, action === 'Сохранить итог' ? 'Завершить досрочно' : action)).toBeDisabled()
    const committed = await readWorkout(reader)
    await visibility(page, 'hidden')
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    await clickTakeOver(reader)
    await expect(takeOver(reader)).toHaveCount(0)
    await expect(stale).toBeEnabled()
    await stale.evaluate((element: HTMLButtonElement) => element.click())
    await expect(page.getByRole('alert')).toContainText('Право записи изменилось')
    expect(await readWorkout(reader)).toEqual(committed)
    await visibility(page, 'visible')
    await expect(takeOver(page)).toBeDisabled()
    // The superseded token must not restore ownership even after the new owner leaves.
    await reader.close()
    await page.reload()
    await expect(takeOver(page)).toBeEnabled({ timeout: recoveryTimeout })
    await expect(button(page, action === 'Сохранить итог' ? 'Завершить досрочно' : action)).toBeDisabled()
    expect(await readWorkout(page)).toEqual(committed)
  })
}

test('reserves clock-change restart for the current writer even after a takeover', async ({ page, context }) => {
  await setup(page)
  await firstSet(page)
  await input(page).fill('1')
  await confirm(page).click()
  await expect(page.getByRole('timer')).toHaveText('2:00')
  const reader = await newToday(context)
  await expect(reader.getByRole('timer')).toHaveText('2:00')
  const before = await readWorkout(reader)
  const restart = (tab: Page) => button(tab, 'Перезапустить таймер')
  await page.clock.setFixedTime(new Date(startedAt + 90_000))
  await expect(restart(page)).toBeEnabled()
  await expect(restart(reader)).toBeDisabled()
  await visibility(page, 'hidden')
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
  await clickTakeOver(reader)
  await expect(restart(reader)).toBeEnabled()
  await expect(restart(page)).toBeEnabled()
  await restart(page).evaluate((element: HTMLButtonElement) => element.click())
  await expect(page.getByRole('alert')).toContainText('Право записи изменилось')
  expect(await readWorkout(reader)).toEqual(before)
  await restart(reader).click()
  await expect(reader.getByRole('timer')).toHaveText('2:00')
  const after = await readWorkout(reader)
  expect(after.sets).toEqual(before.sets)
  expect(after.sessions).toEqual([{ ...before.sessions[0], revision: before.sessions[0].revision + 1, mainRestOverridden: true }])
  expect(after.timers).toEqual([{ ...before.timers[0], restStartedAt: startedAt + 90_000, restEndsAt: startedAt + 90_000 + restMs }])
})

test('races a stale set submit against its new owner without replacing the old result', async ({ page, context }) => {
  await setup(page)
  await firstSet(page)
  await input(page).fill('2')
  await confirm(page).click()
  await expect(page.getByRole('timer')).toHaveText('2:00')
  const reader = await newToday(context, startedAt + restMs)
  await button(page, 'Можно начинать').click()
  await input(page).fill('3')
  await expectReaderDisabled(input(reader))
  const before = await readWorkout(reader)
  await visibility(page, 'hidden')
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
  await clickTakeOver(reader)
  await input(reader).fill('1')
  await expect(confirm(page)).toBeEnabled()
  await Promise.all([page, reader].map(tab => confirm(tab).evaluate((element: HTMLButtonElement) => element.click())))
  await expect(page.getByRole('alert')).toContainText(/Право записи изменилось|Подход уже сохранён с другими данными/)
  await expect(input(page)).toHaveValue('3')
  await expect(reader.getByRole('timer')).toHaveText('2:00')
  const saved = await readWorkout(reader)
  expect(saved.sessions).toMatchObject([{ phase: 'rest', revision: before.sessions[0].revision + 1 }])
  expect(saved.sets).toHaveLength(2)
  expect(saved.sets[0]).toEqual(before.sets[0])
  expect(saved.sets[1]).toMatchObject({ id: before.sessions[0].currentSetId, actualReps: 1, savedAt: startedAt + restMs })
  expect(saved.timers).toMatchObject([{ restStartedAt: startedAt + restMs, restEndsAt: startedAt + 2 * restMs }])
  await reader.reload()
  await expect(button(reader, 'Пауза')).toBeEnabled()
  expect(await readWorkout(reader)).toEqual(saved)
})

for (const firstReload of ['former owner', 'current owner']) {
  test(`restores only the current writer when the ${firstReload} reloads first`, async ({ page, context }) => {
    await setup(page)
    await firstSet(page)
    const owner = await newToday(context)
    await expect(takeOver(owner)).toBeDisabled()
    // Preserve both documents' reload tokens after transferring the session.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    await clickTakeOver(owner)
    await expect(input(owner)).toBeEnabled()
    const before = await readWorkout(owner)
    await owner.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    const writerHeld = () => page.evaluate(async () =>
      (await navigator.locks.query()).held?.some(({ name }) => name?.startsWith('gymbro:workout-writer:')))
    await expect.poll(writerHeld).toBe(false)

    const [first, second] = firstReload === 'former owner' ? [page, owner] : [owner, page]
    // Pause inside the real lock, before the repository can validate or rotate the token.
    await first.addInitScript(() => {
      const request = navigator.locks.request.bind(navigator.locks)
      const resume = new Promise<void>((resolve) =>
        window.addEventListener('continue-restore', () => resolve(), { once: true }))
      navigator.locks.request = new Proxy(request, {
        apply(target, receiver, args) {
          if (args[0].startsWith('gymbro:workout-writer:')) {
            const callback = args.at(-1)
            args[args.length - 1] = async (lock: Lock | null) => {
              if (lock) await resume
              return callback(lock)
            }
          }
          return Reflect.apply(target, receiver, args)
        },
      })
    })
    await first.reload()
    // A superseded token may be rejected before requesting the lock.
    await expect.poll(async () => await writerHeld() || await takeOver(first).isVisible()).toBe(true)
    await second.reload()
    await expect(input(second)).toBeVisible()
    await first.evaluate(() => window.dispatchEvent(new Event('continue-restore')))
    await expect(input(owner)).toBeEnabled()
    await expect(input(page)).toBeDisabled()
    await expect(takeOver(page)).toBeDisabled()
    expect(await readWorkout(owner)).toEqual(before)
    await input(owner).fill('1')
    await confirm(owner).click()
    await expect(page.getByRole('timer')).toHaveText('2:00')
    expect((await readWorkout(page)).sets).toMatchObject([{ ordinal: 1, actualReps: 1 }])
  })
}
