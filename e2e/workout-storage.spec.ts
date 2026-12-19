import { expect, test, type Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import type { SessionStart } from '../src/storage/workoutRepository'
import { buildInitialSnapshot } from '../src/workout/stageA'

const modulePath = '/__playwright__/workout-storage.js'
let browserModule: string

test.beforeAll(async () => {
  // The production preview server serves the app. Bundle the repository separately
  // so browser tests can call its public API without exposing hooks in the app.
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
  browserModule = entry.code
})

async function openHarness(page: Page) {
  await page.route(`**${modulePath}`, (route) => route.fulfill({
    contentType: 'text/javascript',
    body: browserModule,
  }))
  await page.route('**/__playwright__/storage.html', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Workout storage tests</title>',
  }))
  await page.goto('/__playwright__/storage.html')
}

const sample = {
  name: 'storage-test',
  time: 1_800_000_000_000,
}

test('commits profile, workout and zero-rep attempt and reopens a consistent snapshot', async ({ page }) => {
  await openHarness(page)
  const ids = await page.evaluate(async ({ modulePath, name, time }) => {
    const api: typeof import('../src/storage/workoutRepository') = await import(modulePath)
    const repository = new api.WorkoutRepository(name)
    const id = () => crypto.randomUUID()
    const calibration = {
      id: id(), source: 'initial' as const, maxReps: 4, movementStandardId: 'sample-standard',
      recordedAt: time, sourceSessionId: null,
    }
    const profile = {
      id: id(), name: 'Тестовый профиль', timezone: 'Etc/UTC', equipment: [], capabilities: [],
      goalReps: 8, initialBaseline: 4, currentCalibrationId: calibration.id, preferences: {},
    }
    await repository.saveProfile(profile, calibration)
    const set = {
      id: id(), ordinal: 1, exerciseId: 'sample-exercise', movementStandardId: 'sample-standard',
      trackingUnit: 'reps' as const, targetReps: 2, targetSeconds: null, restAfter: true,
    }
    const session = await repository.startSession({
      id: id(), profileId: profile.id, startedAt: time, localDate: '2027-01-15', timezoneAtStart: profile.timezone,
      mode: 'quick', slotId: null, readinessCheckId: null,
      planSnapshot: {
        catalogVersion: 'test', algorithmVersion: 'test', prescriptionKey: null, calibration,
        mainSets: [2, 2], restSeconds: 120, sets: [set, { ...set, id: id(), ordinal: 2 }],
      },
    })
    const working = await repository.enterSet(session.id, session.revision, time)
    const command = {
      sessionId: working.id, setId: set.id, expectedRevision: working.revision, actual: 0, formConfirmed: false,
    }
    await repository.recordSet(command, time)
    await repository.recordSet(command, time + 30_000)
    repository.close()
    return { profileId: profile.id, sessionId: session.id }
  }, { modulePath, ...sample })

  await page.reload()
  const reopened = await page.evaluate(async ({ modulePath, name, sessionId }) => {
    const api: typeof import('../src/storage/workoutRepository') = await import(modulePath)
    const repository = new api.WorkoutRepository(name)
    await repository.open()
    const result = { profile: await repository.getProfile(), workout: await repository.readSession(sessionId) }
    const finalized = await repository.finalizeSession({
      sessionId, expectedRevision: result.workout!.session.revision, status: 'completed', endedAt: 1_800_000_180_000,
    })
    const repeated = await repository.finalizeSession({
      sessionId, expectedRevision: 0, status: 'abandoned', endedAt: 1_800_000_240_000,
    })
    const open = await repository.getOpenSession(result.profile!.id)
    repository.close()
    return { ...result, finalized, repeated, open: open ?? null }
  }, { modulePath, ...sample, ...ids })

  expect(reopened.profile).toMatchObject({ id: ids.profileId, initialBaseline: 4 })
  expect(reopened.workout?.session.phase).toBe('rest')
  expect(reopened.workout?.sets).toHaveLength(1)
  expect(reopened.workout?.sets[0]).toMatchObject({ actualReps: 0, attempted: true, savedAt: sample.time })
  expect(reopened.workout?.timer).toMatchObject({ restStartedAt: sample.time, restEndsAt: sample.time + 120_000 })
  expect(reopened.finalized.status).toBe('partial')
  expect(reopened.repeated).toEqual(reopened.finalized)
  expect(reopened.open).toBeNull()
})

