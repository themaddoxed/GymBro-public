import { expect, test, type Locator, type Page } from '@playwright/test'
import type { Session } from '../src/storage/workoutRepository'
import type { ScheduleRevision, ScheduleSlot } from '../src/workout/schedule'

test.use({ timezoneId: 'Europe/Moscow' })
const monday = '2026-12-07'
const instant = (time: string) => Date.parse(monday + 'T' + time + ':00+03:00')

const weekText = (page: Page) => page.getByText(/Начато по расписанию|Пока нет прошедших тренировок/)
const ordered = (slots: ScheduleSlot[]) => slots.filter(slot => slot.status !== 'cancelled').sort((a, b) => a.plannedAt - b.plannedAt)

// IndexedDB updates often finish between Playwright's default assertion retries.
async function expectVisible(locator: Locator) {
  await expect.poll(() => locator.isVisible(), {
    intervals: [5, 10],
    message: `Expected visible: ${locator}`,
  }).toBe(true)
}

async function history(page: Page, day = monday) {
  return page.evaluate(async date => {
    const read = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await read(indexedDB.open('gymbro'))
    try {
      const tx = db.transaction(['scheduleSlots', 'sessions', 'scheduleRevisions'])
      const [slots, sessions, revisions] = await Promise.all([
        read<ScheduleSlot[]>(tx.objectStore('scheduleSlots').getAll()),
        read<Session[]>(tx.objectStore('sessions').getAll()),
        read<ScheduleRevision[]>(tx.objectStore('scheduleRevisions').getAll()),
      ])
      return { slots: slots.filter(slot => slot.originalLocalDate === date), sessions, revisions }
    } finally { db.close() }
  }, day)
}

async function openTab(page: Page, path: '/' | '/progress') {
  if (new URL(page.url()).pathname === path) return
  const name = path === '/' ? 'Сегодня' : 'Прогресс'
  const tab = page.getByRole('link', { name, exact: true })
  await expect(tab).toBeVisible()
  await tab.press('Enter')
  await expect(page).toHaveURL(path)
}

function calendar(page: Page) {
  async function activate(name: string) {
    const button = page.getByRole('button', { name, exact: true })
    await expectVisible(button)
    await expect(button).toBeEnabled()
    await button.press('Enter')
  }
  const at = (time: string) => page.clock.setFixedTime(new Date(instant(time)))
  async function record(time: string, url?: string, date = monday) {
    if (!url) await openTab(page, '/progress')
    else if (page.url() !== url) await page.goto(url)
    await activate(url ? 'Исправить запись' : 'Добавить выполненное вручную')
    await page.getByLabel('Дата выполнения').fill(date)
    await page.getByLabel(/Время выполнения/).fill(time)
    const reps = page.getByRole('spinbutton')
    const technique = page.getByRole('checkbox')
    if (url) {
      await Promise.all([
        expect(reps).toBeVisible(), expect(reps).toBeEditable(), expect(reps).toHaveValue('3'),
        expect(technique).toBeVisible(), expect(technique).toBeEnabled(), expect(technique).toBeChecked(),
      ])
    } else {
      await reps.fill('3')
      await technique.check()
    }
    await activate('Проверить запись')
    await activate('Подтвердить сохранение')
    await expectVisible(page.getByRole('button', { name: 'Исправить запись' }))
    return page.url()
  }

  async function setup(time: string) {
    await at(time)
    await page.goto('/')
    await activate('Настроить профиль')
    await page.getByLabel('Занятий в неделю').selectOption('2')
    await Promise.all([
      expect(page.getByLabel('Часовой пояс')).toBeVisible(), expect(page.getByLabel('Часовой пояс')).toBeEditable(),
      expect(page.getByLabel('Часовой пояс')).toHaveValue('Europe/Moscow'),
      expect(page.getByLabel('День занятия 1')).toBeVisible(), expect(page.getByLabel('День занятия 1')).toBeEnabled(),
      expect(page.getByLabel('День занятия 2')).toBeVisible(), expect(page.getByLabel('День занятия 2')).toBeEnabled(),
      expect(page.getByLabel('День занятия 1')).toHaveValue('1'),
      expect(page.getByLabel('День занятия 2')).toHaveValue('3'),
    ])
    await activate('Сохранить профиль')
    const edit = page.getByRole('button', { name: 'Изменить расписание' })
    await expectVisible(edit)
    const { slots: [original] } = await history(page)
    expect(original.plannedAt).toBe(instant('19:00'))
    return original
  }

  async function revise(time: string, zone = 'Europe/Moscow', planned = '21:00', weekday = '1') {
    await at(time)
    await openTab(page, '/')
    const edit = page.getByRole('button', { name: 'Изменить расписание' })
    await activate('Изменить расписание')
    await page.getByLabel('Часовой пояс').fill(zone)
    await page.getByLabel('Время занятия 1').fill(planned)
    await page.getByLabel('День занятия 1').selectOption(weekday)
    await activate('Сохранить расписание')
    await expectVisible(edit)
  }

  async function remove(url: string) {
    if (page.url() !== url) await page.goto(url)
    await activate('Удалить тренировку')
    await activate('Подтвердить удаление')
  }
  return { at, activate, record, remove, setup, revise }
}

for (const before of [true, false]) {
  test(`manual entry for 19:00 recorded ${before ? 'before' : 'after'} the 20:00 schedule revision`, async ({ page }) => {
    const { at, record, remove, setup, revise } = calendar(page)
    const original = await setup('18:00')
    if (before) await at('19:05')
    const early = before ? await record('19:00') : undefined
    await revise('20:00')
    const revised = await history(page)
    expect(revised.revisions.find(item => item.revision === 2)?.effectiveFrom).toBe(instant('20:00'))
    const future = revised.slots.find(slot => slot.plannedAt === instant('21:00'))
    expect(future?.status).toBe(before ? 'cancelled' : 'planned')
    await at('20:05')
    const url = early ?? await record('19:00')
    const sessionId = (await history(page)).sessions[0].id
    for (const [index, time] of ['19:00', '20:00', '20:01', '19:59', '19:00'].entries()) {
      if (index) await record(time, url)
      await openTab(page, '/progress')
      await page.reload()
      const current = time >= '20:00'
      await expect(page.getByText(/Начато по расписанию/)).toHaveText(
        'Начато по расписанию — ' + (current ? '0' : '1') + ' из 1',
      )
      const { slots, sessions } = await history(page)
      const id = current ? future!.id : original.id
      expect(sessions).toMatchObject([{ id: sessionId, startedAt: instant(time), localDate: monday, slotId: id }])
      expect(slots).toHaveLength(2)
      expect(slots.find(slot => slot.id === original.id)).toMatchObject({
        status: current ? 'missed' : 'completed', linkedSessionId: current ? null : sessionId,
      })
      expect(slots.find(slot => slot.id === future!.id)).toMatchObject({
        status: current ? 'completed' : 'cancelled', linkedSessionId: current ? sessionId : null,
      })
    }
    await at('21:01')
    await page.reload()
    await expect(page.getByText(/Начато по расписанию/)).toHaveText('Начато по расписанию — 1 из 1')
    const { slots, sessions } = await history(page)
    expect(sessions).toMatchObject([{ id: sessionId, slotId: original.id }])
    expect(slots.filter(slot => slot.status !== 'cancelled')).toMatchObject([
      { id: original.id, status: 'completed', linkedSessionId: sessionId },
    ])
    await remove(url)
    await expectVisible(page.getByText('Начато по расписанию — 0 из 2'))
    await page.reload()
    const after = await history(page)
    expect(after.sessions).toEqual([])
    expect(after.slots.map(slot => slot.id).sort()).toEqual([original.id, future!.id].sort())
    for (const slot of after.slots) expect(slot).toMatchObject({ status: 'missed', linkedSessionId: null })
  })
}

