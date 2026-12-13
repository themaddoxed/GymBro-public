import { expect, test, type Page } from '@playwright/test'
import type { Session, SetLog, TimerState } from '../src/storage/workoutRepository'

const startedAt = Date.UTC(2027, 0, 15, 12)
const restMs = 120_000
const thirdSaveAt = startedAt + 2 * restMs
const retryAt = thirdSaveAt + 30_000

const thirdSet = (page: Page) => page.getByRole('heading', { name: 'Подход 3 из 5', exact: true })
const input = (page: Page) => page.getByRole('spinbutton', { name: 'Выполнено повторений' })
const confirm = (page: Page) => page.getByRole('button', { name: 'Подтвердить подход', exact: true })
const ready = (page: Page) => page.getByRole('button', { name: 'Можно начинать', exact: true })

async function readWorkout(page: Page) {
  return page.evaluate(async () => {
    const result = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const database = await result(indexedDB.open('gymbro'))
    try {
      const tx = database.transaction(['sessions', 'setLogs', 'timers'], 'readonly')
      const [sessions, sets, timers] = await Promise.all([
        result<Session[]>(tx.objectStore('sessions').getAll()),
        result<SetLog[]>(tx.objectStore('setLogs').getAll()),
        result<TimerState[]>(tx.objectStore('timers').getAll()),
      ])
      return { sessions, sets: sets.sort((a, b) => a.ordinal - b.ordinal), timers }
    } finally {
      database.close()
    }
  })
}

type WorkoutSnapshot = Awaited<ReturnType<typeof readWorkout>>

async function openThirdSet(page: Page) {
  await page.clock.setFixedTime(new Date(startedAt))
  await page.goto('/')
  for (const name of ['Настроить профиль', 'Сохранить профиль', 'Начать', 'Готов', 'Разминка выполнена']) {
    await page.getByRole('button', { name, exact: true }).click()
  }
  for (const ordinal of [1, 2]) {
    await expect(page.getByRole('heading', { name: `Подход ${ordinal} из 5`, exact: true })).toBeVisible()
    await input(page).fill('1')
    await confirm(page).click()
    await expect(page.getByRole('timer')).toHaveText('2:00')
    await page.clock.setFixedTime(new Date(startedAt + ordinal * restMs))
    await ready(page).click()
  }
  await expect(thirdSet(page)).toBeVisible()
  const before = await readWorkout(page)
  const [session] = before.sessions
  expect(before.sessions).toMatchObject([{ phase: 'set', currentSetId: session.planSnapshot.sets[2].id }])
  expect(before.sets).toMatchObject(session.planSnapshot.sets.slice(0, 2).map(({ id, ordinal }) => ({
    id, ordinal, actualReps: 1, status: 'done',
  })))
  expect(before.timers).toEqual([])
  return before
}

function expectThirdSaved(before: WorkoutSnapshot, saved: WorkoutSnapshot, savedAt: number) {
  const [session] = before.sessions
  const [, , third, fourth] = session.planSnapshot.sets
  expect(saved.sessions).toEqual([{ ...session, phase: 'rest', currentSetId: fourth.id, revision: session.revision + 1 }])
  expect(saved.sets).toHaveLength(3)
  expect(saved.sets.slice(0, 2)).toEqual(before.sets)
  expect(saved.sets[2]).toMatchObject({
    id: third.id, ordinal: 3, sessionId: session.id, actualReps: 2, attempted: true, status: 'done', savedAt,
  })
  expect(saved.timers).toEqual([{
    sessionId: session.id, restStartedAt: savedAt,
    restEndsAt: savedAt + session.planSnapshot.restSeconds * 1000, extensionSeconds: 0,
  }])
}

