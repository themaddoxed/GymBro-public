import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import type { Feedback, ReadinessCheck, Session, SetLog, TimerState } from '../src/storage/workoutRepository'

const startedAt = Date.UTC(2027, 0, 15, 12)
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const takeOver = (page: Page) => button(page, 'Продолжить здесь')
const warmup = (page: Page) => button(page, 'Разминка выполнена')
const input = (page: Page) => page.getByRole('spinbutton', { name: 'Выполнено повторений' })
const confirm = (page: Page) => button(page, 'Подтвердить подход')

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
  await page.clock.setFixedTime(new Date(startedAt))
  await page.goto('/')
  await button(page, 'Настроить профиль').click()
  await button(page, 'Сохранить профиль').click()
  await expect(button(page, 'Начать')).toBeVisible()
}

async function newToday(context: BrowserContext) {
  const page = await context.newPage()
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

const report = (page: Page) => button(page, 'Есть боль')
const choose = (page: Page, name = 'Подтягивания') => page.getByRole('checkbox', { name, exact: true })
const confirmChoices = (page: Page) => button(page, 'Подтвердить упражнения')
const marks = (page: Page) => page.getByRole('list', { name: 'Активные отметки боли' }).getByRole('listitem')
const dips = 'Отжимания на брусьях'

async function selectExercise(page: Page, name?: string) {
  const box = choose(page, name)
  await box.click()
  // The controlled checkbox reflects the committed choice after the transaction.
  await expect(box).toBeChecked()
}

async function saveSet(page: Page, actual: number) {
  await input(page).fill(String(actual))
  await confirm(page).click()
  await expect(page.getByRole('timer')).toBeVisible()
}

async function finish(page: Page) {
  await button(page, 'Завершить досрочно').click()
  await button(page, 'Сохранить итог').click()
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
}

async function expectDraft(tab: Page) {
  await expect(tab.getByRole('heading', { name: 'Какие упражнения затронуты?' })).toBeVisible()
  await expect(tab.getByRole('spinbutton')).toHaveCount(0)
  await expect(tab.getByRole('timer')).toHaveCount(0)
  for (const action of ['Начать', 'Готов', 'Разминка выполнена', 'Продолжить тренировку', 'Можно начинать', 'Подтвердить подход']) {
    await expect(button(tab, action)).toHaveCount(0)
  }
}

// Keep a real stale form and handler alive while ownership moves to another
// document. Normal visibility recovery would otherwise replace this screen.
async function finishInOtherTab(old: Page, context: BrowserContext) {
  await setup(old)
  await firstSet(old)
  await input(old).fill('3')
  await visibility(old, 'hidden')
  await old.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
  const owner = await newToday(context)
  await takeOver(owner).click()
  await saveSet(owner, 2)
  await finish(owner)
  await expect(owner.getByText('Время для восстановления')).toBeVisible()
  await owner.clock.setFixedTime(new Date(startedAt + 48 * 3600_000))
  await expect.poll(() => button(owner, 'Начать').isVisible(), { intervals: [20] }).toBe(true)
  // Restore the document's event channel, but keep the tab hidden.
  await old.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await expect(confirm(old)).toBeEnabled()
  const previous = await readWorkout(owner)
  expect(previous.sessions).toMatchObject([{ status: 'partial', phase: 'summary' }])
  expect(previous.sets).toMatchObject([{ actualReps: 2 }])
  return { owner, previous }
}

for (const replacement of ['first set', 'rest', 'none']) {
  test(`an old set can report pain after completion with replacement: ${replacement}`, async ({ page, context }) => {
    const { owner, previous } = await finishInOtherTab(page, context)
    if (replacement !== 'none') await firstSet(owner)
    if (replacement === 'rest') await saveSet(owner, 1)
    const before = await readWorkout(owner)
    const open = before.sessions.find(({ status }) => status === 'active')
    if (replacement !== 'none') expect(open).toMatchObject({ phase: replacement === 'rest' ? 'rest' : 'set' })

    await confirm(page).click()
    await expect(page.getByRole('alert')).toContainText('Подход уже сохранён с другими данными')
    expect(await readWorkout(page)).toEqual(before)
    await report(page).evaluate((element: HTMLButtonElement) => {
      element.click()
      element.click()
    })
    for (const tab of [page, owner]) await expectDraft(tab)
    const after = await readWorkout(owner)
    expect(after.sessions).toContainEqual(previous.sessions[0])
    expect(after.sessions).toHaveLength(before.sessions.length)
    expect(after.sets).toEqual(before.sets)
    expect(after.timers).toEqual(before.timers)
    expect(after.readiness).toHaveLength(before.readiness.length + 1)
    const reports = after.readiness.filter(({ readiness }) => readiness === 'pain')
    expect(reports).toMatchObject([{ profileId: previous.sessions[0].profileId, painExerciseIds: [] }])
    expect(reports[0].sessionId).toBe(open?.id)
    if (open) {
      expect(after.sessions).toContainEqual({
        ...open, status: 'paused', revision: open.revision + 1,
        pauseIntervals: [{ startedAt: startedAt + 48 * 3600_000, endedAt: null }],
      })
      expect(after.feedback).toMatchObject([{ sessionId: open.id, pain: true, painExerciseIds: [] }])
      await expect(choose(page)).toBeDisabled()
      await expect(takeOver(page)).toBeDisabled()
    } else {
      expect(after.feedback).toEqual([])
    }
    await expect(choose(owner)).toBeEnabled()
    await Promise.all([page.reload(), owner.reload()])
    for (const tab of [owner, page]) {
      await expectDraft(tab)
      expect(await readWorkout(tab)).toEqual(after)
    }
    await selectExercise(owner)
    await expect(choose(page)).toBeChecked()
    if (open) await expect(confirmChoices(page)).toBeDisabled()
    await confirmChoices(owner).click()
    for (const tab of [owner, page]) {
      await expect(marks(tab)).toContainText(['Подтягивания'])
      await expect(button(tab, 'Начать')).toHaveCount(0)
      await expect(button(tab, 'Продолжить тренировку')).toHaveCount(0)
    }
    const confirmed = await readWorkout(page)
    expect(confirmed.sessions).toContainEqual(previous.sessions[0])
    expect(confirmed.sets).toEqual(before.sets)
    expect(confirmed.readiness.filter(({ readiness }) => readiness === 'pain'))
      .toEqual([{ ...reports[0], painExerciseIds: ['pull-up'] }])
    if (open) {
      await expect(button(page, 'Сохранить итог')).toBeDisabled()
      await button(owner, 'Сохранить итог').click()
      await expect(owner.getByRole('heading', { name: 'Итог тренировки' })).toBeVisible()
      expect((await readWorkout(owner)).sets).toEqual(before.sets)
    }
  })
}

test('a read-only tab can stop the new warmup from its old form without taking ownership', async ({ page, context }) => {
  await setup(page)
  await firstSet(page)
  const reader = await context.newPage()
  await reader.addInitScript(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  })
  await reader.goto('/')
  await expect(input(reader)).toBeDisabled()
  await saveSet(page, 2)
  await finish(page)
  await expect(page.getByText('Время для восстановления')).toBeVisible()
  await page.clock.setFixedTime(new Date(startedAt + 48 * 3600_000))
  await button(page, 'Начать').click()
  await button(page, 'Готов').click()
  await expect(warmup(page)).toBeEnabled()
  const before = await readWorkout(page)
  await expect(input(reader)).toBeDisabled()
  await report(reader).click()
  await expectDraft(page)
  await expectDraft(reader)
  await expect(choose(reader)).toBeDisabled()
  await expect(takeOver(reader)).toBeDisabled()
  const after = await readWorkout(page)
  expect(after.sessions).toContainEqual(before.sessions.find(({ status }) => status === 'partial'))
  expect(after.sessions).toContainEqual(expect.objectContaining({ status: 'paused', phase: 'warmup' }))
  expect(after.sets).toEqual(before.sets)
  await selectExercise(page, dips)
  await confirmChoices(page).click()
  await button(page, 'Продолжить тренировку').click()
  await expect(warmup(page)).toBeEnabled()
  await reader.reload()
  await expect(warmup(reader)).toBeDisabled()
})

