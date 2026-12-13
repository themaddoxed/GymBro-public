import { expect, test, type Page } from '@playwright/test'
import type {
  Calibration, Feedback, Profile, ReadinessCheck, Session, SetLog, TimerState,
} from '../src/storage/workoutRepository'
import { buildInitialSnapshot, getInitialPlan, pullUpId } from '../src/workout/stageA'

const time = Date.UTC(2027, 0, 15, 12)
const dips = 'Отжимания на брусьях'
const pushups = 'Отжимания от пола'
const pullups = 'Подтягивания'
const dipsId = 'parallel_bar_dip'
const pushupsId = 'pushup_floor'

type Records = {
  profiles: Profile[]
  calibrations: Calibration[]
  readinessChecks: ReadinessCheck[]
  sessions: (Session & { openProfileId?: string })[]
  setLogs: SetLog[]
  timers: TimerState[]
  feedback: Feedback[]
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const exercise = (page: Page, name: string) => page.getByRole('checkbox', { name, exact: true })
const marks = (page: Page) => page.getByRole('list', { name: 'Активные отметки боли' }).getByRole('listitem')
const selection = (page: Page) => page.getByRole('heading', { name: 'Какие упражнения затронуты?' })

async function selectExercise(page: Page, name: string) {
  const checkbox = exercise(page, name)
  await expect(checkbox).not.toBeChecked()
  await checkbox.click()
  // The checked state is rendered after the draft selection is saved.
  await expect(checkbox).toBeChecked()
}

async function readDatabase(page: Page) {
  return page.evaluate(async () => {
    const request = <T>(operation: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      operation.onsuccess = () => resolve(operation.result)
      operation.onerror = () => reject(operation.error)
    })
    const db = await request(indexedDB.open('gymbro'))
    const stores = ['profiles', 'calibrations', 'readinessChecks', 'sessions', 'setLogs', 'timers', 'feedback'] as const
    try {
      const tx = db.transaction([...stores], 'readonly')
      const entries = await Promise.all(stores.map(async (name) => [name, await request(tx.objectStore(name).getAll())]))
      return { version: db.version, records: Object.fromEntries(entries) as Records }
    } finally {
      db.close()
    }
  })
}

async function setup(page: Page) {
  await page.goto('/')
  await button(page, 'Настроить профиль').click()
  await button(page, 'Сохранить профиль').click()
}

async function recordFirstSet(page: Page, extras = false) {
  await button(page, extras ? 'Начать с дополнениями' : 'Начать').click()
  await button(page, 'Готов').click()
  await button(page, 'Разминка выполнена').click()
  await page.getByRole('spinbutton').fill('0')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toHaveText('2:00')
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date(time))
})

test('persists a pre-start draft and keeps an unrelated restriction when starting ready', async ({ page }) => {
  await setup(page)
  await button(page, 'Начать').click()
  const before = (await readDatabase(page)).records
  expect(before.readinessChecks).toEqual([])
  expect(before.sessions).toEqual([])

  await button(page, 'Есть боль').click()
  await expect(selection(page)).toBeVisible()
  const opened = (await readDatabase(page)).records
  expect(opened.readinessChecks).toMatchObject([{ readiness: 'pain', painExerciseIds: [], resolvedPainEventIds: [] }])
  expect(opened.sessions).toEqual([])
  await expect(button(page, 'Подтвердить упражнения')).toBeDisabled()
  await selectExercise(page, pushups)
  await expect(button(page, 'Подтвердить упражнения')).toBeEnabled()
  expect((await readDatabase(page)).records.readinessChecks).toMatchObject([{
    id: opened.readinessChecks[0].id, painExerciseIds: [], draftPainExerciseIds: [pushupsId],
  }])

  await page.reload()
  await expect(exercise(page, pushups)).toBeChecked()
  await expect(button(page, 'Начать')).toHaveCount(0)
  await button(page, 'Подтвердить упражнения').click()
  await expect(marks(page)).toHaveCount(1)
  await expect(button(page, 'Начать с дополнениями')).toHaveCount(0)
  await button(page, 'Начать').click()
  await button(page, 'Готов').click()
  await expect(button(page, 'Разминка выполнена')).toBeVisible()

  const { readinessChecks, sessions } = (await readDatabase(page)).records
  const confirmed = readinessChecks.find(({ id }) => id === opened.readinessChecks[0].id)
  expect(confirmed).toMatchObject({ readiness: 'pain', painExerciseIds: [pushupsId] })
  expect(confirmed).not.toHaveProperty('draftPainExerciseIds')
  expect(readinessChecks).toContainEqual({
    id: sessions[0].readinessCheckId, checkedAt: time, readiness: 'ready', painExerciseIds: [], resolvedPainEventIds: [],
  })
  expect(sessions[0]).toMatchObject({ phase: 'warmup', planSnapshot: { mainSets: [1, 1, 1, 1, 1] } })
  await page.reload()
  await button(page, 'Пауза тренировки').click()
  await expect(marks(page)).toContainText([pushups])
})

