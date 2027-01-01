import { readFile } from 'node:fs/promises'
import { expect, test, type Browser, type Page } from '@playwright/test'
import manifest from '../package.json' with { type: 'json' }
import { catalogVersion, getCatalog } from '../src/catalog'
import Dexie from 'dexie'
import { exportBackup } from '../src/storage/backup'
import { algorithmVersion, createInitialProfile } from '../src/workout/stageA'
import type { ScheduleRevision, ScheduleSlot } from '../src/workout/schedule'

async function readRecords(page: Page) {
  return page.evaluate(async () => {
    function read<T>(request: IDBRequest<T>) {
      return new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    }
    const database = await read(indexedDB.open('gymbro'))
    try {
      const names = Array.from(database.objectStoreNames).filter(name => name !== 'workoutOwners')
      const tx = database.transaction(names)
      const entries = await Promise.all(names.map(async name => {
        const rows = await read(tx.objectStore(name).getAll())
        if (name === 'sessions') {
          return [name, rows.map(({ openProfileId: _, ...session }) => session)]
        }
        return [name, rows]
      }))
      return Object.fromEntries(entries)
    } finally {
      database.close()
    }
  })
}

async function download(page: Page) {
  const downloaded = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Скачать копию JSON' }).click()
  const file = await downloaded
  expect(file.suggestedFilename()).toMatch(/^gymbro-.*\.json$/)
  return JSON.parse(await readFile(await file.path(), 'utf8'))
}

test('downloads committed records during rest without changing the open workout', async ({ page }) => {
  const now = new Date('2026-12-02T22:30:00.000Z')
  await page.clock.setFixedTime(now)
  await page.goto('/')
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await expect(page.getByText('История хранится на этом устройстве')).toBeVisible()
  await expect(page.getByText('Последний экспорт: ещё не выполнялся')).toBeVisible()
  await click('Настроить профиль')
  await click('Сохранить профиль')
  await click('Начать')
  await click('Готов')
  await click('Разминка выполнена')
  await page.getByRole('spinbutton').fill('0')
  await click('Подтвердить подход')
  await expect(page.getByRole('timer')).toHaveText('2:00')
  const before = await readRecords(page)
  const backup = await download(page)
  expect(backup).toEqual({
    schemaVersion: 1, appVersion: manifest.version, catalogVersion, algorithmVersion, exportedAt: now.toISOString(),
    catalog: getCatalog(catalogVersion),
    plans: [expect.objectContaining({
      id: before.profiles[0].currentCalibrationId, profileId: before.profiles[0].id, calibrationId: before.profiles[0].currentCalibrationId,
      mainSets: [1, 1, 1, 1, 1], restSeconds: 120,
    })],
    ...before,
  })
  expect(backup.sessions).toMatchObject([{
    status: 'active', phase: 'rest', startedAt: +now, localDate: '2026-12-03',
    timezoneAtStart: 'Europe/Moscow', pauseIntervals: [], endedAt: null,
  }])
  expect(backup.timers).toMatchObject([{ restStartedAt: +now, restEndsAt: +now + 120000 }])
  expect(backup.setLogs).toContainEqual(expect.objectContaining({ actualReps: 0, performedAt: +now, savedAt: +now }))
  expect(backup.scheduleRevisions.length).toBeGreaterThan(0)
  expect(backup.scheduleSlots.length).toBeGreaterThan(0)
  expect(await readRecords(page)).toEqual(before)
  await page.reload()
  await expect(page.getByRole('region', { name: 'Настройки хранения' }).locator('time')).toHaveAttribute('datetime', now.toISOString())
  await expect(page.getByRole('timer')).toHaveText('2:00')
})

for (const mode of ['unavailable', 'denied', 'exception', 'inconsistent', 'granted']) {
  test(`keeps downloads available with persistence ${mode}`, async ({ page }) => {
    await page.addInitScript(mode => {
      let granted = false
      Object.defineProperty(navigator, 'storage', { value: mode === 'unavailable' ? undefined : {
        persisted: async () => granted,
        persist: async () => {
          if (mode === 'exception') throw new Error()
          granted = mode === 'granted'
          return granted || mode === 'inconsistent'
        },
      } })
    }, mode)
    await page.goto('/')
    const request = page.getByRole('button', { name: 'Запросить постоянное хранение' })
    if (mode === 'unavailable') {
      await expect(page.getByText('Постоянное хранение недоступно в этом браузере.')).toBeVisible()
      await expect(request).toHaveCount(0)
    } else {
      await request.click()
      const result = mode === 'granted' ? 'Браузер подтвердил постоянное хранение.'
        : mode === 'denied' ? 'Браузер не разрешил постоянное хранение.'
        : 'Не удалось подтвердить постоянное хранение.'
      await expect(page.getByText(result)).toBeVisible()
    }
    expect((await download(page)).profiles).toEqual([])
  })
}

test('does not advance export date when download preparation fails', async ({ page }) => {
  await page.goto('/')
  await page.evaluate(() => { URL.createObjectURL = () => { throw new Error() } })
  await page.getByRole('button', { name: 'Скачать копию JSON' }).click()
  await expect(page.getByText(/Не удалось создать копию/)).toBeVisible()
  await page.reload()
  await expect(page.getByText('Последний экспорт: ещё не выполнялся')).toBeVisible()
})