// Snapshot only the shared UI setup. Every test keeps its own fresh browser context.
function prepared<T>(ready: string, setup: (page: Page) => Promise<T>) {
  type State = Awaited<ReturnType<import('@playwright/test').BrowserContext['storageState']>>
  let saved: { state: State, time: number, url: string, value: T } | undefined
  return async (page: Page) => {
    if (saved) {
      await page.context().setStorageState(saved.state)
      await page.clock.setFixedTime(new Date(saved.time))
      await page.goto(saved.url)
      await expectVisible(page.getByRole('button', { name: ready }))
      return structuredClone(saved.value)
    }
    const value = await setup(page)
    const state = await page.context().storageState({ indexedDB: true })
    const time = await page.evaluate(() => Date.now())
    saved = { state, time, url: page.url(), value: structuredClone(value) }
    return value
  }
}

const earlyResult = prepared('Исправить запись', async (page: Page) => {
  const { setup, at, record } = calendar(page)
  const original = await setup('09:00')
  await at('10:05')
  const url = await record('10:00')
  return { original, url }
})

const untilEntry = prepared('Изменить расписание', async (page: Page) => {
  const { setup, at } = calendar(page)
  const original = await setup('09:00')
  await at('10:05')
  return { original, url: undefined }
})

for (const zone of ['Europe/Moscow', 'Asia/Tokyo']) {
  test(`returning an early workout restores its original slot after a revision in ${zone}`, async ({ page }) => {
    const { at, record, remove, revise } = calendar(page)
    const { original, url } = await earlyResult(page)
    const id = (await history(page)).sessions[0].id
    await revise('11:00', zone)
    await record('10:00', url, '2026-12-06')
    await page.reload()
    expect((await history(page)).slots).toMatchObject([{ id: original.id, linkedSessionId: null }])
    await record('10:00', url)
    await at('19:01')
    await openTab(page, '/progress')
    await page.reload()
    await expect.soft(page.getByText(/Начато по расписанию/)).toHaveText('Начато по расписанию — 1 из 1')
    const { slots, sessions } = await history(page)
    expect.soft(sessions).toMatchObject([{ id, slotId: original.id, startedAt: instant('10:00') }])
    expect(slots).toMatchObject([{
      id: original.id, linkedSessionId: id, status: 'completed', timezone: original.timezone,
      scheduleRevisionId: original.scheduleRevisionId, plannedAt: original.plannedAt,
    }])
    await remove(url)
    await expect(page.getByText('Начато по расписанию — 0 из 1')).toBeVisible()
    await page.reload()
    if (zone === 'Asia/Tokyo') await expect(page.getByText(/08.12.2026, 01:00 · Asia\/Tokyo · Пропущено/)).toBeVisible()
    const after = await history(page)
    expect(after.sessions).toEqual([])
    expect(after.slots).toMatchObject([{ id: original.id, linkedSessionId: null, status: 'missed', timezone: zone }])
  })
}

async function verifyResult(page: Page, expected: ScheduleSlot, time: string, count: number) {
  await openTab(page, '/progress')
  await page.reload()
  await expect(page.getByText(/Начато по расписанию/)).toBeVisible()
  const { sessions, slots } = await history(page)
  expect.soft(sessions).toMatchObject([{ slotId: expected.id, startedAt: instant(time) }])
  expect.soft(slots.filter(slot => slot.linkedSessionId)).toMatchObject([{
    id: expected.id, plannedAt: expected.plannedAt, scheduleRevisionId: expected.scheduleRevisionId,
    linkedSessionId: sessions[0].id, status: 'completed',
  }])
  expect.soft(slots.filter(slot => slot.status !== 'cancelled')).toHaveLength(count)
  expect.soft(await page.getByText(/Начато по расписанию/).textContent()).toBe('Начато по расписанию — 1 из ' + count)
}

for (const early of [true, false]) {
  test(`early result entered ${early ? 'before' : 'after'} replacing a future time`, async ({ page }) => {
    const { at, record, remove, revise } = calendar(page)
    const { original, url: entry } = await (early ? earlyResult : untilEntry)(page)
    await revise('11:00')
    await at('11:05')
    const url = entry ?? await record('10:00')
    await at('22:01')
    await verifyResult(page, original, '10:00', 1)
    if (!early) {
      const replacement = (await history(page)).slots.find(slot => slot.plannedAt === instant('21:00'))!
      await record('11:00', url)
      await verifyResult(page, replacement, '11:00', 1)
      await record('10:59', url)
      await verifyResult(page, original, '10:59', 1)
      await remove(url)
      await expectVisible(page.getByText('История тренировок пока пуста.'))
      await page.reload()
      await expect(page.getByText('Начато по расписанию — 0 из 1')).toBeVisible()
      const { slots, sessions } = await history(page)
      expect(sessions).toEqual([])
      expect(slots.find(slot => slot.id === original.id)).toMatchObject({ status: 'cancelled', linkedSessionId: null })
      expect(slots.filter(slot => slot.status !== 'cancelled')).toMatchObject([
        { id: replacement.id, status: 'missed', linkedSessionId: null },
      ])
    }
  })

  test(`correction ${early ? 'before' : 'after'} replacing the intermediate time`, async ({ page }) => {
    const { at, record, remove, setup, revise } = calendar(page)
    const original = await setup('18:00')
    await revise('20:00')
    const middle = (await history(page)).slots.find(slot => slot.plannedAt === instant('21:00'))!
    await at('20:05')
    const url = await record('19:00')
    await at('20:10')
    if (early) await record('20:05', url)
    await revise('20:30', 'Europe/Moscow', '22:00')
    await at('20:35')
    if (!early) await record('20:05', url)
    await at('22:01')
    await verifyResult(page, middle, '20:05', 2)
    await record('19:00', url)
    await verifyResult(page, original, '19:00', 1)
    await record('20:05', url)
    await verifyResult(page, middle, '20:05', 2)
    await remove(url)
    await expectVisible(page.getByText('История тренировок пока пуста.'))
    await page.reload()
    await expectVisible(page.getByText('Начато по расписанию — 0 из 2'))
    const { sessions, slots } = await history(page)
    expect(sessions).toEqual([])
    expect(slots.filter(slot => slot.status !== 'cancelled')).toHaveLength(2)
    expect(slots.every(slot => !slot.linkedSessionId)).toBe(true)
  })
}

