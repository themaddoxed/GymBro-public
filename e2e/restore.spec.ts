import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { buildBackup } from '../src/storage/backup'
import { maxBackupBytes, type Backup } from '../src/storage/validateBackup'
import { createInitialProfile, pullUpId } from '../src/workout/stageA'

const now = Date.parse('2026-12-07T15:00Z')
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function click(page: Page, ...names: string[]) {
  for (const name of names) await button(page, name).click()
}

async function setup(page: Page) {
  await page.clock.setFixedTime(now)
  await page.goto('/')
  await click(page, 'Настроить профиль', 'Сохранить профиль')
  await expect(button(page, 'Изменить расписание')).toBeVisible()
}

async function start(page: Page) {
  await click(page, 'Начать', 'Готов', 'Разминка выполнена')
  await page.getByRole('spinbutton').fill('1')
  await expect(button(page, 'Подтвердить подход')).toBeEnabled()
}

async function download(page: Page): Promise<Backup> {
  const request = page.waitForEvent('download')
  await click(page, 'Скачать копию JSON')
  return JSON.parse(await readFile(await (await request).path(), 'utf8'))
}

async function snapshot(page: Page) {
  return page.evaluate(async () => {
    const read = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await read(indexedDB.open('gymbro'))
    try {
      const names = Array.from(db.objectStoreNames)
      const tx = db.transaction(names)
      return Object.fromEntries(await Promise.all(names.map(async name =>
        [name, await read(tx.objectStore(name).getAll())] as const)))
    } finally { db.close() }
  })
}

async function upload(page: Page, value: Backup | Buffer) {
  if (Buffer.isBuffer(value) && Math.abs(value.length - maxBackupBytes) <= 1) {
    const directory = await mkdtemp(test.info().outputPath('upload-'))
    const file = join(directory, 'copy.json')
    await writeFile(file, value, { flag: 'wx' })
    await page.getByLabel('Восстановить из копии JSON').setInputFiles(file)
    return
  }
  await page.getByLabel('Восстановить из копии JSON').setInputFiles({
    name: 'copy.json', mimeType: 'application/json',
    buffer: Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)),
  })
}

const reset = 'Подтвердить сброс'
const restore = 'Подтвердить замену'
async function commit(page: Page, action: string) {
  await Promise.all([page.waitForEvent('load'), click(page, action)])
  await expect(page.getByLabel('Восстановить из копии JSON')).toBeVisible()
}

async function partial(page: Page) {
  await click(page, 'Начать с дополнениями', 'Готов', 'Разминка выполнена')
  for (let i = 0; i < 5; i++) {
    await page.getByRole('spinbutton').fill(i ? '0' : '3')
    if (!i) await page.getByLabel('Подтверждаю технику подтягиваний').check()
    await click(page, 'Подтвердить подход')
    if (i < 4) await click(page, 'Пропустить отдых', 'Можно начинать')
  }
  await click(page, 'Пропустить подход')
  await expect(page.getByText('Подход 7 из 9')).toBeVisible()
  await click(page, 'Завершить досрочно', 'Сохранить итог')
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await expect(button(page, 'Изменить расписание')).toBeVisible()
}

test('round trip preserves moved slots, zero, skips, links, XP, record and weekly totals across two replacements', async ({ page }) => {
  await setup(page)
  await click(page, 'Перенести занятие')
  await page.getByLabel('Новая дата').fill('2026-12-08')
  await click(page, 'Сохранить перенос')
  await expect(page.getByText(/Ближайшее занятие.*08.12/)).toBeVisible()
  await page.clock.setFixedTime(now + 86_400_000 + 3_600_000)
  await page.goto('/')
  await partial(page)
  const original = await download(page)
  expect(original.setLogs.map(row => row.actualReps)).toEqual([3, 0, 0, 0, 0, null])
  expect(original.scheduleSlots).toContainEqual(expect.objectContaining({
    linkedSessionId: original.sessions[0].id, movedFrom: expect.any(Number), status: 'partial',
  }))
  const initial = await snapshot(page)
  await click(page, 'Сбросить все данные')
  await expect(page.getByText(/Сначала скачайте копию/)).toBeVisible()
  await click(page, 'Отмена')
  expect(await snapshot(page)).toEqual(initial)
  await click(page, 'Сбросить все данные')
  await commit(page, reset)
  await expect(button(page, 'Настроить профиль')).toBeVisible()
  await expect(page.getByText('Последний экспорт: ещё не выполнялся')).toBeVisible()
  const cleared = await snapshot(page)
  for (const key of Object.keys(cleared)) if (key !== 'workoutOwners') expect(cleared[key]).toEqual([])
  for (let i = 0; i < 2; i++) {
    await upload(page, original)
    await expect(page.getByText('Тренировок: 1. 2026-12-08 — 2026-12-08')).toBeVisible()
    await expect(page.getByText(/полностью заменены/)).toBeVisible()
    await expect(page.getByText(/Сначала скачайте копию/)).toBeVisible()
    await commit(page, restore)
    expect(await download(page)).toEqual(original)
    await page.goto('/progress')
    await expect(page.getByText(/Уровень 1 · 20 XP/)).toBeVisible()
    await expect(page.getByText(/подтверждённой техникой: 3/)).toBeVisible()
    await expect(page.getByText('Подтягивания за неделю — 3')).toBeVisible()
    await expect(page.getByRole('list', { name: 'История тренировок' }).getByRole('listitem')).toHaveCount(1)
    await page.goto('/')
  }
})