test('includes feedback and an accepted plan before the next workout starts', async ({ page }) => {
  const start = Date.parse('2026-12-07T16:08Z')
  await page.clock.setFixedTime(new Date(start))
  await page.goto('/')
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await click('Настроить профиль')
  await page.getByLabel(/Текущий максимум/).fill('4')
  await click('Сохранить профиль')
  await click('Начать')
  await click('Готов')
  await click('Разминка выполнена')
  await page.getByRole('spinbutton').fill('0')
  await click('Подтвердить подход')
  await expect(page.getByRole('timer')).toBeVisible()
  await click('Завершить досрочно')
  await page.getByLabel(/Как дались подтягивания/).selectOption('hard')
  await click('Сохранить итог')
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await page.clock.setFixedTime(new Date(start + 14 * 86400_000))
  await click('Принять и начать')
  await expect(page.getByRole('button', { name: 'Готов', exact: true })).toBeEnabled()
  const records = await readRecords(page)
  const backup = await download(page)
  expect(backup).toMatchObject(records)
  expect(backup.feedback).toMatchObject([{ mainBlockEffort: 'hard', sessionId: backup.sessions[0].id }])
  expect(backup.recommendations).toMatchObject([{ status: 'accepted', currentSets: [2, 2, 2, 1, 1] }])
  expect(backup.plans).toMatchObject([{ id: backup.recommendations[0].id, mainSets: [2, 2, 2, 1, 1] }])
  expect(backup.sessions).toMatchObject([{ planSnapshot: { mainSets: [2, 2, 2, 2, 2] } }])
})

function exportTime(page: Page) {
  return page.getByRole('region', { name: 'Настройки хранения' }).locator('time')
}

async function expectExportTime(page: Page, date: Date) {
  const time = exportTime(page)
  await expect(time).toBeVisible()
  await expect(time).toHaveAttribute('datetime', date.toISOString())
  await expect(time).toHaveText(await page.evaluate(iso => new Date(iso).toLocaleString('ru-RU'), date.toISOString()))
}

test('downloads the profile even when the last export date cannot be read or written', async ({ page }) => {
  const now = new Date('2026-12-03T08:30Z')
  await page.clock.setFixedTime(now)
  await page.addInitScript(() => {
    const { getItem, setItem } = Storage.prototype
    Storage.prototype.getItem = function (key) {
      if (this === localStorage && key === 'gymbro.lastExport') throw new DOMException('Blocked', 'SecurityError')
      return getItem.call(this, key)
    }
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key === 'gymbro.lastExport') throw new DOMException('Full', 'QuotaExceededError')
      setItem.call(this, key, value)
    }
  })
  await page.goto('/')
  await expect(page.getByText('Последний экспорт: дата недоступна')).toBeVisible()
  await page.getByRole('button', { name: 'Настроить профиль' }).click()
  await page.getByRole('button', { name: 'Сохранить профиль' }).click()
  await expect(page.getByRole('button', { name: 'Начать', exact: true })).toBeVisible()
  const records = await readRecords(page)
  expect(records.profiles).toHaveLength(1)
  expect(await download(page)).toMatchObject({ ...records, schemaVersion: 1, exportedAt: now.toISOString() })
  await expect(page.getByText('Проверьте загрузки. Не удалось сохранить дату экспорта на устройстве.')).toBeVisible()
  await expectExportTime(page, now)
  await page.reload()
  await expect(page.getByText('Последний экспорт: дата недоступна')).toBeVisible()
})

test('both open tabs retain the last successful export after a later failure', async ({ page, context }) => {
  const other = await context.newPage()
  const success = new Date('2026-12-04T08:30Z')
  await page.clock.setFixedTime(success)
  for (const tab of [page, other]) {
    await tab.goto('/')
    await expect(tab.getByText('Последний экспорт: ещё не выполнялся')).toBeVisible()
  }
  expect((await download(page)).exportedAt).toBe(success.toISOString())
  for (const tab of [page, other]) await expectExportTime(tab, success)

  await page.clock.setFixedTime(new Date('2026-12-05T10:00Z'))
  await page.evaluate(() => { URL.createObjectURL = () => { throw new Error() } })
  await page.getByRole('button', { name: 'Скачать копию JSON' }).click()
  await expect(page.getByText(/Не удалось создать копию/)).toBeVisible()
  for (const tab of [page, other]) await expectExportTime(tab, success)
  await other.reload()
  await expectExportTime(other, success)
})

const day = '2026-12-10'
const at = (time: string) => Date.parse(`${day}T${time}Z`)

// Listen for the calendar render in the page, without polling from the test
// runner. The text is only a signal. Playwright still checks role and visibility.
async function calendarText(page: Page, text: string, present = true) {
  await page.evaluate(({ text, present }) => {
    const rendered = () => document.body.textContent!.includes(text) === present
    if (rendered()) return
    return new Promise<void>((resolve, reject) => {
      const observer = new MutationObserver(() => {
        if (!rendered()) return
        observer.disconnect()
        clearTimeout(timer)
        resolve()
      })
      const timer = setTimeout(() => {
        observer.disconnect()
        reject(new Error(`Expected calendar text to ${present ? 'appear' : 'disappear'}: ${text}`))
      }, 5000)
      observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    })
  }, { text, present })
}

function calendarControls(page: Page, successive: boolean) {
  const clock = (iso: string) => page.clock.setFixedTime(new Date(iso))
  const button = (tab: Page, name: string) => tab.getByRole('button', { name, exact: true })
  const click = (name: string) => button(page, name).click()
  const edit = 'Изменить расписание'
  async function ready(tab: Page) {
    await calendarText(tab, edit)
    await expect(button(tab, edit)).toBeVisible()
  }
  async function revise(time: string, first: string, second: string, third?: string) {
    await clock(`${day}T${time}Z`)
    await click(edit)
    await page.getByLabel('Часовой пояс').fill('UTC')
    await page.getByLabel('День занятия 1').selectOption(successive ? '1' : '4')
    await page.getByLabel('Время занятия 1').fill(first)
    await page.getByLabel('Время занятия 2').fill(second)
    if (third) {
      await page.getByLabel('Занятий в неделю').selectOption('3')
      await page.getByLabel('День занятия 3').selectOption('4')
      await page.getByLabel('Время занятия 3').fill(third)
    }
    await click('Сохранить расписание')
    await ready(page)
  }
  return { clock, button, click, ready, revise }
}

