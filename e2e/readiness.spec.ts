import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import type {
  Calibration, Feedback, Profile, ReadinessCheck, Session, SessionStart, SetLog, TimerState,
} from '../src/storage/workoutRepository'
import { exercises } from '../src/catalog'
import { buildInitialSnapshot, getInitialPlan, pullUpId } from '../src/workout/stageA'

const time = Date.UTC(2027, 0, 15, 12)
const dips = 'Отжимания на брусьях'
const pushups = 'Отжимания от пола'
const pullups = 'Подтягивания'
const dipsId = 'parallel_bar_dip'
const pushupsId = 'pushup_floor'
const repositoryModulePath = '/__playwright__/readiness-storage.js'
let repositoryModule: string

test.beforeAll(async () => {
  // Stage A has no start controls for test or manual mode. Use the same repository
  // API in Chromium against the application's IndexedDB.
  const result = await build({
    configFile: false,
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL('../src/storage/workoutRepository.ts', import.meta.url)),
        formats: ['es'],
      },
    },
  })
  const output = Array.isArray(result) ? result[0] : result
  if (!('output' in output)) throw new Error('Expected a browser bundle')
  const entry = output.output.find((item) => item.type === 'chunk' && item.isEntry)
  if (!entry || entry.type !== 'chunk') throw new Error('Browser entry is missing')
  repositoryModule = entry.code
})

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

async function serveRepository(page: Page) {
  await page.route(`**${repositoryModulePath}`, (route) => route.fulfill({
    contentType: 'text/javascript', body: repositoryModule,
  }))
}

async function attemptSingleSetStart(page: Page, mode: 'manual' | 'standard' | 'test', exerciseId: string) {
  const { profiles: [profile], calibrations: [calibration] } = (await readDatabase(page)).records
  const plan = getInitialPlan(calibration.maxReps, profile.goalReps)
  if (plan.kind !== 'plan') throw new Error('Expected initial workout plan')
  const id = crypto.randomUUID()
  const planSnapshot = buildInitialSnapshot(calibration, plan, id, 'main')
  const catalogId = exerciseId === pullUpId ? 'pullup_strict_pronated' : exerciseId
  const movement = exercises.find(({ id }) => id === catalogId)
  if (!movement) throw new Error('Expected an exercise in the catalog')
  const input: SessionStart = {
    id, profileId: profile.id, mode, slotId: null, readinessCheckId: null, startedAt: await page.evaluate(() => Date.now()),
    timezoneAtStart: profile.timezone, localDate: '2027-01-15',
    planSnapshot: {
      ...planSnapshot,
      mainSets: mode === 'manual' ? [] : [plan.sets[0]],
      prescriptionKey: null,
      restSeconds: 0,
      sets: [{
        ...planSnapshot.sets[0], exerciseId, movementStandardId: movement.movementStandardId, restAfter: false,
      }],
    },
  }

  await serveRepository(page)
  return page.evaluate(async ({ path, input }) => {
    const api: typeof import('../src/storage/workoutRepository') = await import(path)
    const repository = new api.WorkoutRepository()
    try {
      const session = await repository.startSession(input)
      return { session }
    } catch (error) {
      if (!(error instanceof api.WorkoutConflictError)) throw error
      return { conflict: error.message }
    } finally {
      repository.close()
    }
  }, { path: repositoryModulePath, input })
}

async function attemptTestContinuation(page: Page, session: Session, action: 'resume' | 'continue') {
  await serveRepository(page)
  return page.evaluate(async ({ path, session, action }) => {
    const api: typeof import('../src/storage/workoutRepository') = await import(path)
    const repository = new api.WorkoutRepository()
    try {
      const now = Date.now()
      if (action === 'resume') {
        await repository.setPaused(session.id, session.revision, false, now)
      } else if (session.phase === 'set' && session.currentSetId) {
        await repository.recordSet({
          sessionId: session.id, expectedRevision: session.revision, setId: session.currentSetId,
          actual: 2, formConfirmed: true,
        }, now)
      } else {
        await repository.enterSet(session.id, session.revision, now)
      }
      return null
    } catch (error) {
      if (!(error instanceof api.WorkoutConflictError)) throw error
      return error.message
    } finally {
      repository.close()
    }
  }, { path: repositoryModulePath, session, action })
}