test('upgrading a database with pain from a deleted workout preserves restrictions and other history', async ({ page }) => {
  await setup(page)
  await partial(page)
  const history = await download(page)
  const pain = {
    id: crypto.randomUUID(), profileId: history.profiles[0].id, checkedAt: now,
    readiness: 'pain' as const, painExerciseIds: [pullUpId], resolvedPainEventIds: [],
  }
  // Reproduce the old local store after deletion, before the upgraded app reads it.
  const orphan = { ...pain, sessionId: crypto.randomUUID() }
  await page.evaluate(event => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('gymbro')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction('readinessChecks', 'readwrite')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
      tx.objectStore('readinessChecks').add(event)
      db.close()
    }
  }), orphan)
  await page.reload()
  const restrictions = page.getByRole('list', { name: 'Активные отметки боли' })
  await expect(restrictions).toContainText('Подтягивания')
  const before = await snapshot(page)
  expect(before.readinessChecks).toContainEqual(orphan)
  const copy = await download(page)
  expect(await snapshot(page)).toEqual(before)
  expect(copy).toEqual({ ...history, readinessChecks: before.readinessChecks.map(row => row.id === pain.id ? pain : row) })

  await upload(page, { ...copy, readinessChecks: before.readinessChecks })
  await expect(page.getByRole('alert').filter({ hasText: /структура/ })).toBeVisible()
  await expect(button(page, restore)).toHaveCount(0)
  expect(await snapshot(page)).toEqual(before)
  await click(page, 'Сбросить все данные')
  await commit(page, reset)
  await expect(button(page, 'Настроить профиль')).toBeVisible()
  await upload(page, copy)
  await commit(page, restore)
  await expect(restrictions).toContainText('Подтягивания')
  expect(await download(page)).toEqual(copy)
})

test('rejects unconfirmed open control results before replacement and restores a valid attempt', async ({ page }) => {
  await setup(page)
  await page.clock.setFixedTime(now + 14 * 86_400_000)
  await page.reload()
  await click(page, 'Пройти контрольный тест', 'Готов', 'Разминка выполнена')
  await page.getByRole('spinbutton').fill('3')
  await page.getByLabel('Подтверждаю технику подтягиваний').check()
  await click(page, 'Подтвердить подход')
  await expect(page.getByLabel(/Как дались подтягивания/)).toBeVisible()
  const valid = await download(page)
  expect(valid.sessions).toMatchObject([{ mode: 'test', status: 'active', phase: 'feedback' }])
  expect(valid.setLogs).toMatchObject([{ actualReps: 3, formConfirmed: true }])
  const before = await snapshot(page)
  const invalid = structuredClone(valid)
  invalid.setLogs[0].formConfirmed = false
  await upload(page, invalid)
  await expect(page.getByRole('alert').filter({ hasText: /структура/ })).toBeVisible()
  await expect(button(page, restore)).toHaveCount(0)
  expect(await snapshot(page)).toEqual(before)

  await upload(page, valid)
  await commit(page, restore)
  await expect(page.getByText('Тренировка на паузе')).toBeVisible()
  await click(page, 'Продолжить здесь', 'Продолжить тренировку')
  await page.getByLabel(/Как дались подтягивания/).selectOption('hard')
  await click(page, 'Сохранить итог')
  await expect(page.getByText(/· Контрольный тест/)).toBeVisible()
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  const restored = await download(page)
  expect(restored.setLogs).toEqual(valid.setLogs)
  expect(restored.calibrations.find(item => item.id === restored.profiles[0].currentCalibrationId))
    .toMatchObject({ sourceSessionId: valid.sessions[0].id, maxReps: 3 })
})