// Build the two common calendars through the UI in disposable contexts.
// Only the state before the first export is shared, never a live page or a download.
async function prepareCalendar(browser: Browser, successive: boolean) {
  const page = await browser.newPage()
  try {
    const { clock, button, click, ready, revise } = calendarControls(page, successive)
    await clock('2026-12-08T15:00Z')
    await page.goto('/')
    await click('Настроить профиль')
    await page.getByLabel('Занятий в неделю').selectOption('2')
    await page.getByLabel('Часовой пояс').fill('Europe/Moscow')
    await page.getByLabel('Время занятия 1').fill('10:00')
    await page.getByLabel('День занятия 2').selectOption('4')
    await page.getByLabel('Время занятия 2').fill('11:00')
    await click('Сохранить профиль')
    await ready(page)
    await clock('2026-12-10T07:00Z')
    await page.goto('/progress')
    await click('Добавить выполненное вручную')
    const local = await page.evaluate(instant => {
      const date = new Date(instant)
      const pad = (value: number) => String(value).padStart(2, '0')
      return {
        date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
        time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
      }
    }, at('07:00'))
    await page.getByLabel('Дата выполнения').fill(local.date)
    await page.getByLabel(/Время выполнения/).fill(local.time)
    await page.getByRole('spinbutton').fill('3')
    await page.getByRole('checkbox').check()
    await click('Проверить запись')
    await click('Подтвердить сохранение')
    await expect(button(page, 'Исправить запись')).toBeVisible()
    await page.goto('/')
    // For the successive legacy fixture, generate only the occupied Thursday
    // in both calendars before projecting the missing alternatives below.
    await revise('07:01', '08:00', successive ? '08:00' : '14:00')
    await revise(successive ? '13:00' : '14:00', '15:30', successive ? '15:30' : '16:00')
    return {
      state: JSON.stringify(await page.context().storageState({ indexedDB: true })),
      records: await readRecords(page),
      time: await page.evaluate(() => Date.now()),
    }
  } finally {
    await page.close()
  }
}

const calendars = new Map<boolean, Awaited<ReturnType<typeof prepareCalendar>>>()