test('explicit cancellation stays cancelled across a schedule replacement', async ({ page }) => {
  const { at, activate, record, setup, revise } = calendar(page)
  const original = await setup('09:00')
  await activate('Перенести занятие')
  await activate('Отменить это занятие')
  await expect(page.getByText(/Ближайшее занятие.*09.12/)).toBeVisible()
  await revise('11:00')
  await at('22:01')
  await record('10:00')
  await openTab(page, '/progress')
  await page.reload()
  await expect(page.getByText('Начато по расписанию — 0 из 1')).toBeVisible()
  const { sessions, slots } = await history(page)
  expect(sessions).toMatchObject([{ slotId: null }])
  expect(slots.find(slot => slot.id === original.id)).toMatchObject({ status: 'cancelled', linkedSessionId: null })
})

for (const removed of [false, true]) {
  test('manual entry after cancelling a replacement, weekday then removed: ' + removed, async ({ page }) => {
    const { at, activate, setup, revise, record } = calendar(page)
    const original = await setup('09:00')
    await revise('20:00')
    await at('20:03')
    await activate('Перенести занятие')
    await activate('Отменить это занятие')
    await expect(page.getByText(/Ближайшее занятие.*09.12/)).toBeVisible()
    const cancelled = (await history(page)).slots.find(slot => slot.plannedAt === instant('21:00'))!
    if (removed) await revise('20:04', 'Europe/Moscow', '21:00', '2')
    await at('20:06')
    await record('20:05')
    await openTab(page, '/progress')
    for (const reload of [false, true]) {
      if (reload) await page.reload()
      await expect(weekText(page)).toHaveText('Начато по расписанию — ' + (removed ? 1 : 0) + ' из 1')
      const { slots, sessions } = await history(page)
      expect(sessions).toMatchObject([{ slotId: removed ? original.id : null }])
      expect(slots).toHaveLength(2)
      expect(ordered(slots)).toMatchObject([{ id: original.id, status: removed ? 'completed' : 'missed', linkedSessionId: removed ? sessions[0].id : null }])
      expect(slots.find(slot => slot.id === cancelled.id)).toMatchObject({ status: 'cancelled', linkedSessionId: null })
    }
  })
}

for (const scenario of ['before revision', 'after revision', 'second before edit', 'second after edit']) {
  test('correct to revision boundary: ' + scenario, async ({ page }) => {
    const { at, record, remove, revise } = calendar(page)
    const { original, url: early } = await (scenario === 'before revision' ? earlyResult : untilEntry)(page)
    await revise('11:00')
    await at('11:05')
    const url = early ?? await record('10:00')
    const { sessions: [first], revisions } = await history(page)
    expect(first.slotId).toBe(original.id)
    const revision = revisions.find(item => item.revision === 2)!
    expect(revision.effectiveFrom).toBe(instant('11:00'))
    if (scenario === 'second before edit') {
      await at('11:07')
      await record('11:06')
    }
    await at('11:10')
    await record('11:00', url)
    if (scenario === 'second after edit') {
      await at('11:11')
      await record('11:06')
    }
    const two = scenario.startsWith('second')
    await at(two ? '21:01' : '19:01')
    await openTab(page, '/progress')
    await page.reload()
    const summary = weekText(page)
    await expectVisible(summary)
    const { sessions, slots } = await history(page)
    expect.soft(await summary.textContent()).toBe(two ? 'Начато по расписанию — 1 из 1' : 'Пока нет прошедших тренировок')
    expect(sessions).toHaveLength(two ? 2 : 1)
    if (two) expect(sessions.find(item => item.id !== first.id)).toMatchObject({ startedAt: instant('11:06'), slotId: null })
    const active = slots.filter(slot => slot.status !== 'cancelled')
    expect.soft(active).toMatchObject([{
      plannedAt: instant('21:00'), scheduleRevisionId: revision.id, linkedSessionId: first.id, status: 'completed',
    }])
    expect(slots.filter(slot => slot.linkedSessionId)).toHaveLength(1)
    expect(sessions.find(item => item.id === first.id)).toMatchObject({ startedAt: instant('11:00'), slotId: active[0].id })

    await at('21:02')
    for (const [time, expected] of [['10:59', original], ['11:00', active[0]]] as const) {
      await record(time, url)
      await openTab(page, '/progress')
      await page.reload()
      await expect(summary).toHaveText('Начато по расписанию — 1 из 1')
      const corrected = await history(page)
      expect(corrected.sessions.find(item => item.id === first.id)).toMatchObject({ slotId: expected.id })
      expect(corrected.slots.filter(slot => slot.linkedSessionId)).toMatchObject([
        { id: expected.id, linkedSessionId: first.id, status: 'completed' },
      ])
      expect(corrected.slots).toHaveLength(2)
    }
    await remove(url)
    await expect(summary).toHaveText('Начато по расписанию — 0 из 1')
    await page.reload()
    await expect(summary).toHaveText('Начато по расписанию — 0 из 1')
    const after = await history(page)
    expect(after.sessions).toHaveLength(two ? 1 : 0)
    if (two) expect(after.sessions[0]).toMatchObject({ startedAt: instant('11:06'), slotId: null })
    expect(after.slots.every(slot => !slot.linkedSessionId)).toBe(true)
    expect(after.slots.filter(slot => slot.status !== 'cancelled')).toMatchObject([{ id: active[0].id, status: 'missed' }])
  })
}

function revisedEntry(weekday: string) {
  return prepared('Изменить расписание', async (page: Page) => {
    const entry = await earlyResult(page)
    const { sessions: [first] } = await history(page)
    expect(first.slotId).toBe(entry.original.id)
    await calendar(page).revise('11:00', 'Europe/Moscow', '21:00', weekday)
    return { ...entry, first }
  })
}

const removedMonday = revisedEntry('2')
const changedMonday = revisedEntry('1')