test('rejects invalid files and accepts both inclusive boundaries without modifying a populated database', async ({ page }) => {
  test.setTimeout(90_000)
  await setup(page)
  await partial(page)
  const backup = await download(page)
  const before = await snapshot(page)
  const bytes = Buffer.from(JSON.stringify(backup))
  const padded = (length: number) => Buffer.concat([bytes, Buffer.alloc(length - bytes.length, 32)])
  for (const size of [maxBackupBytes - 1, maxBackupBytes]) {
    await upload(page, padded(size))
    await expect(button(page, restore)).toBeVisible()
    expect(await download(page)).toEqual(backup)
    await click(page, 'Отмена')
    expect(await snapshot(page)).toEqual(before)
  }
  const cases: [Buffer | Backup, RegExp][] = [
    [padded(maxBackupBytes + 1), /10 МиБ включительно/],
    [Buffer.from('{'), /прочитать JSON/],
    [{ ...backup, schemaVersion: 2 }, /Версия/],
    [{ ...backup, appVersion: '99.0.0' }, /Версия/],
    [{ ...backup, sessions: [...backup.sessions, backup.sessions[0]] }, /структура/],
    [{ ...backup, setLogs: backup.setLogs.map(row => ({ ...row, sessionId: 'missing' })) }, /структура/],
    [{ ...backup, scheduleRevisions: [] }, /структура/],
  ]
  for (const [invalid, message] of cases) {
    await upload(page, invalid)
    await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible()
    await expect(button(page, restore)).toHaveCount(0)
    expect(await snapshot(page)).toEqual(before)
  }
  await upload(page, backup)
  await commit(page, restore)
  expect(await download(page)).toEqual(backup)
})

for (const elapsed of [30_000, 180_000]) {
  test('restores active rest paused in a separate browser profile after ' + elapsed + ' ms', async ({ page, browser, baseURL }) => {
    await setup(page)
    await start(page)
    await click(page, 'Подтвердить подход')
    await expect(page.getByRole('timer')).toHaveText('2:00')
    const backup = await download(page)
    const target = await browser.newPage({ baseURL })
    try {
      await target.clock.setFixedTime(now + elapsed)
      await target.goto('/')
      await upload(target, backup)
      await commit(target, restore)
      await expect(target.getByText('Тренировка на паузе')).toBeVisible()
      const expected = elapsed < 120_000 ? '1:30' : '0:00'
      await expect(target.getByRole('timer')).toHaveText(expected)
      await target.clock.setFixedTime(now + 240_000)
      await target.reload()
      await expect(target.getByRole('timer')).toHaveText(expected)
      await click(target, 'Продолжить здесь', 'Продолжить тренировку')
      await expect(target.getByRole('timer')).toHaveText(expected)
      if (elapsed >= 120_000) await expect(button(target, 'Можно начинать')).toBeEnabled()
      expect((await download(target)).setLogs).toEqual(backup.setLogs)
    } finally { await target.close() }
  })
}

function otherProfile() {
  const { profile, calibration } = createInitialProfile({
    name: 'Другой профиль', timezone: 'UTC', equipment: [], capabilities: [], goalReps: 10, maxReps: 4,
    schedule: [{ weekday: 1, time: '10:00' }, { weekday: 4, time: '10:00' }],
  }, now)
  return buildBackup({
    profiles: [profile], calibrations: [calibration], sessions: [], setLogs: [], readinessChecks: [],
    timers: [], feedback: [], scheduleSlots: [], scheduleRevisions: [], recommendations: [],
  })
}