async function interceptRestWrite(page: Page, outcome: 'abort' | 'close' | 'lose-response', before: WorkoutSnapshot) {
  const [session] = before.sessions
  const [, , third, fourth] = session.planSnapshot.sets
  const writes: Record<string, { key: string; fields: Record<string, unknown> }> = {
    setLogs: {
      key: third.id,
      fields: { id: third.id, ordinal: 3, sessionId: session.id, actualReps: 2, attempted: true,
        status: 'done', savedAt: thirdSaveAt },
    },
    sessions: {
      key: session.id,
      fields: { id: session.id, phase: 'rest', currentSetId: fourth.id, revision: session.revision + 1 },
    },
    timers: {
      key: session.id,
      fields: { sessionId: session.id, restStartedAt: thirdSaveAt,
        restEndsAt: thirdSaveAt + session.planSnapshot.restSeconds * 1000, extensionSeconds: 0 },
    },
  }

  await page.evaluate(({ outcome, writes, sessionId }) => {
    const { add, put } = IDBObjectStore.prototype
    const marker = document.documentElement.dataset
    const applied = new Map<string, IDBTransaction>()

    function restoreWriteMethods() {
      IDBObjectStore.prototype.add = add
      IDBObjectStore.prototype.put = put
    }

    // A pending native request keeps its transaction alive across browser tasks.
    function keepActive(store: IDBObjectStore, waiting: () => boolean) {
      store.get(sessionId).onsuccess = () => {
        if (waiting()) keepActive(store, waiting)
      }
    }

    function observe(store: IDBObjectStore, request: IDBRequest<IDBValidKey>, value: Record<string, unknown>) {
      const expected = writes[store.name]
      const tx = request.transaction
      if (!expected || !tx || tx.mode !== 'readwrite' || tx.db.name !== 'gymbro' ||
          !Object.entries(expected.fields).every(([field, expectedValue]) => value[field] === expectedValue)) return

      if (outcome === 'lose-response') {
        if (store.name !== 'timers') return
        restoreWriteMethods()
        marker.setSaveSession = sessionId
        tx.addEventListener('complete', () => { marker.setSave = 'committed' }, { once: true })
        return
      }

      request.addEventListener('success', () => {
        if (request.result !== expected.key) return
        applied.set(store.name, tx)
        if (applied.size !== Object.keys(writes).length) return

        restoreWriteMethods()
        if ([...applied.values()].some((writeTx) => writeTx !== tx)) {
          marker.atomicSetSave = 'split'
          return
        }
        marker.atomicSetSave = 'succeeded'

        if (outcome === 'abort') {
          tx.addEventListener('abort', () => { marker.setSave = 'aborted' }, { once: true })
          marker.setSave = 'pending'
          keepActive(tx.objectStore('timers'), () => {
            if (marker.setSave !== 'abort') return true
            tx.abort()
            return false
          })
        } else {
          // Queue a lock behind the save so the app's snapshot read waits until the page closes.
          const barrier = tx.db.transaction('timers', 'readwrite')
          keepActive(barrier.objectStore('timers'), () => true)
          tx.addEventListener('complete', () => { marker.setSave = 'committed' }, { once: true })
        }
      }, { once: true })
    }

    IDBObjectStore.prototype.add = function (...args: Parameters<IDBObjectStore['add']>) {
      const request = add.apply(this, args)
      observe(this, request, args[0])
      return request
    }
    IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
      const request = put.apply(this, args)
      observe(this, request, args[0])
      return request
    }
  }, { outcome, writes, sessionId: session.id })
}

async function installLostSnapshotResponse(page: Page) {
  // Dexie binds the native transaction method when it opens the database.
  await page.addInitScript(() => {
    const transaction = IDBDatabase.prototype.transaction
    IDBDatabase.prototype.transaction = function (stores, mode, options) {
      const snapshot = transaction.call(this, stores, mode, options)
      const marker = document.documentElement?.dataset
      if (marker?.setSaveSession && this.name === 'gymbro' && snapshot.mode === 'readonly' &&
          snapshot.objectStoreNames.contains('feedback') && snapshot.objectStoreNames.contains('sessions')) {
        const sessionId = marker.setSaveSession
        delete marker.setSaveSession
        snapshot.addEventListener('abort', () => { marker.snapshotResponse = 'lost' }, { once: true })
        // This read shares stores with the save and can run only after the save finishes.
        // Queue it before Dexie's reads so the app never receives the snapshot.
        const firstRead = snapshot.objectStore('sessions').getKey(sessionId)
        firstRead.addEventListener('success', () => { snapshot.abort() }, { once: true })
      }
      return snapshot
    }
  })
}