test('records tired and restores a voluntary pause with the original rest deadline', async ({ page }) => {
  await setup(page)
  await button(page, 'Начать').click()
  await button(page, 'Устал').click()
  await button(page, 'Разминка выполнена').click()
  await page.getByRole('spinbutton').fill('1')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toHaveText('2:00')
  await button(page, 'Пауза тренировки').click()
  await expect(page.getByRole('heading', { name: 'Тренировка на паузе' })).toBeVisible()
  const saved = (await readDatabase(page)).records
  expect(saved.readinessChecks).toMatchObject([{ id: saved.sessions[0].readinessCheckId, readiness: 'tired' }])
  expect(saved.sessions).toMatchObject([{ status: 'paused', phase: 'rest' }])
  expect(saved.timers).toMatchObject([{ restEndsAt: time + 120_000 }])
  await page.clock.setFixedTime(new Date(time + 150_000))
  await page.reload()
  await expect(button(page, 'Продолжить тренировку')).toBeVisible()
  expect((await readDatabase(page)).records).toEqual(saved)
  await button(page, 'Продолжить тренировку').click()
  await expect(page.getByRole('timer')).toHaveText('0:00')
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  await button(page, 'Можно начинать').click()
  await expect(page.getByRole('heading', { name: 'Подход 2 из 5' })).toBeVisible()
  expect((await readDatabase(page)).records.setLogs).toEqual(saved.setLogs)
})

test('stops a painful block, keeps the zero attempt and releases overlapping marks separately', async ({ page }) => {
  await setup(page)
  await recordFirstSet(page)
  const original = (await readDatabase(page)).records
  await button(page, 'Есть боль').click()
  await expect(selection(page)).toBeVisible()
  await selectExercise(page, pullups)
  await selectExercise(page, dips)
  await expect(button(page, 'Подтвердить упражнения')).toBeEnabled()
  const pending = (await readDatabase(page)).records
  const first = pending.readinessChecks.find(({ readiness }) => readiness === 'pain')!
  expect(first.painExerciseIds).toEqual([])
  expect(pending.sessions).toMatchObject([{ status: 'paused', phase: 'rest' }])
  expect(pending.timers).toEqual(original.timers)
  expect(pending.setLogs).toEqual(original.setLogs)

  await page.clock.setFixedTime(new Date(time + 180_000))
  await page.reload()
  await expect(exercise(page, pullups)).toBeChecked()
  await expect(exercise(page, dips)).toBeChecked()
  await expect(button(page, 'Можно начинать')).toHaveCount(0)
  await expect(page.getByRole('spinbutton')).toHaveCount(0)
  expect((await readDatabase(page)).records).toEqual(pending)
  await button(page, 'Подтвердить упражнения').click()
  await expect(button(page, 'Сохранить итог')).toBeVisible()
  const stopped = (await readDatabase(page)).records
  expect(stopped.readinessChecks).toContainEqual({ ...first, draftPainExerciseIds: undefined, painExerciseIds: [pullUpId, dipsId] })
  expect(stopped.sessions).toMatchObject([{ status: 'paused', currentSetId: null, phase: 'feedback' }])
  expect(stopped.sessions[0].planSnapshot).toEqual(original.sessions[0].planSnapshot)
  expect(stopped.setLogs).toEqual(original.setLogs)
  expect(stopped.timers).toEqual([])

  await button(page, 'Сохранить итог').click()
  await expect(page.getByRole('heading', { name: 'Неполная тренировка' })).toBeVisible()
  const resultUrl = page.url()
  await expect(page.getByRole('list', { name: 'Результаты подходов' }).locator('strong')).toHaveText([
    '0', 'Не выполнен', 'Не выполнен', 'Не выполнен', 'Не выполнен',
  ])
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await expect(button(page, 'Начать')).toHaveCount(0)
  await button(page, 'Есть боль').click()
  await selectExercise(page, pullups)
  await button(page, 'Подтвердить упражнения').click()
  await expect(marks(page)).toHaveCount(2)
  await page.reload()
  const combined = marks(page).filter({ hasText: dips })
  await combined.getByRole('button', { name: 'Снять отметку' }).click()
  expect((await readDatabase(page)).records.readinessChecks.every(({ resolvedPainEventIds }) => !resolvedPainEventIds.length)).toBe(true)
  await combined.getByRole('button', { name: 'Подтвердить отсутствие боли' }).click()
  await expect(marks(page)).toHaveCount(1)
  await expect(marks(page)).toContainText([pullups])
  await expect(combined).toHaveCount(0)
  await expect(button(page, 'Начать')).toHaveCount(0)
  const afterRelease = (await readDatabase(page)).records
  expect(afterRelease.readinessChecks.filter(({ resolvedPainEventIds }) => resolvedPainEventIds.length)).toMatchObject([
    { readiness: 'ready', resolvedPainEventIds: [first.id] },
  ])
  expect(afterRelease.setLogs).toEqual(original.setLogs)
  expect(afterRelease.feedback).toMatchObject([{ pain: true, painExerciseIds: [pullUpId, dipsId], earlyFinishReason: 'pain' }])

  await page.reload()
  await expect(marks(page)).toHaveCount(1)
  await expect(button(page, 'Начать')).toHaveCount(0)
  await marks(page).getByRole('button', { name: 'Снять отметку' }).click()
  await marks(page).getByRole('button', { name: 'Подтвердить отсутствие боли' }).click()
  await expect(button(page, 'Начать')).toBeVisible()
  await page.goto(resultUrl)
  await expect(page.getByText('Подтверждённые подходы: 1 из 5')).toBeVisible()
  expect((await readDatabase(page)).records.setLogs).toEqual(original.setLogs)
})