for (const action of [reset, restore]) {
  async function prepare(page: Page) {
    if (action === reset) await click(page, 'Сбросить все данные')
    else await upload(page, otherProfile())
    await expect(button(page, action)).toBeVisible()
  }

  test(action + ' rolls back after clearing records and allows retry', async ({ page }) => {
    await setup(page)
    await partial(page)
    const before = await snapshot(page)
    await prepare(page)
    await page.evaluate(() => {
      const clear = IDBObjectStore.prototype.clear
      IDBObjectStore.prototype.clear = function () {
        const request = clear.call(this)
        if (this.name === 'sessions') {
          IDBObjectStore.prototype.clear = clear
          request.addEventListener('success', () => this.transaction.abort())
        }
        return request
      }
    })
    await click(page, action)
    await expect(page.getByText(/Исходные данные сохранены/)).toBeVisible()
    expect(await snapshot(page)).toEqual(before)
    await commit(page, action)
    expect((await snapshot(page)).sessions).toEqual([])
  })

  for (const late of [false, true]) {
    test(action + ' rejects a writer ' + (late ? 'acquired after preview, then retries after release' : 'already editing, then retries after finish'), async ({ page, context }) => {
      // Simulate a suspended writer missing the cross-tab notification. Its old
      // DOM must still be safe before pageshow asks for a fresh database view.
      if (late) await page.addInitScript(() => {
        window.BroadcastChannel = class extends BroadcastChannel {
          constructor(name: string) {
            super(name)
            this.addEventListener('message', event => event.stopImmediatePropagation())
          }
        }
      })
      await setup(page)
      const second = await context.newPage()
      await second.clock.setFixedTime(now)
      await second.goto('/')
      if (late) await prepare(second)
      await start(page)
      if (!late) await click(page, 'Пауза')
      if (!late) {
        await expect(page.getByText('Тренировка на паузе')).toBeVisible()
        await prepare(second)
      }
      const before = await snapshot(page)
      await click(second, action)
      await expect(second.getByText(/редактируется в другой вкладке/)).toBeVisible()
      expect(await snapshot(second)).toEqual(before)
      if (!late) {
        await click(page, 'Продолжить тренировку')
        await page.getByRole('spinbutton').fill('1')
      }
      await click(page, 'Подтвердить подход')
      await expect(page.getByRole('timer')).toHaveText('2:00')
      if (late) {
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')))
        await expect(button(second, 'Продолжить здесь')).toBeEnabled()
      } else {
        await click(page, 'Завершить досрочно', 'Сохранить итог')
        await expect(page.getByRole('link', { name: 'Вернуться на сегодня' })).toBeVisible()
        await second.goto('/')
        await prepare(second)
        await page.goto('/')
        await expect(button(page, 'Изменить расписание')).toBeVisible()
      }
      await commit(second, action)
      if (action === restore) await expect(button(second, 'Изменить расписание')).toBeVisible()
      if (late) {
        const replaced = await snapshot(second)
        await button(page, 'Продлить на 30 с').evaluate((element: HTMLButtonElement) => element.click())
        await expect(page.getByText(/Данные заменены/)).toBeVisible()
        expect(await snapshot(second)).toEqual(replaced)
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')))
      }
      for (const tab of [second, page]) {
        if (action === reset) await expect(button(tab, 'Настроить профиль')).toBeVisible()
        else await expect(tab.getByText('Профиль Другой профиль')).toBeVisible()
      }
      const after = await snapshot(second)
      expect(after.sessions).toEqual([])
      expect(after.setLogs).toEqual([])
      expect(after.profiles.map(row => row.name)).toEqual(action === reset ? [] : ['Другой профиль'])
      await page.reload()
      await expect(page.getByLabel('Восстановить из копии JSON')).toBeVisible()
      expect(await snapshot(page)).toEqual(after)
    })
  }
}

test('restores a quick session across midnight, schedule revisions, resolved pain and corrected and deleted test provenance', async ({ page }) => {
  test.setTimeout(60_000)
  const day = 86_400_000
  await page.clock.setFixedTime(now)
  await page.goto('/')
  await click(page, 'Настроить профиль')
  await page.getByLabel(/Текущий максимум/).fill('9')
  await click(page, 'Сохранить профиль', 'Изменить расписание')
  await page.getByLabel('Время занятия 3').fill('20:00')
  await click(page, 'Сохранить расписание')
  await expect(button(page, 'Изменить расписание')).toBeVisible()
  await click(page, 'Есть боль')
  const exercise = page.getByRole('checkbox', { name: /Приседания/ })
  await exercise.click()
  await expect(exercise).toBeChecked()
  await click(page, 'Подтвердить упражнения', 'Снять отметку', 'Подтвердить отсутствие боли')
  await expect(page.getByRole('list', { name: 'Активные отметки боли' })).toHaveCount(0)
  await expect(button(page, 'Снять отметку')).toHaveCount(0)
  const midnight = Date.parse('2026-12-07T21:00Z')
  await page.clock.setFixedTime(midnight - 60_000)
  await click(page, 'Короткая тренировка', 'Готов', 'Разминка выполнена')
  await page.getByRole('spinbutton').fill('9')
  await page.getByLabel('Подтверждаю технику подтягиваний').check()
  await click(page, 'Подтвердить подход')
  await expect(page.getByRole('timer')).toHaveText('2:00')
  await page.clock.setFixedTime(midnight + 60_000)
  await page.reload()
  await click(page, 'Можно начинать')
  await page.getByRole('spinbutton').fill('4')
  await click(page, 'Подтвердить подход', 'Сохранить итог')
  await expect(page.getByText(/· Короткая/)).toBeVisible()
  await page.clock.setFixedTime(now + 14 * day)
  await page.goto('/')
  await click(page, 'Пройти контрольный тест', 'Готов', 'Разминка выполнена')
  await page.getByRole('spinbutton').fill('8')
  await page.getByLabel('Подтверждаю технику подтягиваний').check()
  await click(page, 'Подтвердить подход')
  await page.getByLabel(/Как дались подтягивания/).selectOption('hard')
  await click(page, 'Сохранить итог')
  await expect(page.getByText(/· Контрольный тест/)).toBeVisible()
  const url = page.url()
  await page.clock.setFixedTime(now + 28 * day)
  await page.goto('/')
  await click(page, 'Принять и начать')
  await expect(button(page, 'Готов')).toBeVisible()
  const accepted = await download(page)
  expect(accepted.scheduleRevisions).toHaveLength(2)
  expect(accepted.recommendations).toMatchObject([{ status: 'accepted' }])
  expect(accepted.readinessChecks.some(check => check.resolvedPainEventIds.length === 1)).toBe(true)
  await upload(page, accepted)
  await commit(page, restore)
  expect(await download(page)).toEqual(accepted)
  await page.goto(url)
  await click(page, 'Исправить запись')
  await page.getByRole('spinbutton').fill('7')
  await click(page, 'Проверить запись', 'Подтвердить сохранение')
  await expect(button(page, 'Исправить запись')).toBeVisible()
  await page.goto('/')
  await expect(page.getByText('Текущий план — 3 · 3 · 3 · 3 · 3')).toBeVisible()
  const corrected = await download(page)
  expect(corrected.calibrations.find(item => item.id === corrected.profiles[0].currentCalibrationId)?.maxReps).toBe(7)
  expect(corrected.recommendations).toMatchObject([{ status: 'invalidated' }])
  await upload(page, corrected)
  await commit(page, restore)
  expect(await download(page)).toEqual(corrected)
  await page.goto('/progress')
  await expect(page.getByText(/подтверждённой техникой: 9/)).toBeVisible()
  await page.goto(url)
  await click(page, 'Удалить тренировку', 'Подтвердить удаление')
  await expect(page).toHaveURL('/progress')
  await page.goto('/')
  const deleted = await download(page)
  expect(deleted.sessions).toMatchObject([{ mode: 'quick' }])
  await upload(page, deleted)
  await commit(page, restore)
  expect(await download(page)).toEqual(deleted)
})