const modes = ['standard', 'quick', 'test', 'manual'] as const satisfies readonly SessionStart['mode'][]
const startScenarios = [
  { scenario: 'set id' },
  { scenario: 'exercise and ordinal' },
  { scenario: 'calibration snapshot' },
  { scenario: 'write failure' },
  { scenario: 'set id from a completed workout' },
  ...modes.map((mode) => ({ scenario: 'empty plan', mode } as const)),
] as const

for (const testCase of startScenarios) {
  const { scenario } = testCase
  const mode = 'mode' in testCase ? testCase.mode : 'manual'
  const label = scenario === 'empty plan' ? `${scenario} in ${mode} mode` : scenario
  test(`handles ${label} at workout start without leaving partial data`, async ({ page }) => {
    await openHarness(page)
    const result = await page.evaluate(async ({ modulePath, name, time, scenario, mode }) => {
      const api: typeof import('../src/storage/workoutRepository') = await import(modulePath)
      const first = new api.WorkoutRepository(name)
      const second = new api.WorkoutRepository(name)
      const id = () => crypto.randomUUID()
      const getError = async (operation: Promise<unknown>) => {
        try {
          await operation
          return null
        } catch (error) {
          const { name, message } = error as Error
          return { name, message }
        }
      }
      const calibration = {
        id: id(), source: 'initial' as const, maxReps: 4, movementStandardId: 'sample-standard',
        recordedAt: time, sourceSessionId: null,
      }
      const profile = {
        id: id(), name: 'Тестовый профиль', timezone: 'Etc/UTC', equipment: [], capabilities: [],
        goalReps: 8, initialBaseline: 4, currentCalibrationId: calibration.id, preferences: {},
      }
      await first.saveProfile(profile, calibration)
      const readiness = {
        id: id(), readiness: 'ready' as const, checkedAt: time, painExerciseIds: [], resolvedPainEventIds: [],
      }
      const set = {
        id: id(), ordinal: 1, exerciseId: 'sample-exercise', movementStandardId: 'sample-standard',
        trackingUnit: 'reps' as const, targetReps: 2, targetSeconds: null, restAfter: false,
      }
      const nextSet = { ...set, id: id(), ordinal: 2 }
      const input = {
        id: id(), profileId: profile.id, startedAt: time, localDate: '2027-01-15', timezoneAtStart: profile.timezone,
        mode: 'manual' as const, slotId: null, readinessCheckId: readiness.id,
        planSnapshot: {
          catalogVersion: 'test', algorithmVersion: 'test', prescriptionKey: null, calibration,
          mainSets: [], restSeconds: 0, sets: [set, nextSet],
        },
      }
      const invalidPlan = { ...input.planSnapshot }
      if (scenario === 'set id') invalidPlan.sets = [set, { ...nextSet, id: set.id }]
      if (scenario === 'exercise and ordinal') invalidPlan.sets = [set, { ...nextSet, ordinal: set.ordinal }]
      if (scenario === 'calibration snapshot') invalidPlan.calibration = { ...calibration, maxReps: 5 }
      if (scenario === 'empty plan') invalidPlan.sets = []

      let completedSessionId: string | undefined
      if (scenario === 'set id from a completed workout') {
        const loggedSet = { ...set, id: id() }
        const completedSession = await first.startSession({
          ...input,
          id: id(),
          startedAt: time - 60_000,
          readinessCheckId: null,
          planSnapshot: { ...input.planSnapshot, sets: [loggedSet] },
        })
        await first.recordSet({
          sessionId: completedSession.id, setId: loggedSet.id,
          expectedRevision: completedSession.revision, actual: 2, formConfirmed: true,
        }, time - 30_000)
        await first.finalizeSession({
          sessionId: completedSession.id, expectedRevision: completedSession.revision + 1,
          status: 'completed', endedAt: time - 1,
        })
        completedSessionId = completedSession.id
        invalidPlan.sets = [set, { ...nextSet, id: loggedSet.id }]
      }

      let writeAborted = false
      let readableProfileId: string | undefined
      let startError: Awaited<ReturnType<typeof getError>>
      if (scenario === 'write failure') {
        const originalAdd = IDBObjectStore.prototype.add
        IDBObjectStore.prototype.add = function (...args: Parameters<IDBObjectStore['add']>) {
          const request = originalAdd.apply(this, args)
          if (this.name === 'sessions') {
            this.transaction.abort()
            writeAborted = true
          }
          return request
        }
        try {
          await second.open()
          readableProfileId = (await second.getProfile())?.id
          startError = await getError(first.startSession(input, readiness))
        } finally {
          IDBObjectStore.prototype.add = originalAdd
        }
      } else {
        startError = await getError(first.startSession({ ...input, mode, planSnapshot: invalidPlan }, readiness))
      }

      const rejectedSession = await first.readSession(input.id)
      const openAfterRejection = await first.getOpenSession(profile.id)
      const completed = completedSessionId ? await first.readSession(completedSessionId) : undefined
      // A start referencing the readiness key alone must fail if that record was never committed.
      const readinessError = await getError(first.startSession(input))
      const active = await first.startSession(input, readiness)
      const paused = await first.setPaused(active.id, active.revision, true, time)
      const openError = await getError(second.startSession({ ...input, id: id() }))
      const resumed = await first.setPaused(paused.id, paused.revision, false, time)
      await first.recordSet({
        sessionId: active.id, setId: set.id, expectedRevision: resumed.revision, actual: 2, formConfirmed: true,
      }, time)
      await second.recordSet({
        sessionId: active.id, setId: nextSet.id, expectedRevision: resumed.revision + 1, actual: 2, formConfirmed: true,
      }, time)
      const snapshot = await first.readSession(active.id)
      first.close()
      second.close()
      return {
        startError, writeAborted, profileReadable: readableProfileId === profile.id,
        rejectedSession: rejectedSession ?? null, openAfterRejection: openAfterRejection ?? null,
        completed, readinessError, openError, snapshot, revision: resumed.revision,
      }
    }, { modulePath, ...sample, scenario, mode })

    if (scenario === 'write failure') {
      expect(result.profileReadable).toBe(true)
      expect(result.writeAborted).toBe(true)
      expect(result.startError).toBeTruthy()
    } else {
      expect(result.startError?.name).toBe('WorkoutConflictError')
    }
    if (scenario === 'set id from a completed workout') {
      expect(result.startError?.message).toBe('План содержит подход, уже сохранённый в другой тренировке')
      expect(result.completed?.session.status).toBe('completed')
      expect(result.completed?.sets).toHaveLength(1)
      expect(result.completed?.sets[0]).toMatchObject({ actualReps: 2, status: 'done' })
    }
    if (scenario === 'empty plan') {
      expect(result.startError?.message).toBe('План тренировки не содержит подходов')
    }
    expect(result.rejectedSession).toBeNull()
    expect(result.openAfterRejection).toBeNull()
    expect(result.readinessError).toMatchObject({
      name: 'WorkoutConflictError', message: 'Отметка самочувствия не найдена',
    })
    expect(result.openError?.name).toBe('ConstraintError')
    expect(result.snapshot?.sets).toHaveLength(2)
    expect(result.snapshot?.session).toMatchObject({ phase: 'feedback', revision: result.revision + 2 })
  })
}