test('keeps the unfinished pain choice when the user saves a partial workout', async ({ page }) => {
  await setup(page)
  await recordFirstSet(page)
  await button(page, 'Есть боль').click()
  await selectExercise(page, pullups)
  await button(page, 'Завершить досрочно').click()
  await button(page, 'Сохранить итог').click()
  await expect(page.getByRole('heading', { name: 'Неполная тренировка' })).toBeVisible()
  const saved = (await readDatabase(page)).records
  expect(saved.setLogs).toMatchObject([{ actualReps: 0, attempted: true }])
  expect(saved.readinessChecks.find(({ readiness }) => readiness === 'pain')).toMatchObject({
    painExerciseIds: [], draftPainExerciseIds: [pullUpId],
  })
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await page.reload()
  await expect(exercise(page, pullups)).toBeChecked()
  await expect(button(page, 'Начать')).toHaveCount(0)
  expect((await readDatabase(page)).records).toEqual(saved)

  await button(page, 'Подтвердить упражнения').click()
  await expect(marks(page)).toContainText([pullups])
  const confirmed = (await readDatabase(page)).records
  expect(confirmed.sessions).toEqual(saved.sessions)
  expect(confirmed.setLogs).toEqual(saved.setLogs)
  expect(confirmed.feedback).toMatchObject([{
    sessionId: saved.sessions[0].id, pain: true, painExerciseIds: [pullUpId], earlyFinishReason: 'pain',
  }])
})

test('keeps unaffected work available and does not restore a stopped block inside its snapshot', async ({ page }) => {
  await setup(page)
  await recordFirstSet(page, true)
  const snapshot = (await readDatabase(page)).records.sessions[0].planSnapshot
  await button(page, 'Есть боль').click()
  await selectExercise(page, pushups)
  await button(page, 'Подтвердить упражнения').click()
  await expect(button(page, 'Продолжить тренировку')).toBeVisible()
  await marks(page).getByRole('button', { name: 'Снять отметку' }).click()
  await marks(page).getByRole('button', { name: 'Подтвердить отсутствие боли' }).click()
  await expect(marks(page)).toHaveCount(0)
  await page.reload()
  await button(page, 'Продолжить тренировку').click()
  for (let ordinal = 2; ordinal <= 5; ordinal += 1) {
    await page.clock.setFixedTime(new Date(time + (ordinal - 1) * 120_000))
    await button(page, 'Можно начинать').click()
    await expect(page.getByRole('heading', { name: `Подход ${ordinal} из 9` })).toBeVisible()
    await page.getByRole('spinbutton').fill('1')
    await button(page, 'Подтвердить подход').click()
  }
  await expect(page.getByRole('heading', { name: 'Подход 8 из 9' })).toBeVisible()
  const { sessions, setLogs, feedback } = (await readDatabase(page)).records
  expect(sessions[0].planSnapshot).toEqual(snapshot)
  expect(setLogs.map(({ ordinal }) => ordinal)).toEqual([1, 2, 3, 4, 5])
  expect(feedback).toMatchObject([{ pain: true, painExerciseIds: [pushupsId] }])
})