test('upgrading preserves the second control test and invalidates the first deleted test’s decision', async ({ page }) => {
  test.setTimeout(60_000)
  const fortnight = 14 * 86_400_000
  await page.clock.setFixedTime(now)
  await page.goto('/')
  await click(page, 'Настроить профиль')
  await page.getByLabel(/Текущий максимум/).fill('9')
  await click(page, 'Сохранить профиль')
  await expect(button(page, 'Изменить расписание')).toBeVisible()
  async function control(reps: string) {
    await click(page, 'Пройти контрольный тест', 'Готов', 'Разминка выполнена')
    await page.getByRole('spinbutton').fill(reps)
    await page.getByLabel('Подтверждаю технику подтягиваний').check()
    await click(page, 'Подтвердить подход')
    await page.getByLabel(/Как дались подтягивания/).selectOption('hard')
    await click(page, 'Сохранить итог')
    await expect(page.getByText(/· Контрольный тест/)).toBeVisible()
  }
  await page.clock.setFixedTime(now + fortnight)
  await page.reload()
  await control('8')
  const firstUrl = page.url()
  await page.clock.setFixedTime(now + 2 * fortnight)
  await page.goto('/')
  await click(page, 'Принять и начать', 'Назад')
  const first = await download(page)
  const [accepted] = first.recommendations
  expect(accepted).toMatchObject({ status: 'accepted', reasonCode: 'break', basedOnSessionIds: [first.sessions[0].id] })
  await control('7')
  await page.goto(firstUrl)
  await click(page, 'Удалить тренировку', 'Подтвердить удаление')
  await expect(page).toHaveURL('/progress')
  expect((await snapshot(page)).recommendations).toEqual([{ ...accepted, status: 'invalidated' }])

  // Older clients left this row accepted when the current calibration had changed.
  await page.evaluate(row => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('gymbro')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction('recommendations', 'readwrite')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
      tx.objectStore('recommendations').put(row)
      db.close()
    }
  }), accepted)
  await page.goto('/')
  await expect(button(page, 'Изменить расписание')).toBeVisible()
  const before = await snapshot(page)
  const copy = await download(page)
  expect(copy.recommendations).toEqual([{ ...accepted, status: 'invalidated' }])
  expect(copy.sessions).toHaveLength(1)
  expect(copy.setLogs).toMatchObject([{ actualReps: 7 }])
  expect(copy.plans[0].calibrationId).toBe(copy.profiles[0].currentCalibrationId)
  await upload(page, { ...copy, recommendations: [accepted] })
  await expect(page.getByRole('alert').filter({ hasText: /структура/ })).toBeVisible()
  await expect(button(page, restore)).toHaveCount(0)
  expect(await snapshot(page)).toEqual(before)
  await click(page, 'Сбросить все данные')
  await commit(page, reset)
  await upload(page, copy)
  await commit(page, restore)
  expect(await download(page)).toEqual(copy)
})