test('reports blocked IndexedDB on Today and recovers after retry', async ({ page }) => {
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open
    IDBFactory.prototype.open = function () {
      throw new DOMException('Storage is blocked', 'SecurityError')
    }
    window.addEventListener('storage-test-restore', () => { IDBFactory.prototype.open = open }, { once: true })
  })
  await page.goto('/')
  await expect(page.getByRole('alert')).toContainText('Не удалось открыть локальное хранилище')
  await expect(page.getByRole('button', { name: 'Начать', exact: true })).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('storage-test-restore')))
  await page.getByRole('button', { name: 'Повторить' }).click()
  await expect(page.getByText('План тренировки пока недоступен.')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('a stale start cannot bypass recovery for any pull mode after a late save', async ({ page }) => {
  await openHarness(page)
  const result = await page.evaluate(async ({ modulePath, time }) => {
    const api: typeof import('../src/storage/workoutRepository') = await import(modulePath)
    const repository = new api.WorkoutRepository('recovery')
    const calibration = {
      id: 'one', source: 'initial' as const, maxReps: 3, movementStandardId: 'pull-up-standard',
      recordedAt: time, sourceSessionId: null,
    }
    await repository.saveProfile({
      id: 'profile', name: 'Test', timezone: 'UTC', equipment: [], capabilities: [],
      goalReps: 10, initialBaseline: 3, currentCalibrationId: calibration.id, preferences: {},
    }, calibration)
    const input = (mode: SessionStart['mode'], startedAt: number): SessionStart => {
      const id = crypto.randomUUID()
      const mainSets = Array<number>(mode === 'standard' ? 5 : 2).fill(1)
      return {
        id, mode, startedAt, profileId: 'profile', localDate: '2027-01-15', timezoneAtStart: 'UTC',
        slotId: null, readinessCheckId: null,
        planSnapshot: {
          catalogVersion: 'test', algorithmVersion: 'test', prescriptionKey: null, calibration, mainSets,
          restSeconds: 120, sets: mainSets.map((targetReps, i) => ({
            id: crypto.randomUUID(), ordinal: i + 1, exerciseId: 'pullup_strict_pronated',
            movementStandardId: calibration.movementStandardId, restAfter: i < mainSets.length - 1,
            trackingUnit: 'reps', targetReps, targetSeconds: null,
          })),
        },
      }
    }
    const session = await repository.startSession(input('manual', time))
    await repository.recordSet({
      sessionId: session.id, setId: session.currentSetId!, expectedRevision: session.revision,
      actual: 0, formConfirmed: false, performedAt: time,
    }, time + 60_000)
    await repository.finalizeSession({
      sessionId: session.id, expectedRevision: session.revision + 1, status: 'partial', endedAt: time + 3600_000,
    })
    const boundary = time + 48 * 3600_000
    const errors = []
    for (const mode of ['standard', 'quick', 'test', 'manual'] as const) {
      try {
        await repository.startSession(input(mode, boundary - 1))
      } catch (error) {
        errors.push((error as Error).message)
      }
    }
    const next = await repository.startSession(input('quick', boundary))
    repository.close()
    return { errors, next: next.mode }
  }, { modulePath, time: sample.time })
  expect(result.errors).toEqual(Array(4).fill('После последней попытки тяги нужно выдержать 48 часов'))
  expect(result.next).toBe('quick')
})

test('five strict singles, replayed completion and edits derive one campaign balance', async ({ page }) => {
  const click = async (...names: string[]) => {
    for (const name of names) await page.getByRole('button', { name, exact: true }).click()
  }
  await openHarness(page)
  await page.clock.setFixedTime(sample.time)
  await page.goto('/')
  await click('Настроить профиль')
  await page.getByLabel(/Текущий максимум/).fill('3')
  await click('Сохранить профиль', 'Начать', 'Готов', 'Разминка выполнена')
  for (let i = 0; i < 5; i++) {
    if (i) {
      await expect(page.getByRole('timer')).toBeVisible()
      await page.clock.setFixedTime(sample.time + i * 120_000)
      await click('Можно начинать')
    }
    await page.getByRole('spinbutton').fill('1')
    await page.getByLabel('Подтверждаю технику подтягиваний').check()
    await click('Подтвердить подход')
  }
  await click('Сохранить итог')
  await expect(page.getByText('Лучший подход на турнике: 1')).toBeVisible()
  await expect(page.getByText('Всего повторений: 5')).toBeVisible()
  const reward = (xp: number) => page.getByText('За тренировку начислено ' + xp + ' XP.')
  await expect(reward(100)).toBeVisible()
  const url = page.url()
  const replay = await page.evaluate(async modulePath => {
    const api: typeof import('../src/storage/workoutRepository') = await import(modulePath)
    const repository = new api.WorkoutRepository()
    try {
      const sessionId = location.pathname.split('/').pop()!
      const before = await repository.readSummary(sessionId)
      const repeated = await repository.finalizeSession({
        sessionId, expectedRevision: 0, status: 'abandoned', endedAt: Date.now() + 1000,
      })
      return { before, repeated, after: await repository.readSummary(sessionId) }
    } finally { repository.close() }
  }, modulePath)
  expect(replay.repeated).toEqual(replay.before?.session)
  expect(replay.after).toEqual(replay.before)
  await page.reload()
  await expect(reward(100)).toBeVisible()
  const progress = async (xp: number, volume: number, best: number, five: boolean, ten: boolean) => {
    await page.goto('/progress')
    await expect(page.getByText('Уровень 1 · ' + xp + ' XP', { exact: true })).toBeVisible()
    await expect(page.getByText('Всего подтягиваний: ' + volume, { exact: true })).toBeVisible()
    await expect(page.getByText('Рекорд за один подход с подтверждённой техникой: ' + best)).toBeVisible()
    await expect(page.getByRole('list', { name: 'История тренировок' }).getByRole('link')).toHaveCount(1)
    for (const [threshold, earned] of [[5, five], [10, ten]] as const) {
      const row = page.getByRole('listitem').filter({ hasText: threshold + ' строгих подтягиваний за подход' })
      await expect(row.locator('strong')).toHaveText(earned ? 'Получено' : 'Пока закрыто')
    }
    await page.goto(url)
  }
  await progress(100, 5, 1, false, false)
  for (const reps of [10, 5, 0]) {
    await click('Исправить запись')
    await page.getByRole('spinbutton').first().fill(String(reps))
    await click('Проверить запись', 'Подтвердить сохранение')
    const xp = reps ? 100 : 20
    await expect(page.getByText('Всего повторений: ' + (reps + 4))).toBeVisible()
    await expect(reward(xp)).toBeVisible()
    await progress(xp, reps + 4, reps || 1, reps >= 5, reps >= 10)
  }
  await click('Удалить тренировку', 'Подтвердить удаление')
  await expect(page.getByText('Уровень 1 · 0 XP')).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: 'Первая сохранённая тренировка' }))
    .toContainText('Пока закрыто')
})