async function seedExistingTestState(page: Page, records: Partial<Records>) {
  await page.evaluate(async (records) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('gymbro')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(Object.keys(records), 'readwrite')
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
        for (const [store, rows] of Object.entries(records)) {
          for (const row of rows) tx.objectStore(store).put(row)
        }
      })
    } finally {
      db.close()
    }
  }, records)
}

async function openControlTest(page: Page, phase: 'warmup' | 'rest' | 'set') {
  await setup(page)
  const { session } = await attemptSingleSetStart(page, 'test', pullUpId)
  expect(session).toMatchObject({ mode: 'test', phase: 'warmup' })
  if (phase === 'rest') {
    // A one-set control test normally has no rest. Exercise reopening an existing rest snapshot.
    const { sessions: [stored] } = (await readDatabase(page)).records
    await seedExistingTestState(page, {
      sessions: [{ ...stored, phase: 'rest' }],
      timers: [{ sessionId: stored.id, restStartedAt: time, restEndsAt: time + 120_000, extensionSeconds: 0 }],
    })
    await page.clock.setFixedTime(new Date(time + 120_000))
  }
  await page.reload()
  if (phase === 'set') await button(page, 'Разминка выполнена').click()
  if (phase === 'warmup') await expect(button(page, 'Разминка выполнена')).toBeVisible()
  if (phase === 'set') await expect(button(page, 'Подтвердить подход')).toBeVisible()
  if (phase === 'rest') await expect(button(page, 'Можно начинать')).toBeVisible()
}

async function setup(page: Page) {
  await page.goto('/')
  await button(page, 'Настроить профиль').click()
  await button(page, 'Сохранить профиль').click()
}

async function openFirstSet(page: Page, extras = false) {
  await button(page, extras ? 'Начать с дополнениями' : 'Начать').click()
  await button(page, 'Готов').click()
  await button(page, 'Разминка выполнена').click()
  await expect(page.getByRole('heading', { name: extras ? 'Подход 1 из 9' : 'Подход 1 из 5' })).toBeVisible()
}

async function recordFirstSet(page: Page, extras = false) {
  await openFirstSet(page, extras)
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
  await button(page, 'Продолжить тренировку').click()
  await button(page, 'Разминка выполнена').click()
  await page.getByRole('spinbutton').fill('1')
  await button(page, 'Подтвердить подход').click()
  await page.clock.setFixedTime(new Date(time + 120_000))
  await button(page, 'Можно начинать').click()
  await expect(page.getByRole('heading', { name: 'Подход 2 из 5' })).toBeVisible()
  expect((await readDatabase(page)).records.readinessChecks).toEqual(readinessChecks)
})