test('warns before replacing or resetting a paused database that grew beyond the download limit', async ({ page }) => {
  test.setTimeout(90_000)
  await setup(page)
  await page.clock.setFixedTime(now + 14 * 86_400_000)
  await page.reload()
  await click(page, 'Пройти контрольный тест', 'Готов', 'Разминка выполнена')
  await expect(button(page, 'Подтвердить подход')).toBeVisible()
  const active = await download(page)
  expect(active.sessions).toMatchObject([{ status: 'active', mode: 'test' }])
  const preferences = active.profiles[0].preferences
  preferences.note = 'Тест 🏋'
  preferences.note += 'x'.repeat(maxBackupBytes - Buffer.byteLength(JSON.stringify(active)))
  const bytes = Buffer.from(JSON.stringify(active))
  expect(bytes.length).toBe(maxBackupBytes)
  await upload(page, bytes)
  await expect(page.getByRole('alert').filter({ hasText: /После восстановления.*10 МиБ/ })).toBeVisible()
  await commit(page, restore)
  await expect(page.getByText('Тренировка на паузе')).toBeVisible()
  const last = page.getByRole('region', { name: 'Настройки хранения' }).locator('time')
  const previous = await last.getAttribute('datetime')
  await page.clock.setFixedTime(now + 14 * 86_400_000 + 1000)
  const downloads: string[] = []
  page.on('download', file => downloads.push(file.suggestedFilename()))
  await click(page, 'Скачать копию JSON')
  await expect(page.getByText(/Не удалось создать копию.*10 МиБ/)).toBeVisible()
  await expect(last).toHaveAttribute('datetime', previous!)
  for (const action of [reset, restore]) {
    if (action === reset) await click(page, 'Сбросить все данные')
    else await upload(page, otherProfile())
    const preview = page.getByRole('region', { name: 'Подтверждение замены' })
    await expect(preview.getByRole('alert')).toContainText(/10 МиБ.*будут потеряны/)
    await expect(button(page, action)).toBeVisible()
    await click(page, 'Отмена')
  }
  expect(downloads).toEqual([])
  const records = await snapshot(page)
  expect(records.sessions).toMatchObject([{ status: 'paused', id: active.sessions[0].id }])
  expect(records.profiles[0].preferences.note).toBe(preferences.note)
})

test('an empty download requires explicit reset confirmation on a populated device', async ({ page }) => {
  await page.goto('/')
  const empty = await download(page)
  await click(page, 'Настроить профиль', 'Сохранить профиль')
  await expect(button(page, 'Изменить расписание')).toBeVisible()
  const before = await snapshot(page)
  await upload(page, empty)
  await expect(page.getByRole('alert').filter({ hasText: /нет профиля/ })).toBeVisible()
  await expect(button(page, restore)).toHaveCount(0)
  await click(page, 'Отмена')
  expect(await snapshot(page)).toEqual(before)
  await upload(page, empty)
  await commit(page, reset)
  await expect(button(page, 'Настроить профиль')).toBeVisible()
  expect((await download(page)).profiles).toEqual([])
})

test('rechecks recoverability if a broken reference appears after reset preview', async ({ page }) => {
  await setup(page)
  await click(page, 'Сбросить все данные')
  await expect(button(page, reset)).toBeVisible()
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('gymbro')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction('readinessChecks', 'readwrite')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
      tx.objectStore('readinessChecks').add({
        id: crypto.randomUUID(), readiness: 'ready', checkedAt: Date.now(),
        painExerciseIds: [], resolvedPainEventIds: [crypto.randomUUID()],
      })
      db.close()
    }
  }))
  const before = await snapshot(page)
  await click(page, reset)
  await expect(page.getByRole('alert').filter({ hasText: /Откройте подтверждение заново/ })).toBeVisible()
  expect(await snapshot(page)).toEqual(before)
  await click(page, 'Отмена', 'Скачать копию JSON')
  await expect(page.getByText(/Не удалось создать копию.*структура/)).toBeVisible()
  await expect(page.getByText('Последний экспорт: ещё не выполнялся')).toBeVisible()
  await upload(page, otherProfile())
  await expect(page.getByRole('alert').filter({ hasText: /структура.*будут потеряны/ })).toBeVisible()
  await click(page, 'Отмена')
  expect(await snapshot(page)).toEqual(before)
})