for (const removed of [false, true]) {
  const earlyEntry = removed ? removedMonday : changedMonday

  for (const route of ['direct', 'another date', 'reenter', 'late entry']) {
    test(`revisit schedule boundary via ${route}, weekday removed: ${removed}`, async ({ page }) => {
      const { at, record, remove, revise } = calendar(page)
      const { original, url: early } = await (route === 'late entry' ? untilEntry : earlyEntry)(page)
      if (!early) await revise('11:00', 'Europe/Moscow', '21:00', removed ? '2' : '1')
      await at('11:05')
      let url = early ?? await record('10:00')
      if (route === 'another date') await record('10:00', url, '2026-12-06')
      if (route === 'reenter') {
        await remove(url)
        await expectVisible(page.getByText('История тренировок пока пуста.'))
      }
      await page.reload()
      url = await record('11:00', route === 'reenter' ? undefined : url)
      await at('19:01')
      const summary = weekText(page)
      let replacement: string | undefined
      for (const time of ['11:00', '10:59', '11:01']) {
        if (time !== '11:00') await record(time, url)
        await openTab(page, '/progress')
        await page.reload()
        await expectVisible(summary)
        const { slots, sessions, revisions } = await history(page)
        const old = time === '10:59'
        const current = revisions.find(item => item.revision === 2)!
        const active = slots.filter(slot => slot.status !== 'cancelled')
        expect.soft(await summary.textContent()).toBe(old ? 'Начато по расписанию — 1 из 1' : 'Пока нет прошедших тренировок')
        expect.soft(slots).toHaveLength(removed ? 1 : 2)
        expect.soft(slots.find(slot => slot.id === original.id)).toMatchObject({
          linkedSessionId: old ? sessions[0].id : null, status: old ? 'completed' : 'cancelled',
        })
        if (!old && removed) {
          expect.soft(active).toEqual([])
          expect.soft(sessions).toMatchObject([{ startedAt: instant(time), slotId: null }])
        } else {
          if (!old) replacement ??= active[0]?.id
          const id = old ? original.id : replacement
          expect.soft(active).toMatchObject([{
            id, scheduleRevisionId: old ? original.scheduleRevisionId : current.id,
            plannedAt: instant(old ? '19:00' : '21:00'), status: 'completed', linkedSessionId: sessions[0].id,
          }])
          expect.soft(sessions).toMatchObject([{ startedAt: instant(time), slotId: id }])
        }
      }
    })
  }
}

for (const early of [true, false]) {
  test(`replay several calendars with ${early ? 'retained' : 'retrospective'} result`, async ({ page }) => {
    const { at, record, revise } = calendar(page)
    const { original, url: entry } = await (early ? earlyResult : untilEntry)(page)
    await revise('11:00', 'Europe/Moscow', '21:00', '2')
    await revise('12:00', 'Asia/Tokyo')
    await revise('13:00', 'Europe/Moscow', '22:00')
    await at('13:05')
    const url = entry ?? await record('10:00')
    await record('10:00', url, '2026-12-06')
    await at('22:01')
    const ids = new Map([[1, original.id]])
    for (const [time, revision, planned] of [
      ['12:00', 3, '15:00'], ['13:00', 4, '22:00'], ['11:00', 2, null],
      ['10:59', 1, '19:00'], ['12:59', 3, '15:00'], ['13:01', 4, '22:00'],
    ] as const) {
      await record(time, url)
      await openTab(page, '/progress')
      await page.reload()
      await expect(page.getByText(/Начато по расписанию/)).toHaveText(
        'Начато по расписанию — ' + (planned ? '1' : '0') + ' из 1',
      )
      const { slots, sessions, revisions } = await history(page)
      expect(slots).toHaveLength(3)
      expect(slots.filter(slot => slot.status !== 'cancelled')).toHaveLength(1)
      const version = revisions.find(item => item.revision === revision)!
      const target = slots.find(slot => slot.scheduleRevisionId === version.id)
      if (planned) {
        expect(target).toMatchObject({
          plannedAt: instant(planned), timezone: version.timezone, linkedSessionId: sessions[0].id, status: 'completed',
        })
        if (!ids.has(revision)) ids.set(revision, target!.id)
      } else expect(target).toBeUndefined()
      expect(sessions).toMatchObject([{ startedAt: instant(time), slotId: ids.get(revision) ?? null }])
      expect(slots.filter(slot => slot.linkedSessionId)).toHaveLength(planned ? 1 : 0)
    }
  })
}

test('reentering a result never reopens an explicitly cancelled released slot', async ({ page }) => {
  const { at, activate, record } = calendar(page)
  const { original, url } = await changedMonday(page)
  await at('11:05')
  await record('10:00', url, '2026-12-06')
  await page.goto('/')
  await page.getByText('Расписание по неделям').click()
  await activate('Изменить занятие 07.12.2026, 19:00')
  await activate('Отменить это занятие')
  await expectVisible(page.getByRole('button', { name: 'Изменить расписание' }))
  await page.reload()
  expect((await history(page)).slots).toMatchObject([{ id: original.id, status: 'cancelled', linkedSessionId: null }])
  for (const time of ['11:00', '10:59']) {
    await record(time, url)
    await page.reload()
    const { slots, sessions } = await history(page)
    expect(sessions).toMatchObject([{ startedAt: instant(time), slotId: null }])
    expect(slots).toMatchObject([{ id: original.id, status: 'cancelled', linkedSessionId: null }])
  }
})

for (const route of ['directly', 'via boundary', 'by deletion']) {
  test('move workout off removed Monday ' + route, async ({ page }) => {
    const { at, record, remove } = calendar(page)
    const { original, url, first } = await removedMonday(page)
    const revised = await history(page)
    expect(revised.revisions.find(item => item.revision === 2)?.effectiveFrom).toBe(instant('11:00'))
    expect(revised.slots).toMatchObject([{ id: original.id, status: 'completed', linkedSessionId: first.id }])
    const summary = weekText(page)
    async function checkReleased(deleted: boolean) {
      await expect(summary).toHaveText('Пока нет прошедших тренировок')
      const { slots, sessions, revisions } = await history(page)
      expect(revisions).toEqual(revised.revisions)
      expect(sessions).toMatchObject(deleted ? [] : [{
        id: first.id, localDate: '2026-12-06', startedAt: Date.parse('2026-12-06T10:00:00+03:00'), slotId: null,
      }])
      expect(slots).toMatchObject([{
        ...original, status: 'cancelled', linkedSessionId: null, supersededAt: instant('11:00'),
      }])
    }
    await at('11:10')
    if (route === 'via boundary') {
      await record('11:00', url)
      expect((await history(page)).sessions).toMatchObject([{ id: first.id, slotId: null }])
      await record('10:00', url)
      expect((await history(page)).sessions).toMatchObject([{ id: first.id, slotId: original.id }])
    }
    if (route !== 'by deletion') {
      await record('10:00', url, '2026-12-06')
      await at('19:01')
      await openTab(page, '/progress')
      await checkReleased(false)
      await page.reload()
      await checkReleased(false)
      await record('10:00', url)
      await verifyResult(page, original, '10:00', 1)
      expect((await history(page)).sessions).toMatchObject([{ id: first.id }])
    }
    await remove(url)
    await expectVisible(page.getByText('История тренировок пока пуста.'))
    await at('19:02')
    await page.reload()
    await checkReleased(true)
  })
}