for (const startsFirst of [true, false]) {
  const order = startsFirst ? 'ready before pain' : 'pain before ready'
  test(`keeps both readiness pages safe with ${order}`, async ({ page, context }) => {
    await setup(page)
    await button(page, 'Начать').click()
    const other = await context.newPage()
    // Disable the activation refresh so the old readiness screen stays open after a regular start.
    await other.addInitScript(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    })
    await other.clock.setFixedTime(new Date(time))
    await other.goto('/')
    await button(other, 'Начать').click()
    await expect(button(other, 'Готов')).toBeVisible()

    if (startsFirst) {
      await button(page, 'Готов').click()
      await expect(button(page, 'Разминка выполнена')).toBeVisible()
      await expect(button(other, 'Готов')).toBeVisible()
    }
    await button(other, 'Есть боль').dblclick()
    await expect(selection(other)).toBeVisible({ timeout: 3_000 })
    await expect(selection(page)).toBeVisible()

    const withPain = (await readDatabase(page)).records
    const drafts = withPain.readinessChecks.filter(({ readiness }) => readiness === 'pain')
    expect(drafts).toMatchObject([{ painExerciseIds: [], resolvedPainEventIds: [] }])
    const [draft] = drafts
    if (startsFirst) {
      expect(withPain.sessions).toMatchObject([{
        id: draft.sessionId, status: 'paused', phase: 'warmup', revision: 1,
        pauseIntervals: [{ startedAt: time, endedAt: null }],
      }])
      expect(withPain.readinessChecks).toHaveLength(2)
      expect(withPain.feedback).toMatchObject([{ sessionId: draft.sessionId, pain: true, painExerciseIds: [] }])
    } else {
      expect(withPain.sessions).toEqual([])
      expect(withPain.readinessChecks).toHaveLength(1)
      const lateStart = await attemptSingleSetStart(page, 'standard', pullUpId)
      expect(lateStart.conflict).toBe('Сначала подтвердите затронутые упражнения')
    }

    // Repeat the same pre-start command after commit, even if a stale tab could still send it.
    await serveRepository(other)
    await other.evaluate(async ({ path, profileId }) => {
      const api: typeof import('../src/storage/workoutRepository') = await import(path)
      const repository = new api.WorkoutRepository()
      try {
        await repository.beginPainDraft(profileId, Date.now())
      } finally {
        repository.close()
      }
    }, { path: repositoryModulePath, profileId: withPain.profiles[0].id })
    expect((await readDatabase(other)).records).toEqual(withPain)

    const selectingPage = startsFirst ? page : other
    const confirmingPage = startsFirst ? other : page
    await selectExercise(selectingPage, pullups)
    await expect(exercise(confirmingPage, pullups)).toBeChecked()
    for (const openPage of [page, other]) {
      await openPage.reload()
      await expect(exercise(openPage, pullups)).toBeChecked()
      for (const name of ['Готов', 'Начать', 'Разминка выполнена', 'Продолжить тренировку', 'Можно начинать']) {
        await expect(button(openPage, name)).toHaveCount(0)
      }
      await expect(openPage.getByRole('spinbutton')).toHaveCount(0)
    }
    expect((await readDatabase(page)).records.setLogs).toEqual([])
    await button(confirmingPage, 'Подтвердить упражнения').click()
    if (startsFirst) {
      await expect(button(selectingPage, 'Сохранить итог')).toBeVisible()
      await button(confirmingPage, 'Сохранить итог').click()
      await confirmingPage.getByRole('link', { name: 'Вернуться на сегодня' }).click()
    } else {
      await expect(marks(selectingPage)).toContainText([pullups])
    }
    await confirmingPage.reload()
    await expect(marks(confirmingPage)).toContainText([pullups])
    await expect(button(confirmingPage, 'Начать')).toHaveCount(0)
    const confirmed = (await readDatabase(confirmingPage)).records
    expect(confirmed.readinessChecks.filter(({ readiness }) => readiness === 'pain')).toEqual([
      { ...draft, painExerciseIds: [pullUpId] },
    ])
    expect(confirmed.setLogs).toEqual([])
  })
}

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

test('synchronizes a pain draft and confirmed restrictions across open workout pages', async ({ page, context }) => {
  await setup(page)
  await recordFirstSet(page)
  const saved = (await readDatabase(page)).records
  const other = await context.newPage()
  // Keep the focus/visibility recovery path inactive while checking synchronization.
  await other.addInitScript(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  })
  await other.clock.setFixedTime(new Date(time + 119_000))
  await other.goto('/')
  await expect(other.getByRole('timer')).toHaveText('0:01')
  await other.clock.setFixedTime(new Date(time + 120_000))
  await expect(button(other, 'Можно начинать')).toBeVisible()

  await button(page, 'Есть боль').click()
  await expect(selection(other)).toBeVisible({ timeout: 3_000 })
  await expect(button(other, 'Можно начинать')).toHaveCount(0)
  await expect(other.getByRole('timer')).toHaveCount(0)
  await expect(other.getByRole('spinbutton')).toHaveCount(0)
  await selectExercise(page, pullups)
  await expect(exercise(other, pullups)).toBeChecked()
  await selectExercise(other, dips)
  await expect(exercise(page, dips)).toBeChecked()
  const draft = (await readDatabase(other)).records
  expect(draft.readinessChecks).toHaveLength(2)
  expect(draft.readinessChecks.find(({ readiness }) => readiness === 'pain')).toMatchObject({
    painExerciseIds: [], draftPainExerciseIds: [pullUpId, dipsId],
  })
  expect(draft.timers).toEqual(saved.timers)
  expect(draft.setLogs).toEqual(saved.setLogs)

  await button(page, 'Подтвердить упражнения').click()
  await expect(button(other, 'Сохранить итог')).toBeVisible()
  await expect(selection(other)).toHaveCount(0)
  await expect(button(other, 'Можно начинать')).toHaveCount(0)
  await expect(other.getByRole('spinbutton')).toHaveCount(0)
  const confirmed = (await readDatabase(other)).records
  expect(confirmed.readinessChecks.find(({ readiness }) => readiness === 'pain')).toMatchObject({
    painExerciseIds: [pullUpId, dipsId],
  })
  expect(confirmed.setLogs).toEqual(saved.setLogs)
  expect(confirmed.timers).toEqual([])
})