for (const replacement of ['reset', 'same IDs', 'other profile']) {
  test('rejects delayed workout and profile writes after ' + replacement, async ({ page, context }) => {
    await openHarness(page)
    const other = await context.newPage()
    await openHarness(other)
    const calibration = {
      id: crypto.randomUUID(), source: 'initial' as const, maxReps: 4, movementStandardId: 'pull-up-standard',
      recordedAt: sample.time, sourceSessionId: null,
    }
    const sessionId = crypto.randomUUID()
    const planSnapshot = buildInitialSnapshot(calibration, {
      kind: 'plan', sets: [2, 2, 2, 2, 2], restSeconds: 120,
    }, sessionId, 'quick')
    const profileId = await page.evaluate(async ({ modulePath, time, sessionId, planSnapshot }) => {
      const api: typeof import('../src/storage/workoutRepository') = await import(modulePath)
      const db = new api.WorkoutRepository('replacement')
      const { calibration, sets: [set] } = planSnapshot
      const profile = {
        id: crypto.randomUUID(), name: 'Профиль', timezone: 'UTC', equipment: ['pull-up-bar'], capabilities: [],
        goalReps: 10, initialBaseline: calibration.maxReps, currentCalibrationId: calibration.id, preferences: {},
      }
      await db.saveProfile(profile, calibration)
      await db.startSession({
        id: sessionId, mode: 'quick', profileId: profile.id, slotId: null, readinessCheckId: null,
        startedAt: time, localDate: new Date(time).toISOString().slice(0, 10), timezoneAtStart: 'UTC',
        planSnapshot,
      })
      const token = db.getWriteToken(profile.id)
      const current = await db.enterSet(sessionId, 0, time, token)
      Object.assign(window, {
        delayed: async () => {
          const before = await db.readBackupData()
          const errors = []
          for (const command of [
            () => db.recordSet({ sessionId, expectedRevision: current.revision, setId: set.id, actual: 2, formConfirmed: true }, time, token),
            () => db.saveProfile(profile, calibration),
            () => db.beginPainDraft(profile.id, time),
          ]) {
            try { await command() } catch (error) { errors.push((error as Error).message) }
          }
          return { errors, before, after: await db.readBackupData() }
        },
      })
      window.dispatchEvent(new PageTransitionEvent('pagehide'))
      return profile.id
    }, { modulePath, time: sample.time, sessionId, planSnapshot })
    const { buildBackup } = await import('../src/storage/backup')
    const records = await other.evaluate(async modulePath => {
      const api: typeof import('../src/storage/workoutRepository') = await import(modulePath)
      return new api.WorkoutRepository('replacement').readBackupData()
    }, modulePath)
    if (replacement === 'other profile') {
      records.profiles[0].id = crypto.randomUUID()
      records.sessions = []
    }
    const backup = replacement === 'reset' ? null : buildBackup(records)
    await other.evaluate(async ({ modulePath, backup, profileId }) => {
      const api: typeof import('../src/storage/workoutRepository') = await import(modulePath)
      const repository = new api.WorkoutRepository('replacement')
      await repository.open()
      await repository.replaceData(backup, profileId)
    }, { modulePath, backup, profileId })
    const result = await page.evaluate(() => (window as Window & typeof globalThis & {
      delayed: () => Promise<{ errors: string[]; before: unknown; after: unknown }>
    }).delayed())
    expect(result.errors).toEqual(Array(3).fill('Данные заменены. Обновите страницу'))
    expect(result.after).toEqual(result.before)
    expect(result.after).toMatchObject({
      profiles: backup?.profiles ?? [], sessions: replacement === 'same IDs' ?
        [expect.objectContaining({ id: records.sessions[0].id, status: 'paused' })] : [],
    })
  })
}