test('rejects a future result without replacing any store and resumes a valid copy past that set', async ({ page }) => {
  await setup(page)
  await start(page)
  const valid = await download(page)
  const session = valid.sessions[0]
  const { restAfter, ...second } = session.planSnapshot.sets[1]
  const invalid = structuredClone(valid)
  invalid.setLogs.push({
    ...second, sessionId: session.id, actualReps: 2, actualSeconds: null,
    status: 'done', attempted: true, performedAt: now, savedAt: now, formConfirmed: true,
  })
  const before = await snapshot(page)
  await upload(page, invalid)
  await expect(page.getByRole('alert').filter({ hasText: /структура/ })).toBeVisible()
  await expect(button(page, restore)).toHaveCount(0)
  expect(await snapshot(page)).toEqual(before)

  await upload(page, valid)
  await expect(button(page, restore)).toBeVisible()
  expect(await snapshot(page)).toEqual(before)
  await commit(page, restore)
  await click(page, 'Продолжить здесь', 'Продолжить тренировку')
  await expect(page.getByText('Подход 1 из 5')).toBeVisible()
  await page.getByRole('spinbutton').fill('1')
  await click(page, 'Подтвердить подход', 'Пропустить отдых', 'Можно начинать')
  await expect(page.getByText('Подход 2 из 5')).toBeVisible()
  await page.getByRole('spinbutton').fill('2')
  await page.getByLabel('Подтверждаю технику подтягиваний').check()
  await click(page, 'Подтвердить подход', 'Пропустить отдых', 'Можно начинать')
  await expect(page.getByText('Подход 3 из 5')).toBeVisible()
  const continued = await download(page)
  expect(continued.sessions[0].currentSetId).toBe(session.planSnapshot.sets[2].id)
  expect(continued.setLogs).toMatchObject([
    { id: session.planSnapshot.sets[0].id, actualReps: 1 }, { id: second.id, actualReps: 2, formConfirmed: true },
  ])
})

for (const offset of [-1, 0]) {
  test('keeps an explicit pain resolution after a clock shift of ' + offset + ' ms and rejects a broken link', async ({ page }) => {
    await setup(page)
    await click(page, 'Есть боль')
    const box = page.getByRole('checkbox', { name: 'Подтягивания', exact: true })
    await box.click()
    await expect(box).toBeChecked()
    await click(page, 'Подтвердить упражнения')
    await expect(button(page, 'Снять отметку')).toBeVisible()
    await page.clock.setFixedTime(now + offset)
    await click(page, 'Снять отметку', 'Подтвердить отсутствие боли')
    await expect(page.getByRole('list', { name: 'Активные отметки боли' })).toHaveCount(0)
    await page.clock.setFixedTime(now + 86_400_000)
    await page.reload()
    await expect(button(page, 'Изменить расписание')).toBeVisible()
    await expect(button(page, 'Начать')).toBeEnabled()
    const before = await snapshot(page)
    const valid = await download(page)
    expect(valid.readinessChecks).toEqual(before.readinessChecks)
    const pain = valid.readinessChecks.find(item => item.readiness === 'pain')!
    expect(pain.checkedAt).toBe(now)
    const invalid = structuredClone(valid)
    const resolution = invalid.readinessChecks.find(item => item.resolvedPainEventIds.includes(pain.id))!
    expect(resolution.checkedAt).toBe(now + offset)
    resolution.resolvedPainEventIds = [crypto.randomUUID()]
    await upload(page, invalid)
    await expect(page.getByRole('alert').filter({ hasText: /структура/ })).toBeVisible()
    await expect(button(page, restore)).toHaveCount(0)
    expect(await snapshot(page)).toEqual(before)

    await click(page, 'Сбросить все данные')
    await commit(page, reset)
    await expect(button(page, 'Настроить профиль')).toBeVisible()
    await upload(page, valid)
    await commit(page, restore)
    await expect(button(page, 'Начать')).toBeEnabled()
    await expect(button(page, 'Снять отметку')).toHaveCount(0)
    expect((await download(page)).readinessChecks).toEqual(valid.readinessChecks)
    await start(page)
  })
}