test('the previous report commits first while a replacement start waits for write access', async ({ page, context }) => {
  const { owner, previous } = await finishInOtherTab(page, context)
  await button(owner, 'Начать').click()
  // Hold just this request before the lock is acquired. The actual start still
  // runs with its original input and must fail inside the storage transaction.
  await owner.evaluate(() => {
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
  await button(owner, 'Готов').click()
  await expect(owner.locator('html')).toHaveAttribute('data-start', 'waiting')
  await report(page).click()
  await expectDraft(page)
  const pending = await readWorkout(page)
  expect(pending.sessions).toEqual(previous.sessions)
  expect(pending.readiness.filter(({ readiness }) => readiness === 'pain')).toHaveLength(1)
  await owner.evaluate(() => window.dispatchEvent(new Event('release-start')))
  await expectDraft(owner)
  await expect(owner.getByRole('alert')).toContainText('Сначала подтвердите')
  for (const tab of [page, owner]) {
    await tab.reload()
    await expectDraft(tab)
    expect(await readWorkout(tab)).toEqual(pending)
  }
})

test('concurrent reports on an already paused workout reuse one draft and one pause', async ({ page, context }) => {
  await setup(page)
  await firstSet(page)
  await button(page, 'Пауза').click()
  await expect(button(page, 'Продолжить тренировку')).toBeEnabled()
  const reader = await newToday(context)
  await expect(button(reader, 'Продолжить тренировку')).toBeDisabled()
  const before = await readWorkout(page)
  const tabs = [page, reader]
  // Hold a conflicting transaction so neither report can commit first and
  // remove the other tab's button before the second command has reached storage.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('gymbro')
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    const barrier = db.transaction('readinessChecks', 'readwrite')
    barrier.oncomplete = () => db.close()
    const hold = () => {
      if (!document.documentElement.dataset.release) barrier.objectStore('readinessChecks').count().onsuccess = hold
    }
    hold()
  })
  try {
    await Promise.all(tabs.map((tab) => report(tab).click()))
    await Promise.all(tabs.map((tab) => expect(report(tab)).toBeDisabled()))
  } finally {
    await page.evaluate(() => { document.documentElement.dataset.release = 'true' })
  }
  for (const tab of tabs) await expectDraft(tab)
  const pending = await readWorkout(page)
  expect(pending.readiness.filter(({ readiness }) => readiness === 'pain')).toHaveLength(1)
  expect(pending.sessions).toEqual([{ ...before.sessions[0], revision: before.sessions[0].revision + 1 }])
  await expect(choose(reader)).toBeDisabled()
  await selectExercise(page, dips)
  await expect(choose(reader, dips)).toBeChecked()
  await confirmChoices(page).click()
  await expect(button(reader, 'Продолжить тренировку')).toBeDisabled()
  await button(page, 'Продолжить тренировку').click()
  await expect(input(page)).toBeEnabled()
  await expect(input(reader)).toBeDisabled()
})