for (const action of ['keep', 'restore', 'successive', 'immediate', 'deferred', 'declined', 'elapsed', 'cascade', 'cancelled', 'moved',
  'releasedReuseEarlyRestore', 'releasedReuseLateRestore', 'releasedReuseEarlyKeep', 'releasedReuseLateKeep',
  'delayedReuseEarlyRestore', 'delayedReuseLateRestore', 'delayedReuseEarlyKeep', 'delayedReuseLateKeep',
  'reuseEarlyRestore', 'reuseLateRestore', 'reuseEarlyKeep', 'reuseLateKeep',
  'thirdEarlyRestore', 'thirdLateRestore', 'thirdEarlyKeep', 'thirdLateKeep',
  'matchEarlyRestore', 'matchLateRestore', 'matchEarlyKeep', 'matchLateKeep',
  'releaseEarlyRestore', 'releaseLateRestore', 'releaseEarlyKeep', 'releaseLateKeep',
  'exactEarly', 'exactLate', 'lostKeep', 'lostRestore', 'elapsedKeep'] as const) {
  test('exports generation recovery and the durable calendar choice after reopening: ' + action, async ({ browser, page, context }) => {
    const releasedReuse = action.startsWith('releasedReuse')
    const delayedReuse = releasedReuse || action.startsWith('delayedReuse')
    const release = action.startsWith('release')
    const lost = action === 'lostKeep' || action === 'lostRestore'
    const exact = action === 'exactEarly' || action === 'exactLate'
    const successive = action === 'successive' || lost
    const replay = action !== 'keep' && action !== 'restore'
    const { clock, button, click, ready, revise } = calendarControls(page, successive)
    let seed = calendars.get(successive)
    if (!seed) {
      seed = await prepareCalendar(browser, successive)
      calendars.set(successive, seed)
    }
    await context.setStorageState(JSON.parse(seed.state))
    await page.clock.setFixedTime(new Date(seed.time))
    await page.goto('/')
    await ready(page)
    expect(await readRecords(page)).toEqual(seed.records)
    const generated = await download(page)
    const revisions: ScheduleRevision[] = generated.scheduleRevisions
    const latest = revisions.find(item => item.revision === 3)!
    expect(revisions.find(item => item.revision === 1)?.generationEligibleAfter).toBeNull()
    expect(latest.generationEligibleAfter).toBe(at('07:00') + 48 * 3600000)
    const daySlots = (records: { scheduleSlots: ScheduleSlot[] }) => records.scheduleSlots
      .filter(slot => slot.originalLocalDate === day).sort((a, b) => a.plannedAt - b.plannedAt)
    expect(daySlots(generated).map(slot => slot.plannedAt)).toEqual(successive ? [at('08:00')] : [at('08:00'), at('14:00')])
    // Project closed calendars into the legacy format without removing rows.
    await page.evaluate(async ({ id, effectiveFrom, successive, replay, lost, third, release, priorPull }) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('gymbro')
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      try {
        const tx = database.transaction(['scheduleRevisions', 'setLogs', 'scheduleSlots', 'sessions'], 'readwrite')
        // Both legacy deadlines left the same independent third occurrence.
        if (lost) tx.objectStore('scheduleSlots').add(third)
        const store = tx.objectStore('scheduleRevisions')
        const request = store.getAll()
        request.onsuccess = () => {
          for (const item of request.result as ScheduleRevision[]) {
            if (item.id !== id && !(successive && item.revision === 2)) continue
            const { generationEligibleAfter: _, ...legacy } = item
            if (successive) {
              legacy.weekdays = [4, 4]
              legacy.localTime = item.revision === 2 ? ['12:00', '13:00'] : ['15:30', '16:00']
              if (lost && item.revision === 3) {
                legacy.weekdays.push(4)
                legacy.localTime.push('17:00')
              }
            }
            store.put({ ...legacy, effectiveFrom: item.id === id ? effectiveFrom : item.effectiveFrom })
          }
        }
        if (release && priorPull) {
          // Replace the deleted session with an unrelated earlier workout
          // so its recovery deadline still applies at the next two edits.
          const sessions = tx.objectStore('sessions')
          const logs = tx.objectStore('setLogs')
          const rows = sessions.getAll()
          const sets = logs.getAll()
          rows.onsuccess = () => {
            sessions.clear()
            sessions.add({ ...rows.result[0], id: 'prior', slotId: null, localDate: '2026-12-08',
              startedAt: priorPull, endedAt: priorPull })
          }
          sets.onsuccess = () => {
            for (const set of sets.result) logs.put({ ...set, sessionId: 'prior', performedAt: priorPull })
          }
        } else if (release) {
          tx.objectStore('sessions').clear()
          tx.objectStore('setLogs').clear()
        } else if (replay) {
          const logs = tx.objectStore('setLogs')
          const sets = logs.getAll()
          sets.onsuccess = () => {
            for (const set of sets.result) logs.put(priorPull
              ? { ...set, performedAt: priorPull } : { ...set, exerciseId: 'squat_bodyweight' })
          }
        }
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve()
          tx.onabort = () => reject(tx.error)
        })
      } finally { database.close() }
    }, {
      priorPull: delayedReuse ? at('16:30') - 48 * 3600000 : null,
      id: latest.id, effectiveFrom: at(lost ? '13:10' : successive ? '13:00' : '14:10'), successive, replay, lost, release,
      third: {
        id: 'legacy-third', scheduleId: latest.scheduleId, scheduleRevisionId: latest.id, timezone: 'UTC',
        originalLocalDate: day, plannedAt: at('17:00'), movedFrom: null, linkedSessionId: null, status: 'planned',
      },
    })
    const next = new Date('2026-12-11T07:00Z')
    await page.clock.setFixedTime(replay && !successive ? new Date(at('15:59')) : next)
    await page.reload()
    const legend = 'Проверьте старое расписание'
    const review = (tab: Page) => tab.getByRole('group', { name: legend })
    async function expectAnswered(tab: Page) {
      await calendarText(tab, legend, false)
      await expect(review(tab)).toHaveCount(0)
    }
    async function metric(count: number) {
      const text = `Начато по расписанию — ${release ? 0 : 1} из ${count}`
      await calendarText(page, text)
      await expect(page.getByText(text, { exact: true })).toBeVisible()
    }
    if (replay) {
      await ready(page)
      const visible = (records: { scheduleSlots: ScheduleSlot[] }) => daySlots(records).filter(slot => slot.status !== 'cancelled')
      const times = (records: { scheduleSlots: ScheduleSlot[] }) => visible(records).map(slot => slot.plannedAt)
      const original = daySlots(generated)[0]
      let dependent: ScheduleSlot | undefined
      if (lost) {
        await expect(review(page)).toContainText('10.12.2026, 16:00 · UTC')
        const before = await download(page)
        expect(times(before)).toEqual([at('08:00'), at('13:00'), at('17:00')])
        expect(visible(before)[0]).toEqual(original)
        expect(visible(before)[1]).toMatchObject({ status: 'missed', linkedSessionId: null })
        expect(visible(before)[2]).toMatchObject({ id: 'legacy-third', status: 'missed' })
        const version = (records: { scheduleRevisions: ScheduleRevision[] }) =>
          records.scheduleRevisions.find(item => item.id === latest.id)!
        expect(version(before)).not.toHaveProperty('generationEligibleAfter')
        expect(version(before)).not.toHaveProperty('reservationDecisions')
        await click('Решить позже')
        await page.reload()
        await ready(page)
        await expect(review(page)).toContainText('10.12.2026, 16:00 · UTC')
        const pending = await download(page)
        expect(pending.scheduleSlots).toEqual(before.scheduleSlots)
        expect(pending.scheduleRevisions).toEqual(before.scheduleRevisions)
        const restore = action === 'lostRestore'
        await click(restore ? 'Восстановить отдельное занятие' : 'Оставить расписание как есть')
        await expectAnswered(page)
        const saved = await download(page)
        expect(version(saved)).toEqual({ ...version(before), reservationDecisions: [{
          originalLocalDate: day, plannedAt: at('16:00'), action: restore ? 'restore' : 'keep',
        }] })
        expect(times(saved)).toEqual([at('08:00'), at('13:00'), ...(restore ? [at('16:00')] : []), at('17:00')])
        expect(daySlots(saved).filter(slot => slot.plannedAt !== at('16:00'))).toEqual(daySlots(before))
        expect(saved.sessions).toEqual(before.sessions)
        expect(saved.setLogs).toEqual(before.setLogs)
        await page.reload()
        await ready(page)
        await expect(review(page)).toHaveCount(0)
        const reopened = await download(page)
        expect(reopened.scheduleSlots).toEqual(saved.scheduleSlots)
        expect(reopened.scheduleRevisions).toEqual(saved.scheduleRevisions)
        expect(reopened.scheduleSlots).toEqual((await readRecords(page)).scheduleSlots)
        return
      }
      if (!successive) {
        await expect(review(page)).toContainText('10.12.2026, 16:00 · UTC')
        const before = await download(page)
        expect(times(before)).toEqual([at('08:00'), at('14:00')])
        await click('Решить позже')
        expect((await download(page)).scheduleSlots).toEqual(before.scheduleSlots)
        await clock(`${day}T16:00Z`)
        const answer = async () => {
          const resume = page.getByRole('button', { name: /^Вернуться к проверке занятия/ })
          if (await resume.isVisible()) await resume.click()
          await expect(review(page)).toContainText('10.12.2026, 16:00 · UTC')
          await click(action === 'declined' || action === 'elapsedKeep' || action.endsWith('Keep')
            ? 'Оставить расписание как есть' : 'Восстановить отдельное занятие')
          await expectAnswered(page)
        }
        type Backup = { scheduleSlots: ScheduleSlot[]; scheduleRevisions: ScheduleRevision[] }
        async function checkPending(pending: Backup, count: number) {
          expect(pending.scheduleRevisions.find((item: ScheduleRevision) => item.id === latest.id))
            .not.toHaveProperty('reservationDecisions')
          await page.goto('/progress')
          await metric(count)
          await page.goto('/')
          await ready(page)
          const again = await download(page)
          expect(again.scheduleSlots).toEqual(pending.scheduleSlots)
          expect(again.scheduleRevisions).toEqual(pending.scheduleRevisions)
          await answer()
        }
        async function checkReopened(saved: Backup, count: number) {
          await page.reload()
          await ready(page)
          await expect(review(page)).toHaveCount(0)
          await page.getByText('Расписание по неделям', { exact: true }).click()
          await metric(count)
          const reopened = await download(page)
          expect(reopened.scheduleSlots).toEqual(saved.scheduleSlots)
          expect(reopened.scheduleRevisions).toEqual(saved.scheduleRevisions)
        }
        if (delayedReuse || action.startsWith('reuse')) {
          const early = action.includes('Early')
          const restore = action.endsWith('Restore')
          if (releasedReuse) {
            expect(visible(before)[0]).toMatchObject({ releasedAt: at('15:59'), linkedSessionId: null })
            await clock(`${day}T16:05Z`)
          }
          if (early) await answer()
          if (releasedReuse) {
            await revise('16:05', '21:00', '22:00')
            await revise('16:10', '18:00', '19:00', '20:00')
            await revise('20:00', '21:00', '22:00', '23:00')
            await clock(`${day}T20:02Z`)
          } else if (delayedReuse) {
            await revise('16:00', '23:00', '23:30')
            await revise('16:01', '17:00', '18:00', '19:00')
            await revise('19:00', '20:00', '21:00', '23:00')
            await clock(`${day}T19:02Z`)
          } else {
            await revise('16:00', '18:00', '19:00')
            await revise('19:01', '21:00', '22:00')
            await revise('19:02', '20:00', '21:00')
            await clock(`${day}T19:03Z`)
          }
          const edited = await download(page)
          const reused = releasedReuse ? '22:00' : delayedReuse ? '23:00' : '21:00'
          const target = daySlots(edited).find(slot => slot.plannedAt === at(reused))!
          const displaced = releasedReuse ? '20:00' : '19:00'
          const prior = daySlots(edited).find(slot => slot.plannedAt === at(displaced))
          const superseded = !releasedReuse && daySlots(edited).find(slot => slot.plannedAt === at('22:00'))
          if (delayedReuse) {
            expect(edited.scheduleRevisions.slice().sort((a: ScheduleRevision, b: ScheduleRevision) => a.revision - b.revision)
              .slice(-3).map((item: ScheduleRevision) => item.generationEligibleAfter)).toEqual(Array(3).fill(at('16:30')))
            expect(daySlots(edited).filter(slot => slot.plannedAt === at(reused))).toHaveLength(1)
          } else expect(superseded).toMatchObject({ status: 'cancelled', supersededAt: at('19:02') })
          await page.getByText('Расписание по неделям', { exact: true }).click()
          await click(`Изменить занятие 10.12.2026, ${reused}`)
          await page.getByLabel('Новая дата').fill('2026-12-12')
          await page.getByLabel('Новое время').fill('10:00')
          await click('Сохранить перенос')
          await ready(page)
          const moved = { ...target, movedFrom: at(reused), plannedAt: Date.parse('2026-12-12T10:00Z') }
          const after = await download(page)
          expect(daySlots(after).find(slot => slot.id === target.id)).toEqual(moved)
          await page.clock.setFixedTime(next)
          await page.reload()
          await ready(page)
          if (!early) {
            await expect(review(page)).toContainText('10.12.2026, 16:00 · UTC')
            await page.getByText('Расписание по неделям', { exact: true }).click()
            await metric(releasedReuse ? 3 : 2)
            await expect(page.getByText(`10.12.2026, ${displaced} · UTC · Пропущено`)).toHaveCount(0)
            const pending = await download(page)
            expect(prior).toMatchObject({ status: 'planned', linkedSessionId: null })
            expect(daySlots(pending)).toEqual(daySlots(after).map(slot => releasedReuse && slot.plannedAt === at('23:00')
              ? { ...slot, status: 'missed' } : slot))
            expect(daySlots(pending).find(slot => slot.id === prior!.id)).toEqual(prior)
            await checkPending(pending, releasedReuse ? 3 : 2)
          }
          const saved = await download(page)
          const missed = restore ? (delayedReuse ? ['16:00', '21:00'] : ['16:00']) : [displaced]
          if (releasedReuse) missed.push('23:00')
          expect(visible(saved)).toEqual([
            releasedReuse ? { ...visible(before)[0], status: 'missed' } : visible(before)[0],
            { ...visible(before)[1], status: 'missed' },
            ...missed.map(time => expect.objectContaining({ plannedAt: at(time), status: 'missed' })), moved,
          ])
          if (superseded) expect(daySlots(saved).find(slot => slot.id === superseded.id)).toEqual(superseded)
          if (prior) expect(daySlots(saved).find(slot => slot.id === prior.id))
            .toEqual({ ...prior, status: restore ? 'cancelled' : 'missed' })
          expect(saved.sessions).toEqual(before.sessions)
          expect(saved.setLogs).toEqual(before.setLogs)
          expect(saved.scheduleRevisions.find((item: ScheduleRevision) => item.id === latest.id).reservationDecisions)
            .toEqual([{ originalLocalDate: day, plannedAt: at('16:00'), action: restore ? 'restore' : 'keep' }])
          await checkReopened(saved, 2 + missed.length)
          return
        }
        if (action.startsWith('third')) {
          const early = action.includes('Early')
          const restore = action.endsWith('Restore')
          if (early) await answer()
          await revise('16:00', '18:00', '19:00')
          await revise('19:00', '21:00', '22:00')
          await revise('22:00', '23:00', '23:30')
          const edited = await download(page)
          const displaced = daySlots(edited).filter(slot => [at('19:00'), at('23:30')].includes(slot.plannedAt))
          expect(displaced.map(slot => slot.plannedAt)).toEqual(early && restore ? [] : [at('19:00'), at('23:30')])
          await page.clock.setFixedTime(next)
          await page.reload()
          await ready(page)
          if (!early) {
            await expect(review(page)).toContainText('10.12.2026, 16:00 · UTC')
            await page.getByText('Расписание по неделям', { exact: true }).click()
            await metric(2)
            await expect(page.getByText(/10\.12\.2026, (19:00|23:30) · UTC · Пропущено/)).toHaveCount(0)
            const pending = await download(page)
            expect(times(pending)).toEqual(['08:00', '14:00', '19:00', '23:30'].map(at))
            expect(visible(pending).slice(2)).toEqual(displaced)
            expect(displaced.map(slot => slot.status)).toEqual(['planned', 'planned'])
            await checkPending(pending, 2)
          }
          const saved = await download(page)
          expect(times(saved)).toEqual(['08:00', '14:00', ...(restore ? ['16:00', '22:00'] : ['19:00', '23:30'])].map(at))
          expect(visible(saved).map(slot => slot.status)).toEqual(['completed', 'missed', 'missed', 'missed'])
          expect(visible(saved).slice(0, 2)).toEqual(visible(before))
          expect(saved.sessions).toEqual(before.sessions)
          expect(saved.setLogs).toEqual(before.setLogs)
          for (const slot of displaced) expect(daySlots(saved).find(item => item.id === slot.id))
            .toEqual({ ...slot, status: restore ? 'cancelled' : 'missed' })
          expect(saved.scheduleRevisions.find((item: ScheduleRevision) => item.id === latest.id).reservationDecisions)
            .toEqual([{ originalLocalDate: day, plannedAt: at('16:00'), action: restore ? 'restore' : 'keep' }])
          await checkReopened(saved, 4)
          return
        }
        if (release || action.startsWith('match')) {
          const early = action.includes('Early')
          const restore = action.endsWith('Restore')
          if (early) await answer()
          await revise('16:00', '18:00', '19:00')
          const edited = await download(page)
          expect(edited.scheduleRevisions.find((item: ScheduleRevision) => item.revision === 4).generationEligibleAfter).toBeNull()
          const displaced = daySlots(edited).find(slot => slot.plannedAt === at(release ? '18:00' : '19:00'))
          if (early && restore) expect(displaced).toBeUndefined()
          else expect(displaced).toMatchObject({ status: 'planned', linkedSessionId: null })
          if (!release) await revise('19:00', '08:00', '21:00')
          await page.clock.setFixedTime(next)
          await page.reload()
          await ready(page)
          if (!early) {
            await expect(review(page)).toBeVisible()
            await page.getByText('Расписание по неделям', { exact: true }).click()
            await metric(release ? 3 : 2)
            expect(daySlots(await download(page)).find(slot => slot.id === displaced!.id)).toEqual(displaced)
            await answer()
          }
          const saved = await download(page)
          const expected = ['08:00', '14:00', restore ? '16:00' : release ? '18:00' : '19:00']
          if (release) expected.push('19:00')
          else if (restore) expected.push('21:00')
          expect(times(saved)).toEqual(expected.map(at))
          expect(visible(saved).map(slot => slot.status)).toEqual(expected.map((_, i) => !release && !i ? 'completed' : 'missed'))
          if (displaced) expect(daySlots(saved).find(slot => slot.id === displaced.id))
            .toEqual({ ...displaced, status: restore ? 'cancelled' : 'missed' })
          expect(saved.scheduleRevisions.find((item: ScheduleRevision) => item.id === latest.id).reservationDecisions)
            .toEqual([{ originalLocalDate: day, plannedAt: at('16:00'), action: restore ? 'restore' : 'keep' }])
          await page.goto('/progress')
          await metric(expected.length)
          await page.goto('/')
          await ready(page)
          await checkReopened(saved, expected.length)
          return
        }
        if (exact) {
          if (action === 'exactEarly') await answer()
          await revise('16:00', '08:00', '18:00', '19:00')
          const edited = await download(page)
          const fourth = (records: { scheduleRevisions: ScheduleRevision[] }) =>
            records.scheduleRevisions.find(item => item.revision === 4)!
          expect(fourth(edited)).toMatchObject({ effectiveFrom: at('16:00'), generationEligibleAfter: null })
          const retained = visible(edited).find(slot => slot.plannedAt === at('19:00'))!
          expect(retained).toMatchObject({ status: 'planned', linkedSessionId: null })
          const extra = daySlots(edited).find(slot => slot.plannedAt === at('18:00'))
          if (action === 'exactEarly') expect(extra).toBeUndefined()
          else {
            expect(extra).toMatchObject({ status: 'planned', linkedSessionId: null })
            await page.reload()
            await ready(page)
            await answer()
          }
          const saved = await download(page)
          expect(times(saved)).toEqual(['08:00', '14:00', '16:00', '19:00'].map(at))
          expect(visible(saved)[0]).toEqual(original)
          expect(visible(saved)[3]).toEqual(retained)
          if (extra) expect(daySlots(saved).find(slot => slot.id === extra.id)).toEqual({ ...extra, status: 'cancelled' })
          expect(saved.scheduleRevisions.find((item: ScheduleRevision) => item.id === latest.id).reservationDecisions)
            .toEqual([{ originalLocalDate: day, plannedAt: at('16:00'), action: 'restore' }])
          expect(fourth(saved)).toEqual(fourth(edited))
          expect(saved.sessions).toEqual(before.sessions)
          expect(saved.setLogs).toEqual(before.setLogs)
          await page.clock.setFixedTime(next)
          await page.reload()
          await ready(page)
          await expect.poll(async () => visible(await readRecords(page)).map(slot => slot.status))
            .toEqual(['completed', 'missed', 'missed', 'missed'])
          const elapsed = await download(page)
          expect(daySlots(elapsed)).toEqual(daySlots(saved).map(slot => slot.status === 'planned'
            ? { ...slot, status: 'missed' } : slot))
          await page.reload()
          await ready(page)
          await expect(review(page)).toHaveCount(0)
          const reopened = await download(page)
          expect(reopened.scheduleSlots).toEqual(elapsed.scheduleSlots)
          expect(reopened.scheduleRevisions).toEqual(elapsed.scheduleRevisions)
          return
        }
        if (action === 'immediate') await answer()
        await revise('16:00', '18:00', '19:00')
        const edited = await download(page)
        expect(edited.scheduleRevisions.find((item: ScheduleRevision) => item.revision === 4).generationEligibleAfter).toBeNull()
        dependent = daySlots(edited).find(slot => slot.plannedAt === at('19:00'))
        if (action === 'immediate') {
          expect(dependent).toBeUndefined()
        } else {
          expect(dependent).toMatchObject({ status: 'planned', linkedSessionId: null })
          expect(times(edited)).toEqual([at('08:00'), at('14:00'), at('19:00')])
          if (action === 'cancelled' || action === 'moved') {
            await page.getByText('Расписание по неделям', { exact: true }).click()
            await click('Изменить занятие 10.12.2026, 19:00')
            if (action === 'cancelled') await click('Отменить это занятие')
            else {
              await page.getByLabel('Новая дата').fill('2026-12-12')
              await page.getByLabel('Новое время').fill('10:00')
              await click('Сохранить перенос')
            }
            await ready(page)
            dependent = daySlots(await download(page)).find(slot => slot.id === dependent!.id)
            expect(dependent).toMatchObject(action === 'cancelled' ? { status: 'cancelled' } : { movedFrom: at('19:00') })
          }
          if (action === 'cascade') await revise('19:00', '21:00', '22:00')
          if (action === 'elapsed' || action === 'elapsedKeep') {
            await page.getByText('Расписание по неделям', { exact: true }).click()
            await expect(button(page, 'Изменить занятие 10.12.2026, 19:00')).toBeEnabled()
            await page.clock.setFixedTime(next)
            await page.reload()
            await ready(page)
            await expect(review(page)).toContainText('10.12.2026, 16:00 · UTC')
            await page.getByText('Расписание по неделям', { exact: true }).click()
            await expect(page.getByText('Начато по расписанию — 1 из 2', { exact: true })).toBeVisible()
            await expect(page.getByText(/10\.12\.2026, 19:00 · UTC · Пропущено/)).toHaveCount(0)
            const pending = await download(page)
            expect(daySlots(pending).find(slot => slot.id === dependent!.id)).toEqual(dependent)
            expect(pending.scheduleRevisions.find((item: ScheduleRevision) => item.id === latest.id))
              .not.toHaveProperty('reservationDecisions')
            await page.goto('/progress')
            await metric(2)
            await expect(page.getByText(`10.12.2026, 19:00 · UTC · Пропущено`)).toHaveCount(0)
            await page.goto('/')
            await ready(page)
            await expect(review(page)).toBeVisible()
            const again = await download(page)
            expect(again.scheduleSlots).toEqual(pending.scheduleSlots)
            expect(again.scheduleRevisions).toEqual(pending.scheduleRevisions)
          }
          await page.reload()
          await ready(page)
          await answer()
          if (action === 'elapsedKeep') {
            const saved = await download(page)
            expect(daySlots(saved).find(slot => slot.id === dependent!.id)).toEqual({ ...dependent, status: 'missed' })
            expect(times(saved)).toEqual(['08:00', '14:00', '19:00'].map(at))
            expect(visible(saved)[0]).toEqual(original)
            expect(saved.sessions).toEqual(before.sessions)
            expect(saved.setLogs).toEqual(before.setLogs)
            expect(saved.scheduleRevisions.find((item: ScheduleRevision) => item.id === latest.id).reservationDecisions)
              .toEqual([{ originalLocalDate: day, plannedAt: at('16:00'), action: 'keep' }])
            await page.reload()
            await ready(page)
            await expect(review(page)).toHaveCount(0)
            await page.getByText('Расписание по неделям', { exact: true }).click()
            await expect(page.getByText('Начато по расписанию — 1 из 3', { exact: true })).toBeVisible()
            const reopened = await download(page)
            expect(reopened.scheduleSlots).toEqual(saved.scheduleSlots)
            expect(reopened.scheduleRevisions).toEqual(saved.scheduleRevisions)
            return
          }
        }
        const decided = await download(page)
        expect(decided.sessions).toEqual(before.sessions)
        expect(decided.setLogs).toEqual(before.setLogs)
        expect(decided.scheduleRevisions.find((item: ScheduleRevision) => item.id === latest.id).reservationDecisions)
          .toEqual([{ originalLocalDate: day, plannedAt: at('16:00'), action: action === 'declined' ? 'keep' : 'restore' }])
        if (dependent) {
          const saved = daySlots(decided).find(slot => slot.id === dependent!.id)
          if (action === 'cancelled' || action === 'moved' || action === 'declined') expect(saved).toEqual(dependent)
          else expect(saved).toEqual({ ...dependent, status: 'cancelled' })
        }
        expect(times(decided)).toEqual([at('08:00'), at('14:00'), at(action === 'declined' ? '19:00' : '16:00'),
          ...(action === 'cascade' ? [at('22:00')] : []),
          ...(action === 'moved' ? [Date.parse('2026-12-12T10:00Z')] : []),
        ])
        await page.clock.setFixedTime(next)
        await page.reload()
        await ready(page)
      }
      const expected = successive ? [at('08:00'), at('13:00')] : [at('08:00'), at('14:00'),
        at(action === 'declined' ? '19:00' : '16:00'), ...(action === 'cascade' ? [at('22:00')] : []),
        ...(action === 'moved' ? [Date.parse('2026-12-12T10:00Z')] : []),
      ]
      await expect.poll(async () => visible(await readRecords(page)).map(slot => [slot.plannedAt, slot.status]))
        .toEqual(expected.map((time, index) => [time, index === 0 ? 'completed' : time > +next ? 'planned' : 'missed']))
      await expect(review(page)).toHaveCount(0)
      const saved = await download(page)
      expect(visible(saved)[0]).toEqual(original)
      expect(times(saved)).toEqual(expected)
      expect(saved.scheduleSlots).toEqual((await readRecords(page)).scheduleSlots)
      await page.reload()
      await ready(page)
      await expect(review(page)).toHaveCount(0)
      const reopened = await download(page)
      expect(reopened.scheduleSlots).toEqual(saved.scheduleSlots)
      expect(reopened.scheduleRevisions).toEqual(saved.scheduleRevisions)
      return
    }
    await expect(review(page)).toContainText('10.12.2026, 16:00 · UTC')
    const before = await download(page)
    expect(daySlots(before).map(slot => slot.status)).toEqual(['completed', 'missed'])
    expect(before.scheduleRevisions.find((item: ScheduleRevision) => item.id === latest.id)).not.toHaveProperty('generationEligibleAfter')
    await click('Решить позже')
    await expect(review(page)).toHaveCount(0)
    await page.getByRole('button', { name: /^Вернуться к проверке занятия/ }).click()
    await expect(review(page)).toBeVisible()
    const deferred = await download(page)
    expect(deferred.scheduleSlots).toEqual(before.scheduleSlots)
    expect(deferred.scheduleRevisions).toEqual(before.scheduleRevisions)
    await page.reload()
    await expect(review(page)).toBeVisible()
    const other = await context.newPage()
    await other.clock.setFixedTime(next)
    await other.goto('/')
    await expect(review(other)).toBeVisible()
    await click(action === 'restore' ? 'Восстановить отдельное занятие' : 'Оставить расписание как есть')
    await expectAnswered(page)
    await expectAnswered(other)
    const decided = await download(other)
    const saved = decided.scheduleRevisions.find((item: ScheduleRevision) => item.id === latest.id)
    expect(saved.reservationDecisions).toEqual([{ originalLocalDate: day, plannedAt: at('16:00'), action }])
    expect(saved).not.toHaveProperty('generationEligibleAfter')
    expect(decided.sessions).toEqual(before.sessions)
    expect(decided.setLogs).toEqual(before.setLogs)
    expect(daySlots(decided)).toEqual(action === 'keep' ? daySlots(before) : [
      ...daySlots(before), expect.objectContaining({ plannedAt: at('16:00'), status: 'missed', linkedSessionId: null }),
    ])
    await page.reload()
    await ready(page)
    await expect(review(page)).toHaveCount(0)
    const reopened = await download(page)
    expect(reopened.scheduleSlots).toEqual(decided.scheduleSlots)
    expect(reopened.scheduleRevisions).toEqual(decided.scheduleRevisions)
    await other.close()
  })
}