for (const bounce of [false, true]) {
  test('release retained time after date edit, cross boundary first: ' + bounce, async ({ page }) => {
    const { at, record, remove } = calendar(page)
    const { original, url, first } = await changedMonday(page)
    await at('11:10')
    let alternative: string | undefined
    async function crossBoundary() {
      await record('11:00', url)
      const { slots, sessions } = await history(page)
      const replacement = slots.find(slot => slot.plannedAt === instant('21:00'))!
      alternative ??= replacement.id
      expect(replacement).toMatchObject({ id: alternative, linkedSessionId: first.id, status: 'completed' })
      expect(sessions).toMatchObject([{ id: first.id, slotId: alternative }])
      expect(slots).toHaveLength(2)
      await record('10:00', url)
      expect((await history(page)).sessions).toMatchObject([{ id: first.id, slotId: original.id }])
    }
    if (bounce) await crossBoundary()
    await record('10:00', url, '2026-12-06')
    await at('19:01')
    async function released(deleted: boolean) {
      await openTab(page, '/progress')
      await page.reload()
      const summary = weekText(page)
      await expectVisible(summary)
      expect.soft(await summary.textContent()).toBe('Начато по расписанию — 0 из 1')
      const { slots, sessions } = await history(page)
      expect(sessions).toMatchObject(deleted ? [] : [{ id: first.id, slotId: null }])
      expect(slots.every(slot => !slot.linkedSessionId)).toBe(true)
      expect(slots.filter(slot => slot.status !== 'cancelled')).toMatchObject([
        { id: original.id, status: 'missed', plannedAt: original.plannedAt },
      ])
    }
    await released(false)
    await record('10:00', url)
    await verifyResult(page, original, '10:00', 1)
    await crossBoundary()
    await remove(url)
    await expectVisible(page.getByText('История тренировок пока пуста.'))
    await released(true)
  })
}

for (const route of ['direct', 'boundary', 'delete', 'late entry']) {
  test('release Tuesday in Tokyo after removing Monday: ' + route, async ({ page }) => {
    const { at, record, remove, revise } = calendar(page)
    const { original, url: entry } = await (route !== 'late entry' ? earlyResult : untilEntry)(page)
    await revise('11:00', 'Asia/Tokyo', '21:00', '2')
    await at('11:10')
    const url = entry ?? await record('10:00')
    if (route === 'boundary') {
      await record('11:00', url)
      await record('10:00', url)
    }
    if (route === 'delete') {
      await remove(url)
      await expectVisible(page.getByText('История тренировок пока пуста.'))
    } else await record('10:00', url, '2026-12-06')
    await openTab(page, '/progress')
    await page.reload()
    await expect(page.getByText('Пока нет прошедших тренировок')).toBeVisible()
    const { slots, revisions } = await history(page)
    expect(slots).toMatchObject([{ id: original.id, status: 'cancelled', linkedSessionId: null }])
    const tuesday = await history(page, '2026-12-08')
    expect(tuesday.slots).toMatchObject([{
      timezone: 'Asia/Tokyo', plannedAt: Date.parse('2026-12-08T21:00:00+09:00'),
      scheduleRevisionId: revisions.find(item => item.revision === 2)!.id, status: 'planned', linkedSessionId: null,
    }])
    await page.clock.setFixedTime(new Date('2026-12-08T21:01:00+09:00'))
    await page.reload()
    await expect(page.getByText('Начато по расписанию — 0 из 1')).toBeVisible()
    expect((await history(page, '2026-12-08')).slots).toMatchObject([
      { id: tuesday.slots[0].id, status: 'missed', linkedSessionId: null },
    ])
  })
}

test('cancelling after a round trip also keeps the generated alternative inactive', async ({ page }) => {
  const { at, activate, record } = calendar(page)
  const { original, url } = await changedMonday(page)
  await at('11:10')
  await record('11:00', url)
  await record('10:00', url)
  await record('10:00', url, '2026-12-06')
  await page.goto('/')
  await page.getByText('Расписание по неделям').click()
  await activate('Изменить занятие 07.12.2026, 19:00')
  await activate('Отменить это занятие')
  await expectVisible(page.getByRole('button', { name: 'Изменить расписание' }))
  for (const time of ['11:00', '10:00']) {
    await record(time, url)
    await page.reload()
    const { slots, sessions } = await history(page)
    expect(sessions).toMatchObject([{ startedAt: instant(time), slotId: null }])
    expect(slots).toHaveLength(2)
    expect(slots.some(slot => slot.id === original.id)).toBe(true)
    expect(slots.every(slot => slot.status === 'cancelled' && !slot.linkedSessionId)).toBe(true)
  }
})

for (const [firstTime, change, release] of [['09:00', '12:00', '12:10'], ['12:00', '13:00', '13:10']]) {
  for (const bounce of [false, true]) {
    test('release retained schedule across ' + firstTime + ' revision, cross boundary first: ' + bounce, async ({ page }) => {
      const { at, record, remove, revise } = calendar(page)
      const { original, url } = await earlyResult(page)
      await revise('11:00', 'Europe/Moscow', firstTime)
      await at('11:10')
      if (bounce) {
        await record('11:00', url)
        await record('10:00', url)
      }
      await revise(change, 'Europe/Moscow', '21:00')
      await at(release)
      await record('10:00', url, '2026-12-06')
      await at('19:01')
      await openTab(page, '/progress')
      await page.reload()
      const summary = weekText(page)
      await expectVisible(summary)
      expect.soft(await summary.textContent()).toBe('Начато по расписанию — 0 из 1')
      const { slots } = await history(page)
      expect(slots.filter(slot => slot.status !== 'cancelled')).toMatchObject([
        { id: original.id, status: 'missed', plannedAt: original.plannedAt, linkedSessionId: null },
      ])
      await record('10:00', url)
      expect((await history(page)).sessions).toMatchObject([{ slotId: original.id }])
      await remove(url)
      await expectVisible(page.getByText('История тренировок пока пуста.'))
      await at('22:01')
      await page.reload()
      await expect(summary).toHaveText('Начато по расписанию — 0 из 1')
      expect((await history(page)).slots.filter(slot => slot.status !== 'cancelled'))
        .toMatchObject([{ id: original.id, status: 'missed', linkedSessionId: null }])
    })
  }
}