test('aborting the report rolls back the draft, pause and feedback together', async ({ page }) => {
  await setup(page)
  await firstSet(page)
  await saveSet(page, 2)
  const before = await readWorkout(page)
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
      const result = put.apply(this, args)
      if (this.name === 'feedback' && args[0].pain) {
        IDBObjectStore.prototype.put = put
        this.transaction.abort()
      }
      return result
    }
  })
  await report(page).click()
  await expect(page.getByRole('alert')).toContainText('Не удалось сохранить')
  expect(await readWorkout(page)).toEqual(before)
  await report(page).click()
  await expectDraft(page)
  const committed = await readWorkout(page)
  expect(committed.sessions).toMatchObject([{ status: 'paused' }])
  expect(committed.readiness.filter(({ readiness }) => readiness === 'pain')).toHaveLength(1)
  expect(committed.sets).toEqual(before.sets)
  expect(committed.timers).toEqual(before.timers)
})

test('finishing without a selection preserves the partial result and reopens the draft', async ({ page }) => {
  await setup(page)
  await firstSet(page)
  await saveSet(page, 0)
  await report(page).click()
  await expectDraft(page)
  await finish(page)
  await page.reload()
  await expectDraft(page)
  const saved = await readWorkout(page)
  expect(saved.sessions).toMatchObject([{ status: 'partial', phase: 'summary' }])
  expect(saved.sets).toMatchObject([{ actualReps: 0 }])
  expect(saved.feedback).toMatchObject([{ pain: true, earlyFinishReason: 'pain' }])
  await selectExercise(page)
  await confirmChoices(page).click()
  await expect(marks(page)).toHaveCount(1)
  const confirmed = await readWorkout(page)
  expect(confirmed.sessions).toEqual(saved.sessions)
  expect(confirmed.sets).toEqual(saved.sets)
  await page.getByRole('link', { name: 'Прогресс' }).click()
  await page.getByRole('link', { name: /Неполная тренировка/ }).click()
  await expect(page.getByText('Причина досрочного завершения: боль')).toBeVisible()
  await expect(page.getByText('Лучший подход на турнике: 0')).toBeVisible()
  expect(await readWorkout(page)).toEqual(confirmed)
})

test('overlapping restrictions require explicit individual release and survive a ready check', async ({ page }) => {
  await setup(page)
  await button(page, 'Начать').click()
  await report(page).click()
  await selectExercise(page)
  await selectExercise(page, dips)
  await page.reload()
  await expect(choose(page)).toBeChecked()
  await expect(choose(page, dips)).toBeChecked()
  await confirmChoices(page).click()
  await expect(marks(page)).toHaveCount(1)
  await report(page).click()
  await selectExercise(page)
  await confirmChoices(page).click()
  await expect(marks(page)).toHaveCount(2)
  const combined = marks(page).filter({ hasText: dips })
  await combined.getByRole('button', { name: 'Снять отметку' }).click()
  await expect(marks(page)).toHaveCount(2)
  await combined.getByRole('button', { name: 'Подтвердить отсутствие боли' }).click()
  await expect(marks(page)).toContainText(['Подтягивания'])
  await expect(combined).toHaveCount(0)
  await expect(button(page, 'Начать')).toHaveCount(0)
  await marks(page).getByRole('button', { name: 'Снять отметку' }).click()
  await button(page, 'Подтвердить отсутствие боли').click()
  await report(page).click()
  await selectExercise(page, dips)
  await confirmChoices(page).click()
  await firstSet(page)
  await page.reload()
  await expect(input(page)).toBeEnabled()
  await expect(marks(page)).toContainText([dips])
  const final = await readWorkout(page)
  expect(final.readiness.filter(({ resolvedPainEventIds }) => resolvedPainEventIds.length)).toHaveLength(2)
  expect(final.readiness.filter(({ readiness }) => readiness === 'pain')).toHaveLength(3)
})