function initialRecords(maxReps: number) {
  const { profile, calibration } = createInitialProfile({
    name: 'Test', timezone: 'UTC', maxReps, goalReps: 10, capabilities: [], equipment: [],
    schedule: [1, 4].map(weekday => ({ weekday, time: '10:00' })),
  }, 0)
  return {
    profiles: [profile], calibrations: [calibration], readinessChecks: [], sessions: [], setLogs: [],
    timers: [], feedback: [], recommendations: [], scheduleRevisions: [], scheduleSlots: [],
  }
}

test('exports manual mode without a plan', async () => {
  const records = initialRecords(1)
  const backup = await exportBackup({ readBackupData: () => Dexie.Promise.resolve(records) })
  expect(backup).toMatchObject({ ...records, plans: [] })
})

test('rejects a missing current calibration even when an older one exists', async () => {
  const records = initialRecords(4)
  records.profiles[0].currentCalibrationId = 'missing'
  await expect(exportBackup({ readBackupData: () => Dexie.Promise.resolve(records) }))
    .rejects.toThrow('Не найдена действующая калибровка')
})

test('exports corrected test history and replaces the invalidated recommendation with the new plan', async ({ page }) => {
  const start = Date.parse('2026-12-01T10:00Z')
  const day = 86_400_000
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await page.clock.setFixedTime(start)
  await page.goto('/')
  await click('Настроить профиль')
  await page.getByLabel(/Текущий максимум/).fill('9')
  await page.getByLabel('Цель по подтягиваниям').fill('10')
  await click('Сохранить профиль')
  await expect(page.getByText(/Источник результата/)).toBeVisible()
  await page.clock.setFixedTime(start + 14 * day)
  await page.goto('/')
  await click('Пройти контрольный тест')
  await click('Готов')
  await click('Разминка выполнена')
  await page.getByRole('spinbutton').fill('8')
  await page.getByLabel('Подтверждаю технику подтягиваний').check()
  await click('Подтвердить подход')
  await page.getByLabel(/Как дались подтягивания/).selectOption('hard')
  await click('Сохранить итог')
  await expect(page.getByText(/· Контрольный тест/)).toBeVisible()
  const testUrl = page.url()
  await page.clock.setFixedTime(start + 28 * day)
  await page.goto('/')
  await click('Принять и начать')
  await expect(page.getByRole('button', { name: 'Готов', exact: true })).toBeVisible()
  const before = await readRecords(page)
  expect(before.recommendations).toMatchObject([{ status: 'accepted' }])
  await page.goto(testUrl)
  await click('Исправить запись')
  await page.getByRole('spinbutton').fill('7')
  await click('Проверить запись')
  await click('Подтвердить сохранение')
  await expect(page.getByRole('button', { name: 'Исправить запись' })).toBeVisible()
  await page.goto('/')
  await expect(page.getByText('Текущий план — 3 · 3 · 3 · 3 · 3')).toBeVisible()
  const records = await readRecords(page)
  const backup = await download(page)
  expect(backup).toMatchObject(records)
  const current = records.profiles[0].currentCalibrationId
  expect(current).not.toBe(before.profiles[0].currentCalibrationId)
  expect(backup.calibrations).toContainEqual(expect.objectContaining({ id: current, source: 'test', maxReps: 7 }))
  expect(backup.sessions).toMatchObject([{ id: before.sessions[0].id, planSnapshot: before.sessions[0].planSnapshot }])
  expect(backup.setLogs).toMatchObject([{ actualReps: 7, performedAt: start + 14 * day, savedAt: start + 28 * day }])
  expect(backup.recommendations).toEqual([{ ...before.recommendations[0], status: 'invalidated' }])
  expect(backup.plans).toMatchObject([{ id: current, calibrationId: current, mainSets: [3, 3, 3, 3, 3], reasonCode: null }])
})