async function reviseMonday(page: Page, times: string[], change = '11:00') {
  const { at, activate } = calendar(page)
  await at(change)
  await openTab(page, '/')
  await activate('Изменить расписание')
  await page.getByLabel('Занятий в неделю').selectOption(String(times.length + 1))
  for (const [i, time] of [...times, '19:00'].entries()) {
    await page.getByLabel('День занятия ' + (i + 1)).selectOption(i === times.length ? '3' : '1')
    await page.getByLabel('Время занятия ' + (i + 1)).fill(time)
  }
  await activate('Сохранить расписание')
  await expectVisible(page.getByRole('button', { name: 'Изменить расписание' }))
}

for (const [change, ...times] of [
  ['11:00', '09:00'], ['11:00', '21:00', '22:00'], ['11:00', '22:00', '21:00'],
  ['11:00', '17:00', '19:00'], ['20:00', '21:00', '22:00'],
]) {
  const retained = prepared('Изменить расписание', async (page: Page) => {
    const entry = await (change === '20:00' ? changedMonday : earlyResult)(page)
    await reviseMonday(page, times, change)
    return entry
  })
  for (const bounce of [false, true, ...(change === '20:00' ? ['via noon'] : [])]) {
    test('release retained schedule at ' + change + ' ' + times.join('/') + ', cross boundary first: ' + bounce, async ({ page }) => {
      const { at, record, remove, revise } = calendar(page)
      const noon = bounce === 'via noon'
      const { original, url } = await (noon ? earlyResult : retained)(page)
      if (noon) {
        await revise('11:00', 'Europe/Moscow', '12:00')
        await at('11:15')
        await record('11:00', url)
        await reviseMonday(page, times, change)
      }
      const extra = times.includes('17:00') ? '17:00' : '22:00'
      const independent = (await history(page)).slots.find(slot => slot.plannedAt === instant(extra))
      if (times.length > 1) expect(independent).toMatchObject({ status: 'planned', linkedSessionId: null })
      await at(change === '20:00' ? '20:05' : '11:10')
      if (bounce) {
        if (!noon) await record('11:00', url)
        await record('10:00', url)
        expect((await history(page)).sessions).toMatchObject([{ slotId: original.id }])
      }
      if (change === '20:00') await at('20:10')
      await record('10:00', url, '2026-12-06')
      await at(times.length === 1 ? '19:01' : '22:01')
      await openTab(page, '/progress')
      await page.reload()
      const summary = weekText(page)
      await expectVisible(summary)
      expect.soft(await summary.textContent()).toBe('Начато по расписанию — 0 из ' + times.length)
      const { slots, sessions } = await history(page)
      expect(sessions).toMatchObject([{ slotId: null }])
      expect(slots.every(slot => !slot.linkedSessionId)).toBe(true)
      const active = ordered(slots)
      const expected = [original, ...(independent ? [independent] : [])].sort((a, b) => a.plannedAt - b.plannedAt)
      expect(active).toMatchObject(expected.map(({ id, plannedAt }) => ({ id, plannedAt, status: 'missed' })))
      await record('10:00', url)
      expect((await history(page)).sessions).toMatchObject([{ slotId: original.id }])
      await remove(url)
      await expectVisible(page.getByText('История тренировок пока пуста.'))
      await page.reload()
      await expect(summary).toHaveText('Начато по расписанию — 0 из ' + times.length)
      const deleted = await history(page)
      expect(deleted.sessions).toEqual([])
      expect(deleted.slots.filter(slot => slot.status !== 'cancelled').map(slot => slot.id).sort())
        .toEqual(expected.map(slot => slot.id).sort())
    })
  }
}

for (const [change, ...times] of [
  ['11:00', '21:00', '22:00'], ['11:00', '22:00', '21:00'], ['20:00', '21:00', '22:00'],
]) {
  test('partial workout keeps independent Monday time at ' + change + ' ' + times.join('/'), async ({ page }) => {
    const { at, activate, setup } = calendar(page)
    const original = await setup('10:00')
    for (const name of ['Начать', 'Готов', 'Разминка выполнена']) await activate(name)
    await page.getByRole('spinbutton').fill('1')
    await activate('Подтвердить подход')
    await expect(page.getByRole('timer')).toBeVisible()
    await activate('Завершить досрочно')
    await activate('Сохранить итог')
    await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
    await reviseMonday(page, times, change)
    const { slots, sessions } = await history(page)
    expect(sessions).toMatchObject([{ slotId: original.id, status: 'partial' }])
    const extra = slots.find(slot => slot.plannedAt === instant('22:00'))
    expect.soft(extra).toMatchObject({ status: 'planned', linkedSessionId: null })
    const replacement = slots.find(slot => slot.plannedAt === instant('21:00'))
    if (change === '20:00') expect.soft(replacement).toMatchObject({ status: 'cancelled', covered: true })
    await openTab(page, '/progress')
    await page.getByRole('list', { name: 'История тренировок' }).getByRole('link').click()
    await activate('Удалить тренировку')
    await activate('Подтвердить удаление')
    await expectVisible(page.getByText('История тренировок пока пуста.'))
    await at('22:01')
    await page.reload()
    const summary = page.getByText(/Начато по расписанию/)
    await expectVisible(summary)
    expect.soft(await summary.textContent()).toBe('Начато по расписанию — 0 из ' + (change === '20:00' ? 3 : 2))
    const deleted = await history(page)
    expect(deleted.sessions).toEqual([])
    expect(ordered(deleted.slots))
      .toMatchObject([
        { id: original.id, plannedAt: instant('19:00'), status: 'missed', linkedSessionId: null },
        ...(change === '20:00' ? [
          { id: replacement?.id, plannedAt: instant('21:00'), status: 'missed', linkedSessionId: null },
        ] : []),
        { id: extra?.id, plannedAt: instant('22:00'), status: 'missed', linkedSessionId: null },
      ])
  })
}