async function openOtherSetPage(context: BrowserContext) {
  const other = await context.newPage()
  // Keep the old set on screen even when Playwright switches between tabs.
  await other.addInitScript(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  })
  await other.clock.setFixedTime(new Date(time + 120_000))
  await other.goto('/')
  await expect(other.getByRole('heading', { name: 'Подход 1 из 5' })).toBeVisible()
  return other
}

for (const updatedPhase of ['rest', 'set'] as const) {
  test(`saves pain from an outdated set screen after the same workout is updated to ${updatedPhase}`, async ({ page, context }) => {
    await setup(page)
    await openFirstSet(page)
    const other = await openOtherSetPage(context)

    if (updatedPhase === 'rest') {
      await page.getByRole('spinbutton').fill('2')
      await button(page, 'Подтвердить подход').click()
      await expect(page.getByRole('timer')).toHaveText('2:00')
    } else {
      await button(page, 'Пауза тренировки').click()
      await expect(button(page, 'Продолжить тренировку')).toBeVisible()
    }
    const beforePain = (await readDatabase(page)).records
    const [latest] = beforePain.sessions
    expect(latest).toMatchObject({ status: updatedPhase === 'rest' ? 'active' : 'paused', phase: updatedPhase })
    await expect(other.getByRole('heading', { name: 'Подход 1 из 5' })).toBeVisible()

    await button(other, 'Есть боль').click()
    await expect(selection(other)).toBeVisible({ timeout: 3_000 })
    await expect(selection(page)).toBeVisible()
    const withPain = (await readDatabase(other)).records
    const pauseIntervals = updatedPhase === 'rest'
      ? [{ startedAt: time + 120_000, endedAt: null }]
      : latest.pauseIntervals
    expect(withPain.sessions).toEqual([{ ...latest, status: 'paused', revision: latest.revision + 1, pauseIntervals }])
    expect(withPain.readinessChecks).toHaveLength(beforePain.readinessChecks.length + 1)
    expect(withPain.readinessChecks).toContainEqual(expect.objectContaining({
      readiness: 'pain', sessionId: latest.id, painExerciseIds: [], resolvedPainEventIds: [],
    }))
    expect(withPain.feedback).toMatchObject([{ sessionId: latest.id, pain: true, painExerciseIds: [] }])
    expect(withPain.setLogs).toEqual(beforePain.setLogs)
    if (updatedPhase === 'rest') {
      expect(withPain.setLogs).toMatchObject([{ sessionId: latest.id, ordinal: 1, actualReps: 2 }])
    }
    expect(withPain.timers).toEqual(beforePain.timers)

    await other.reload()
    await expect(selection(other)).toBeVisible()
    await expect(button(other, 'Продолжить тренировку')).toHaveCount(0)
    await expect(button(other, 'Можно начинать')).toHaveCount(0)
    await expect(button(other, 'Подтвердить подход')).toHaveCount(0)
    await expect(other.getByRole('timer')).toHaveCount(0)
    await expect(other.getByRole('spinbutton')).toHaveCount(0)
    expect((await readDatabase(other)).records).toEqual(withPain)
  })
}