test('restores a pain pause during rest and continues past skipped optional work', async ({ page }) => {
  await setup(page)
  await click(page, 'Начать с дополнениями', 'Готов', 'Разминка выполнена')
  await page.getByRole('spinbutton').fill('0')
  await click(page, 'Подтвердить подход')
  await expect(page.getByRole('timer')).toHaveText('2:00')
  await click(page, 'Есть боль')
  const box = page.getByRole('checkbox', { name: 'Подтягивания', exact: true })
  await box.click()
  await expect(box).toBeChecked()
  await click(page, 'Подтвердить упражнения')
  await expect(page.getByText('Следующий подход: 6')).toBeVisible()
  const paused = await download(page)
  expect(paused.sessions[0]).toMatchObject({ status: 'paused', phase: 'rest' })
  expect(paused.setLogs).toHaveLength(1)
  await upload(page, paused)
  await commit(page, restore)
  await expect(page.getByRole('timer')).toHaveText('2:00')
  await click(page, 'Продолжить здесь', 'Продолжить тренировку', 'Пропустить отдых', 'Можно начинать')
  await expect(page.getByText('Подход 6 из 9')).toBeVisible()
  await click(page, 'Пропустить подход')
  await expect(page.getByText('Подход 7 из 9')).toBeVisible()
  const skipped = await download(page)
  expect(skipped.setLogs).toMatchObject([{ ordinal: 1, actualReps: 0 }, { ordinal: 6, status: 'skipped' }])
  await upload(page, skipped)
  await commit(page, restore)
  await click(page, 'Продолжить здесь', 'Продолжить тренировку')
  await expect(page.getByText('Подход 7 из 9')).toBeVisible()
  await page.getByRole('spinbutton').fill('6')
  await click(page, 'Подтвердить подход')
  await expect(page.getByText('Подход 8 из 9')).toBeVisible()
  expect((await download(page)).setLogs.map(log => log.ordinal)).toEqual([1, 6, 7])
})

async function expectRejectedCopy(page: Page, copy: Backup) {
  const before = await snapshot(page)
  await upload(page, copy)
  await expect(page.getByRole('alert').filter({ hasText: /структура/ })).toBeVisible()
  await expect(button(page, restore)).toHaveCount(0)
  expect(await snapshot(page)).toEqual(before)
}

test.describe('validation before replacement', () => {
  test.use({ timezoneId: 'Europe/Moscow' })

  test('rejects whitespace in the next slot time zone without changing any store', async ({ page }) => {
    await setup(page)
    const valid = await download(page)
    const invalid = structuredClone(valid)
    const today = invalid.scheduleSlots.find(slot =>
      slot.originalLocalDate === '2026-12-07' && slot.status === 'planned')
    expect(today).toBeDefined()
    today!.timezone = ' UTC '
    await expectRejectedCopy(page, invalid)
    await upload(page, valid)
    await commit(page, restore)
    await expect(button(page, 'Изменить расписание')).toBeVisible()
    expect((await download(page)).scheduleSlots).toEqual(valid.scheduleSlots)
  })

  test('rejects a timed sixth set and resumes the original repetitions with the right units', async ({ page }) => {
    await setup(page)
    await click(page, 'Начать с дополнениями', 'Готов', 'Разминка выполнена')
    for (let i = 0; i < 5; i++) {
      await page.getByRole('spinbutton').fill('0')
      await click(page, 'Подтвердить подход')
      if (i < 4) await click(page, 'Пропустить отдых', 'Можно начинать')
    }
    await expect(page.getByText('Подход 6 из 9')).toBeVisible()
    const valid = await download(page)
    const invalid = structuredClone(valid)
    Object.assign(invalid.sessions[0].planSnapshot.sets[5], {
      exerciseId: 'dead_hang_two_hands', movementStandardId: 'dead_hang_two_hands.v1',
      trackingUnit: 'seconds', targetReps: null, targetSeconds: 30,
    })
    await expectRejectedCopy(page, invalid)
    await upload(page, valid)
    await commit(page, restore)
    await click(page, 'Продолжить здесь', 'Продолжить тренировку')
    await expect(page.getByText('Повторений по плану: 6', { exact: true })).toBeVisible()
    await page.getByLabel('Выполнено повторений').fill('6')
    await click(page, 'Подтвердить подход')
    await expect(page.getByText('Подход 7 из 9')).toBeVisible()
    const continued = await download(page)
    expect(continued.setLogs.find(log => log.id === valid.sessions[0].currentSetId)).toMatchObject({
      exerciseId: 'pushup_floor', ordinal: 6, trackingUnit: 'reps', actualReps: 6, actualSeconds: null,
    })
  })

  test('preserves a manual timed exercise through confirmed replacement', async ({ page }) => {
    await setup(page)
    await page.goto('/progress')
    await click(page, 'Добавить выполненное вручную')
    await page.getByLabel('Упражнение', { exact: true }).selectOption('dead_hang_two_hands')
    await page.getByRole('spinbutton').fill('35')
    await click(page, 'Проверить запись', 'Подтвердить сохранение')
    await expect(page.getByText('35 с', { exact: true })).toBeVisible()
    const url = page.url()
    await page.goto('/')
    const valid = await download(page)
    expect(valid.setLogs).toMatchObject([{ trackingUnit: 'seconds', actualSeconds: 35, actualReps: null }])
    await upload(page, valid)
    await commit(page, restore)
    expect((await download(page)).setLogs).toEqual(valid.setLogs)
    await page.goto(url)
    await expect(page.getByText('35 с', { exact: true })).toBeVisible()
  })
})