for (const bounce of [false, true, 'date']) {
  const corrected = prepared('Исправить запись', async (page: Page) => {
    const entry = await removedMonday(page)
    const { at, record } = calendar(page)
    const date = bounce === 'date'
    await at(date ? '11:15' : '11:10')
    await record(date ? '10:00' : '11:00', entry.url, date ? '2026-12-06' : monday)
    expect((await history(page)).sessions).toMatchObject([{ id: entry.first.id, slotId: null }])
    if (date) await at('11:16')
    await record('10:00', entry.url)
    expect((await history(page)).sessions).toMatchObject([{ id: entry.first.id, slotId: entry.original.id }])
    return entry
  })
  const changes = ['18:59', '19:00', ...(bounce === 'date' ? [] : ['20:00', '20:05', '20:06'])]
  for (const change of changes) {
    test('return Monday at ' + change + ', intermediate correction: ' + bounce, async ({ page }) => {
      const { at, record, revise } = calendar(page)
      const { original, url, first } = await (bounce ? corrected : removedMonday)(page)
      if (change === '20:06') {
        await revise('13:00')
        await revise('17:00', 'Europe/Moscow', '21:00', '2')
      }
      if (change === '20:05') await reviseMonday(page, ['20:30', '21:30'], '20:00')
      await reviseMonday(page, ['21:00', '22:00'], change)
      const revised = await history(page)
      expect(revised.sessions).toMatchObject([{ id: first.id, slotId: original.id }])
      expect(revised.slots.find(slot => slot.id === original.id)).toMatchObject({ linkedSessionId: first.id })
      const extra = revised.slots.find(slot => slot.plannedAt === instant('22:00'))!
      expect(extra).toMatchObject({ status: 'planned', linkedSessionId: null })
      await at('20:10')
      await record('10:00', url, '2026-12-06')
      const retained = change === '18:59'
      const released = await history(page)
      const returned = released.slots.filter(slot => slot.plannedAt === instant('21:00'))
      const start = retained ? original : returned.find(slot => slot.scheduleRevisionId === extra.scheduleRevisionId)!
      if (!retained) expect(start).toMatchObject({ status: 'planned', linkedSessionId: null, restoredFor: original.id })
      if (change === '20:06') {
        expect(returned.filter(slot => slot.id !== start.id)).toMatchObject([{
          status: 'cancelled', linkedSessionId: null, supersededAt: instant('17:00'),
        }])
      }
      if (change === '18:59' || change === '19:00') {
        await at('20:11')
        await openTab(page, '/progress')
        for (const reload of [false, true]) {
          if (reload) await page.reload()
          const summary = weekText(page)
          expect.soft(await summary.textContent()).toBe(retained ? 'Начато по расписанию — 0 из 1' : 'Пока нет прошедших тренировок')
          const { slots, sessions } = await history(page)
          expect.soft(sessions).toMatchObject([{ id: first.id, slotId: null }])
          expect.soft(ordered(slots))
            .toMatchObject([start, extra].map(({ id, plannedAt }) => ({ id, plannedAt, linkedSessionId: null })))
        }
      }
      await at('22:01')
      if (change === '18:59' || change === '19:00') {
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      }
      await openTab(page, '/progress')
      for (const reload of [false, true]) {
        if (reload) await page.reload()
        await expectVisible(page.getByText('Начато по расписанию — 0 из 2'))
        const { slots, sessions } = await history(page)
        expect(sessions).toMatchObject([{ id: first.id, slotId: null, startedAt: Date.parse('2026-12-06T10:00+03:00') }])
        expect(slots.every(slot => slot.linkedSessionId === null)).toBe(true)
        expect(slots.find(slot => slot.id === original.id)?.status).toBe(retained ? 'missed' : 'cancelled')
        expect(ordered(slots))
          .toMatchObject([start, extra].map(({ id, plannedAt }) => ({ id, plannedAt, status: 'missed' })))
      }
    })
  }
}

const recovery = prepared('Изменить расписание', async (page: Page) => {
  const { at, activate, setup } = calendar(page)
  const mondaySlot = await setup('18:00')
  const { slots: [original] } = await history(page, '2026-12-09')
  for (const name of ['Начать', 'Готов', 'Разминка выполнена']) await activate(name)
  await at('19:10')
  await page.getByRole('spinbutton').fill('0')
  await activate('Подтвердить подход')
  await expect(page.getByRole('timer')).toBeVisible()
  await at('21:00')
  await activate('Завершить досрочно')
  await activate('Сохранить итог')
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await expect(page.getByText(/19:00.*19:10/)).toBeVisible()
  const { sessions: [first] } = await history(page)
  expect(first.slotId).toBe(mondaySlot.id)
  return { mondaySlot, original, first }
})