test('adds readiness indexes to existing IndexedDB data and reopens its paused session and restriction', async ({ page }) => {
  await page.route('**/__playwright__/readiness.html', (route) => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Readiness storage test</title>',
  }))
  await page.goto('/__playwright__/readiness.html')
  const calibration: Calibration = {
    id: crypto.randomUUID(), source: 'initial', maxReps: 3, movementStandardId: 'pull-up-standard',
    recordedAt: time, sourceSessionId: null,
  }
  const profile: Profile = {
    id: crypto.randomUUID(), name: 'Тестовый профиль', timezone: 'UTC', equipment: ['pull-up-bar'], capabilities: [],
    goalReps: 10, initialBaseline: 3, currentCalibrationId: calibration.id, preferences: {},
  }
  const ready: ReadinessCheck = {
    id: crypto.randomUUID(), checkedAt: time, readiness: 'ready', painExerciseIds: [], resolvedPainEventIds: [],
  }
  const pain: ReadinessCheck = {
    id: crypto.randomUUID(), checkedAt: time - 60_000, readiness: 'pain', painExerciseIds: [dipsId], resolvedPainEventIds: [],
  }
  const plan = getInitialPlan(3, 10)
  if (plan.kind !== 'plan') throw new Error('Expected initial workout plan')
  const id = crypto.randomUUID()
  const planSnapshot = buildInitialSnapshot(calibration, plan, id, 'main')
  const session: Records['sessions'][number] = {
    id, profileId: profile.id, openProfileId: profile.id, startedAt: time, localDate: '2027-01-15', timezoneAtStart: 'UTC',
    mode: 'standard', slotId: null, readinessCheckId: ready.id, planSnapshot, status: 'paused', phase: 'rest',
    currentSetId: planSnapshot.sets[1].id, revision: 3, endedAt: null,
    pauseIntervals: [{ startedAt: time, endedAt: null }],
    mainPlanOverridden: false, mainRestOverridden: false, extraMainWork: false,
  }
  const firstSet = planSnapshot.sets[0]
  const log: SetLog = {
    id: firstSet.id, sessionId: id, exerciseId: firstSet.exerciseId, movementStandardId: firstSet.movementStandardId,
    ordinal: firstSet.ordinal, trackingUnit: 'reps', targetReps: 1, targetSeconds: null,
    actualReps: 0, actualSeconds: null, status: 'done', attempted: true, performedAt: time, savedAt: time, formConfirmed: false,
  }
  const seed: Records = {
    profiles: [profile], calibrations: [calibration], readinessChecks: [ready, pain], sessions: [session], setLogs: [log],
    timers: [{ sessionId: id, restStartedAt: time, restEndsAt: time + 120_000, extensionSeconds: 0 }], feedback: [],
  }
  await page.evaluate(async (records) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      // Dexie schema version 1 uses native IndexedDB version 10.
      const request = indexedDB.open('gymbro', 10)
      request.onupgradeneeded = () => {
        const db = request.result
        for (const name of Object.keys(records)) {
          db.createObjectStore(name, { keyPath: name === 'timers' || name === 'feedback' ? 'sessionId' : 'id' })
        }
        const tx = request.transaction!
        const sessions = tx.objectStore('sessions')
        sessions.createIndex('profileId', 'profileId')
        sessions.createIndex('openProfileId', 'openProfileId', { unique: true })
        sessions.createIndex('slotId', 'slotId', { unique: true })
        const logs = tx.objectStore('setLogs')
        logs.createIndex('sessionId', 'sessionId')
        logs.createIndex('[sessionId+exerciseId+ordinal]', ['sessionId', 'exerciseId', 'ordinal'], { unique: true })
        for (const [name, rows] of Object.entries(records)) {
          for (const row of rows) tx.objectStore(name).add(row)
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    db.close()
  }, seed)

  const old = await readDatabase(page)
  expect(old.version).toBe(10)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Тренировка на паузе' })).toBeVisible()
  await expect(marks(page)).toContainText([dips])
  const upgraded = await readDatabase(page)
  expect(upgraded.version).toBe(20)
  expect(upgraded.records).toEqual(old.records)
  await button(page, 'Продолжить тренировку').click()
  await expect(page.getByRole('timer')).toHaveText('2:00')
  expect((await readDatabase(page)).records.setLogs).toEqual([log])
})