test('rejects pain from a previous workout after another workout has started', async ({ page, context }) => {
  await setup(page)
  await openFirstSet(page)
  const other = await openOtherSetPage(context)
  const [original] = (await readDatabase(page)).records.sessions
  await page.getByRole('spinbutton').fill('2')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toHaveText('2:00')

  // Repetitions still need their own revision/idempotency checks.
  await other.getByRole('spinbutton').fill('3')
  await button(other, 'Подтвердить подход').click()
  await expect(other.getByRole('alert')).toContainText('Подход уже сохранён с другими данными')
  expect((await readDatabase(page)).records.setLogs).toMatchObject([{ sessionId: original.id, actualReps: 2 }])

  await button(page, 'Завершить досрочно').click()
  await button(page, 'Сохранить итог').click()
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await openFirstSet(page)
  const current = (await readDatabase(page)).records
  const replacement = current.sessions.find(({ id }) => id !== original.id)
  expect(replacement).toMatchObject({ status: 'active', phase: 'set' })
  await expect(other.getByRole('heading', { name: 'Подход 1 из 5' })).toBeVisible()

  await button(other, 'Есть боль').click()
  await expect(other.getByRole('alert')).toContainText('Проверьте текущее состояние тренировки')
  await expect(selection(other)).toHaveCount(0)
  expect((await readDatabase(other)).records).toEqual(current)
  await page.getByRole('spinbutton').fill('1')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toHaveText('2:00')
  expect((await readDatabase(page)).records.setLogs).toEqual(expect.arrayContaining([
    expect.objectContaining({ sessionId: original.id, actualReps: 2 }),
    expect.objectContaining({ sessionId: replacement?.id, actualReps: 1 }),
  ]))
})

test('blocks a pull-up control test while a dip restriction is active', async ({ page }) => {
  await setup(page)
  await button(page, 'Начать').click()
  await button(page, 'Есть боль').click()
  await selectExercise(page, dips)
  await button(page, 'Подтвердить упражнения').click()
  await expect(marks(page)).toContainText([dips])
  const restricted = (await readDatabase(page)).records

  const result = await attemptSingleSetStart(page, 'test', pullUpId)
  expect(result.conflict).toBe('Контрольный тест недоступен при активной отметке боли')
  expect((await readDatabase(page)).records).toEqual(restricted)

  await marks(page).getByRole('button', { name: 'Снять отметку' }).click()
  await marks(page).getByRole('button', { name: 'Подтвердить отсутствие боли' }).click()
  await expect(marks(page)).toHaveCount(0)
  const allowed = await attemptSingleSetStart(page, 'test', pullUpId)
  expect(allowed.session).toMatchObject({ mode: 'test', phase: 'warmup' })
})