for (const change of [
  '18:59', '19:00', '19:05', '19:10', '19:11', 'repeat', 'unchanged', 'start', 'reverse',
  'manual', 'manual late', 'manual boundary', 'manual corrected', 'manual date',
]) {
  test('two Wednesday times across recovery: ' + change, async ({ page }) => {
    const { activate } = calendar(page)
    const { mondaySlot, original, first } = await recovery(page)
    const date = '2026-12-09'
    const instant = (time: string) => Date.parse(date + 'T' + time + ':00+03:00')
    const wednesday = () => history(page, date)
    async function revise(time: string, a: string, b: string) {
      await page.clock.setFixedTime(new Date(instant(time)))
      await activate('Изменить расписание')
      await page.getByLabel('Занятий в неделю').selectOption('3')
      await page.getByLabel('День занятия 1').selectOption('3')
      await page.getByLabel('Время занятия 1').fill(a)
      await page.getByLabel('Время занятия 2').fill(b)
      await page.getByLabel('День занятия 3').selectOption('5')
      await activate('Сохранить расписание')
      await expectVisible(page.getByRole('button', { name: 'Изменить расписание' }))
    }
    if (change === 'repeat') await revise('19:03', '20:00', '21:30')
    if (change === 'manual boundary') await revise('19:10', '21:00', '22:00')
    else if (change === 'reverse') await revise('19:05', '22:00', '21:00')
    else await revise(change.includes(':') ? change : '19:05', change === 'unchanged' ? '19:00' : '21:00', '22:00')
    const revised = await wednesday()
    const active = ordered(revised.slots)
    const early = change === '18:59'
    const late = change === '19:11'
    const times = early ? ['21:00', '22:00'] : late ? ['19:00', '21:00', '22:00'] : ['19:00', '22:00']
    expect(active.map(slot => slot.plannedAt)).toEqual(times.map(instant))
    expect(revised.slots.find(slot => slot.id === original.id)).toMatchObject({
      status: early ? 'cancelled' : late ? 'missed' : 'planned', linkedSessionId: null,
    })
    if (change === 'start') {
      await page.clock.setFixedTime(new Date(instant('19:10')))
      await page.reload()
      await expect(page.getByText(/Ближайшее занятие.*09.12.*19:00/)).toBeVisible()
      for (const name of ['Начать', 'Готов', 'Разминка выполнена']) await activate(name)
      await expect(page.getByRole('spinbutton')).toBeVisible()
      const { slots, sessions } = await wednesday()
      const linked = sessions.filter(session => session.slotId === original.id)
      expect(linked).toHaveLength(1)
      expect(slots.filter(slot => slot.linkedSessionId)).toMatchObject([{ id: original.id, linkedSessionId: linked[0].id }])
      await page.getByRole('spinbutton').fill('0')
      await activate('Подтвердить подход')
      await expect(page.getByRole('timer')).toBeVisible()
      await activate('Завершить досрочно')
      await activate('Сохранить итог')
    }
    if (change === 'start' || change.startsWith('manual')) {
      const time = change === 'manual late' ? '19:11' : '19:10'
      await page.clock.setFixedTime(new Date(instant(time)))
      if (change !== 'start') {
        const { record } = calendar(page)
        if (change === 'manual corrected' || change === 'manual date') {
          const url = await record(change === 'manual date' ? time : '19:09', undefined, date)
          const entry = (await wednesday()).sessions.find(item => item.id !== first.id)!
          expect(entry.slotId).toBe(change === 'manual date' ? original.id : active[1].id)
          if (change === 'manual date') await record(time, url, '2026-12-08')
          await record(time, url, date)
          expect((await wednesday()).sessions.find(item => item.id === entry.id)?.slotId).toBe(original.id)
        } else await record(time, undefined, date)
      }
      const second = (await wednesday()).sessions.find(item => item.id !== first.id)!
      for (const [clock, total] of [['19:12', '2'], ['22:01', '3']]) {
        await page.clock.setFixedTime(new Date(instant(clock)))
        if (total === '2') await openTab(page, '/progress')
        else await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
        for (const reload of [false, true]) {
          if (reload) await page.reload()
          await expect.soft(page.getByText(/Начато по расписанию/)).toHaveText('Начато по расписанию — 2 из ' + total)
          const { slots, sessions } = await wednesday()
          expect.soft(sessions.filter(item => item.id !== first.id)).toMatchObject([
            { id: second.id, startedAt: instant(time), slotId: original.id },
          ])
          expect.soft(ordered(slots))
            .toMatchObject([{ id: original.id, linkedSessionId: second.id }, { id: active[1].id, linkedSessionId: null }])
        }
      }
      return
    }
    await page.clock.setFixedTime(new Date(instant('22:01')))
    await openTab(page, '/progress')
    for (const reload of [false, true]) {
      if (reload) await page.reload()
      await expect(page.getByText('Начато по расписанию — 1 из ' + (times.length + 1))).toBeVisible()
      const { slots, sessions } = await wednesday()
      expect(sessions).toMatchObject([{ id: first.id, slotId: mondaySlot.id, status: 'partial' }])
      expect((await history(page)).slots).toMatchObject([{ id: mondaySlot.id, linkedSessionId: first.id }])
      expect(ordered(slots))
        .toMatchObject(active.map(({ id, plannedAt }) => ({ id, plannedAt, status: 'missed', linkedSessionId: null })))
    }
  })
}

for (const bounce of [false, true]) {
  test('release the same Monday slot after a third revision, intermediate correction: ' + bounce, async ({ page }) => {
    const { at, record, revise } = calendar(page)
    const { original, url } = await earlyResult(page)
    const { id } = (await history(page)).sessions[0]
    await revise('11:00', 'Europe/Moscow', '12:00')
    if (bounce) {
      await at('11:15')
      await record('11:00', url)
      const intermediate = await history(page)
      const noon = intermediate.slots.find(slot => slot.plannedAt === instant('12:00'))!
      expect(intermediate.sessions).toMatchObject([{ id, slotId: noon.id }])
    }
    await revise('13:00', 'Europe/Moscow', '15:00')
    if (bounce) {
      await at('13:05')
      await record('10:00', url)
    }
    expect((await history(page)).sessions).toMatchObject([{ id, slotId: original.id }])
    await at('13:10')
    await record('10:00', url, '2026-12-06')
    await at('19:01')
    await openTab(page, '/progress')
    for (const reload of [false, true]) {
      if (reload) await page.reload()
      await expect(weekText(page)).toBeVisible()
      expect.soft(await weekText(page).textContent()).toBe('Начато по расписанию — 0 из 1')
      const { slots, sessions } = await history(page)
      expect.soft(sessions).toMatchObject([{ id, slotId: null, localDate: '2026-12-06' }])
      expect.soft(slots.filter(slot => slot.linkedSessionId)).toEqual([])
      expect.soft(ordered(slots)).toMatchObject([
        { id: original.id, status: 'missed', plannedAt: instant('19:00'), linkedSessionId: null },
      ])
    }
  })
}

const revisedOnlyWednesday = prepared('Изменить расписание', async (page: Page) => {
  const { setup, at, revise, activate } = calendar(page)
  const original = await setup('18:00')
  await revise('20:00')
  const latest = (await history(page)).slots.find(slot => slot.plannedAt === instant('21:00'))!
  await at('21:10')
  await activate('Изменить расписание')
  await page.getByLabel('Время занятия 2').fill('20:00')
  await activate('Сохранить расписание')
  await expectVisible(page.getByRole('button', { name: 'Изменить расписание' }))
  expect((await history(page)).revisions).toHaveLength(3)
  return { original, latest }
})

for (const route of ['ordinary', 'manual']) {
  test('starts the same Monday slot after an unrelated Wednesday edit: ' + route, async ({ page }) => {
    const { at, record, activate } = calendar(page)
    const { original, latest } = await revisedOnlyWednesday(page)
    await at('21:15')
    if (route === 'manual') {
      await record('21:15')
    } else {
      await page.reload()
      await expect.soft(page.getByText(/Ближайшее занятие по расписанию.*07.12.*21:00/)).toBeVisible()
      for (const name of ['Начать', 'Готов', 'Разминка выполнена']) await activate(name)
      await page.getByRole('spinbutton').fill('3')
      await activate('Подтвердить подход')
      await expect(page.getByRole('timer')).toBeVisible()
      await activate('Завершить досрочно')
      await activate('Сохранить итог')
    }
    const { id } = (await history(page)).sessions[0]
    await openTab(page, '/progress')
    for (const reload of [false, true]) {
      if (reload) await page.reload()
      await expect(weekText(page)).toHaveText('Начато по расписанию — 1 из 2')
      const { slots, sessions } = await history(page)
      expect.soft(sessions).toMatchObject([{ id, slotId: latest.id, startedAt: instant('21:15') }])
      expect.soft(slots.find(slot => slot.id === original.id)).toMatchObject({
        status: 'missed', linkedSessionId: null,
      })
      expect.soft(slots.filter(slot => slot.linkedSessionId)).toMatchObject([
        { id: latest.id, plannedAt: instant('21:00'), linkedSessionId: id },
      ])
    }
  })
}