async function expectNoRest(page: Page) {
  await expect(thirdSet(page)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Отдых', exact: true })).toHaveCount(0)
  await expect(page.getByRole('timer')).toHaveCount(0)
  await expect(page.getByRole('status')).toHaveCount(0)
}

async function expectPendingForm(page: Page, marker: 'pending' | 'committed') {
  await expect(page.locator('html')).toHaveAttribute('data-atomic-set-save', 'succeeded')
  await expect(page.locator('html')).toHaveAttribute('data-set-save', marker)
  // Give React a rendering opportunity while the native transaction boundary is held.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expectNoRest(page)
  await expect(input(page)).toHaveValue('2')
  await expect(confirm(page)).toBeDisabled()
  await expect(page.getByRole('alert')).toHaveCount(0)
}

test('rolls back the third set, restores the input phase, and saves once on retry', async ({ page, context }) => {
  const before = await openThirdSet(page)
  await interceptRestWrite(page, 'abort', before)
  await input(page).fill('2')
  await confirm(page).click()
  await expectPendingForm(page, 'pending')
  await page.evaluate(() => { document.documentElement.dataset.setSave = 'abort' })
  await expect(page.locator('html')).toHaveAttribute('data-set-save', 'aborted')

  await expect(page.getByRole('alert')).toContainText('Не удалось сохранить.')
  await expectNoRest(page)
  await expect(input(page)).toHaveValue('2')
  expect(await readWorkout(page)).toEqual(before)

  const reopened = await context.newPage()
  await reopened.clock.setFixedTime(new Date(retryAt))
  await reopened.goto('/')
  await expectNoRest(reopened)
  expect(await readWorkout(reopened)).toEqual(before)
  await reopened.close()

  await page.clock.setFixedTime(new Date(retryAt))
  await confirm(page).click()
  await expect(page.getByRole('timer')).toHaveText('2:00')
  await expect(page.getByRole('alert')).toHaveCount(0)
  expectThirdSaved(before, await readWorkout(page), retryAt)
})

test('reopens the committed third set after closing before the rest screen renders', async ({ page, context }) => {
  const before = await openThirdSet(page)
  await interceptRestWrite(page, 'close', before)
  await input(page).fill('2')
  await confirm(page).click()
  await expectPendingForm(page, 'committed')
  await page.close()

  const reopened = await context.newPage()
  await reopened.clock.setFixedTime(new Date(thirdSaveAt + 25_000))
  await reopened.goto('/')
  await expect(reopened.getByText('Следующий подход: 4', { exact: true })).toBeVisible()
  await expect(reopened.getByRole('timer')).toHaveText('1:35')
  await expect(ready(reopened)).toHaveCount(0)
  const saved = await readWorkout(reopened)
  expectThirdSaved(before, saved, thirdSaveAt)

  const deadline = saved.timers[0].restEndsAt
  await reopened.clock.setFixedTime(new Date(deadline))
  await expect(reopened.getByRole('timer')).toHaveText('0:00')
  await expect(ready(reopened)).toBeVisible()
  expect(await readWorkout(reopened)).toEqual(saved)

  await reopened.clock.setFixedTime(new Date(deadline + 5_000))
  await reopened.reload()
  await expect(reopened.getByRole('timer')).toHaveText('0:00')
  await expect(ready(reopened)).toBeVisible()
  await expect(input(reopened)).toHaveCount(0)
  expect(await readWorkout(reopened)).toEqual(saved)
})

test('recovers the original save after a lost response and rejects different repetitions', async ({ page }) => {
  await installLostSnapshotResponse(page)
  const before = await openThirdSet(page)
  await interceptRestWrite(page, 'lose-response', before)
  await input(page).fill('2')
  await confirm(page).click()
  const alert = page.getByRole('alert')
  await expect(page.locator('html')).toHaveAttribute('data-set-save', 'committed')
  await expect(page.locator('html')).toHaveAttribute('data-snapshot-response', 'lost')
  await expect(alert).toContainText('Не удалось сохранить.')
  await expectNoRest(page)
  await expect(input(page)).toHaveValue('2')
  const saved = await readWorkout(page)
  expectThirdSaved(before, saved, thirdSaveAt)

  await page.clock.setFixedTime(new Date(retryAt))
  await input(page).fill('3')
  await confirm(page).click()
  await expect(alert).toContainText('Подход уже сохранён с другими данными')
  await expect(page.getByRole('button', { name: 'Обновить состояние', exact: true })).toBeVisible()
  await expectNoRest(page)
  await expect(input(page)).toHaveValue('3')
  expect(await readWorkout(page)).toEqual(saved)

  await input(page).fill('2')
  await confirm(page).click()
  await expect(page.getByRole('timer')).toHaveText('1:30')
  await expect(alert).toHaveCount(0)
  expect(await readWorkout(page)).toEqual(saved)

  await page.reload()
  await expect(page.getByText('Следующий подход: 4', { exact: true })).toBeVisible()
  await expect(page.getByRole('timer')).toHaveText('1:30')
  expect(await readWorkout(page)).toEqual(saved)
})

test('rejects a stale revision even when the same set is still expected', async ({ page }) => {
  const before = await openThirdSet(page)
  await input(page).fill('2')
  // Advance the persisted revision independently while the form keeps its original snapshot.
  const newer = { ...before.sessions[0], revision: before.sessions[0].revision + 1 }
  await page.evaluate(async (session) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('gymbro')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction('sessions', 'readwrite')
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
        tx.objectStore('sessions').put(session)
      })
    } finally {
      database.close()
    }
  }, newer)

  await confirm(page).click()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('Проверьте текущее состояние тренировки')
  await expectNoRest(page)
  await expect(input(page)).toHaveValue('2')
  const latest = { ...before, sessions: [newer] }
  expect(await readWorkout(page)).toEqual(latest)

  await page.getByRole('button', { name: 'Обновить состояние', exact: true }).click()
  await expect(alert).toHaveCount(0)
  await expect(input(page)).toHaveValue('2')
  await confirm(page).click()
  await expect(page.getByRole('timer')).toHaveText('2:00')
  expectThirdSaved(latest, await readWorkout(page), thirdSaveAt)
})