for (const phase of ['warmup', 'rest', 'set'] as const) {
  test(`keeps an open control test blocked in ${phase} until pain is explicitly resolved`, async ({ page, context }) => {
    await openControlTest(page, phase)
    const before = (await readDatabase(page)).records
    const other = await context.newPage()
    await other.addInitScript(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    })
    await other.clock.setFixedTime(new Date(time + 120_000))
    await other.goto('/')
    const nextAction = phase === 'warmup' ? 'Разминка выполнена' : phase === 'rest' ? 'Можно начинать' : 'Подтвердить подход'
    await expect(button(other, nextAction)).toBeVisible()

    await button(page, 'Есть боль').click()
    await expect(selection(other)).toBeVisible()
    await selectExercise(page, dips)
    await button(page, 'Подтвердить упражнения').click()
    await expect(marks(other)).toContainText([dips])
    await expect(button(other, 'Продолжить тренировку')).toHaveCount(0)

    await page.reload()
    await expect(marks(page)).toContainText([dips])
    for (const openPage of [page, other]) {
      await expect(button(openPage, 'Продолжить тренировку')).toHaveCount(0)
      await expect(button(openPage, nextAction)).toHaveCount(0)
      await expect(openPage.getByRole('timer')).toHaveCount(0)
      await expect(openPage.getByRole('spinbutton')).toHaveCount(0)
    }
    const blocked = (await readDatabase(page)).records
    expect(blocked.sessions).toMatchObject([{ status: 'paused', phase, currentSetId: before.sessions[0].currentSetId }])
    expect(blocked.timers).toEqual(before.timers)
    expect(blocked.setLogs).toEqual(before.setLogs)
    expect(await attemptTestContinuation(other, blocked.sessions[0], 'resume'))
      .toBe('Контрольный тест недоступен при активной отметке боли')
    expect((await readDatabase(other)).records).toEqual(blocked)

    await button(page, 'Завершить досрочно').click()
    await expect(button(page, 'Сохранить итог')).toBeEnabled()
    await expect(button(page, 'Продолжить тренировку')).toHaveCount(0)
    await button(page, 'Вернуться к ограничениям').click()
    await marks(page).getByRole('button', { name: 'Снять отметку' }).click()
    await expect(button(other, 'Продолжить тренировку')).toHaveCount(0)
    await marks(page).getByRole('button', { name: 'Подтвердить отсутствие боли' }).click()
    await expect(button(other, 'Продолжить тренировку')).toBeVisible()
    await button(other, 'Продолжить тренировку').click()
    if (phase !== 'set') await button(other, nextAction).click()
    await other.getByRole('spinbutton').fill('2')
    await button(other, 'Подтвердить подход').click()
    await button(other, 'Сохранить итог').click()
    const result = (await readDatabase(other)).records
    expect(result.setLogs).toMatchObject([{ sessionId: before.sessions[0].id, exerciseId: pullUpId, actualReps: 2 }])
    expect(result.sessions).toMatchObject([{ status: 'completed', phase: 'summary' }])
    expect(result.timers).toEqual([])
  })

  test(`rejects direct continuation of an already active control test in ${phase} with pain`, async ({ page }) => {
    await openControlTest(page, phase)
    // An older writer could have resumed while this restriction was active.
    await seedExistingTestState(page, { readinessChecks: [{
      id: crypto.randomUUID(), checkedAt: time, readiness: 'pain', painExerciseIds: [dipsId], resolvedPainEventIds: [],
    }] })
    const before = (await readDatabase(page)).records
    expect(before.sessions).toMatchObject([{ status: 'active', phase }])
    expect(await attemptTestContinuation(page, before.sessions[0], 'continue'))
      .toBe('Контрольный тест недоступен при активной отметке боли')
    expect((await readDatabase(page)).records).toEqual(before)
  })
}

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
  expect(await attemptSingleSetStart(page, 'manual', dipsId)).toHaveProperty('conflict')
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
  expect(await attemptSingleSetStart(page, 'manual', pullUpId)).toHaveProperty('conflict')
  const allowed = await attemptSingleSetStart(page, 'manual', dipsId)
  expect(allowed.session).toMatchObject({ mode: 'manual', phase: 'set' })
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Подход 1 из 1' })).toBeVisible()
  await expect(page.locator('#current-exercise')).toHaveText(dips)
  await page.getByRole('spinbutton').fill('1')
  await button(page, 'Подтвердить подход').click()
  await button(page, 'Сохранить итог').click()
  await expect(page.getByRole('list', { name: 'Результаты подходов' })).toContainText(dips)
  const dipLogs = (await readDatabase(page)).records.setLogs.filter(({ sessionId }) => sessionId === allowed.session?.id)
  expect(dipLogs).toMatchObject([{ exerciseId: dipsId, actualReps: 1, attempted: true }])
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()

  await page.reload()
  await expect(marks(page)).toHaveCount(1)
  await expect(button(page, 'Начать')).toHaveCount(0)
  await marks(page).getByRole('button', { name: 'Снять отметку' }).click()
  await marks(page).getByRole('button', { name: 'Подтвердить отсутствие боли' }).click()
  await expect(button(page, 'Начать')).toBeVisible()
  await page.goto(resultUrl)
  await expect(page.getByText('Подтверждённые подходы: 1 из 5')).toBeVisible()
  const finalLogs = (await readDatabase(page)).records.setLogs
  expect(finalLogs.filter(({ sessionId }) => sessionId === original.sessions[0].id)).toEqual(original.setLogs)
  expect(finalLogs).toHaveLength(2)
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
