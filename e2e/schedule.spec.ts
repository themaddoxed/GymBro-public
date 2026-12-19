import { expect, test, type Locator, type Page } from '@playwright/test'
import type { Calibration, Profile, Session, SetLog } from '../src/storage/workoutRepository'
import type { ScheduleRevision, ScheduleSlot } from '../src/workout/schedule'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const at = (page: Page, iso: string) => page.clock.setFixedTime(new Date(iso))

// IndexedDB updates often finish between Playwright's default assertion retries.
async function expectVisible(locator: Locator) {
  await expect.poll(() => locator.isVisible(), {
    intervals: [5, 10],
    message: `Expected visible: ${locator}`,
  }).toBe(true)
}

const ready = (page: Page) => expectVisible(button(page, 'Изменить расписание'))

// Snapshot only the shared UI setup. Every test keeps its own fresh browser context.
function prepared<T, A extends unknown[]>(setup: (page: Page, ...args: A) => Promise<T>) {
  type State = Awaited<ReturnType<import('@playwright/test').BrowserContext['storageState']>>
  const cache = new Map<string, { state: State, time: number, url: string, value: T }>()
  return async (page: Page, ...args: A) => {
    const key = JSON.stringify(args)
    const saved = cache.get(key)
    if (saved) {
      await page.context().setStorageState(saved.state)
      await page.clock.setFixedTime(new Date(saved.time))
      await page.goto(saved.url)
      await ready(page)
      return structuredClone(saved.value)
    }
    const value = await setup(page, ...args)
    const state = await page.context().storageState({ indexedDB: true })
    const time = await page.evaluate(() => Date.now())
    cache.set(key, { state, time, url: page.url(), value: structuredClone(value) })
    return value
  }
}

async function read(page: Page) {
  return page.evaluate(async () => {
    const get = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await get(indexedDB.open('gymbro'))
    try {
      const tx = db.transaction(['scheduleSlots', 'scheduleRevisions', 'sessions', 'setLogs'])
      const [slots, revisions, sessions, sets] = await Promise.all([
        get<ScheduleSlot[]>(tx.objectStore('scheduleSlots').getAll()),
        get<ScheduleRevision[]>(tx.objectStore('scheduleRevisions').getAll()),
        get<Session[]>(tx.objectStore('sessions').getAll()),
        get<SetLog[]>(tx.objectStore('setLogs').getAll()),
      ])
      return { slots: slots.sort((a, b) => a.plannedAt - b.plannedAt), revisions, sessions, sets }
    } finally { db.close() }
  })
}

async function setup(page: Page, iso = '2026-12-07T15:00Z') {
  await at(page, iso)
  await page.goto('/')
  await expectVisible(button(page, 'Настроить профиль'))
  await button(page, 'Настроить профиль').click()
}

async function save(page: Page) {
  await button(page, 'Сохранить профиль').click()
  await ready(page)
}

async function begin(page: Page) {
  for (const name of ['Начать', 'Готов', 'Разминка выполнена']) {
    await expectVisible(button(page, name))
    await button(page, name).click()
  }
  await expect(page.getByRole('spinbutton')).toBeVisible()
}

async function finish(page: Page) {
  for (const name of ['Завершить досрочно', 'Сохранить итог']) await button(page, name).click()
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await ready(page)
}

test('moves the same occurrence twice across a week, rejects collisions and keeps cancellation after reload', async ({ page }) => {
  await setup(page)
  await save(page)
  const { slots: [first, second] } = await read(page)
  await button(page, 'Перенести занятие').click()
  await page.getByLabel('Новая дата').fill('2026-12-09')
  await button(page, 'Сохранить перенос').click()
  await expect(page.getByRole('alert')).toHaveText('На этот день уже назначено занятие')
  await page.getByLabel('Новая дата').fill('2026-12-08')
  await button(page, 'Сохранить перенос').click()
  await expect(page.getByText(/Ближайшее занятие.*08.12/)).toBeVisible()
  await button(page, 'Перенести занятие').click()
  await page.getByLabel('Новая дата').fill('2026-12-15')
  await page.getByLabel('Новое время').fill('00:30')
  await button(page, 'Сохранить перенос').click()
  await expect(page.getByText(/Ближайшее занятие.*09.12/)).toBeVisible()
  await button(page, 'Перенести занятие').click()
  await button(page, 'Отменить это занятие').click()
  await expect(page.getByText(/Ближайшее занятие.*11.12/)).toBeVisible()
  await page.reload()
  await page.getByText('Расписание по неделям').click()
  await expect(page.getByText(/перенесено с/)).toHaveCount(0)
  await button(page, 'Следующая неделя').click()
  await expect(page.getByText(/15.12.*00:30.*перенесено с 07.12/)).toBeVisible()
  const { slots, sessions } = await read(page)
  expect(slots.filter(slot => slot.originalLocalDate === first.originalLocalDate)).toEqual([
    { ...first, plannedAt: Date.parse('2026-12-14T21:30Z'), movedFrom: first.plannedAt },
  ])
  expect(slots.find(slot => slot.id === second.id)?.status).toBe('cancelled')
  expect(sessions).toEqual([])
})

test('counts the first attempt once while active, paused and finished, excluding empty starts', async ({ page }) => {
  await setup(page)
  await save(page)
  const start = '2026-12-07T16:01Z'
  await at(page, start)
  await begin(page)
  const progress = await page.context().newPage()
  await at(progress, start)
  await progress.goto('/progress')
  const count = (value: number) => expect(progress.getByText(`Начато по расписанию — ${value} из 1`)).toBeVisible()
  await count(0)

  await page.getByRole('spinbutton').fill('0')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toBeVisible()
  await count(1)
  await button(page, 'Пауза').click()
  await expect(button(page, 'Продолжить тренировку')).toBeEnabled()
  await progress.reload()
  await count(1)
  await button(page, 'Продолжить тренировку').click()
  await finish(page)
  await progress.reload()
  await count(1)
})

test('an empty pause misses its slot but retains the link for a later attempt', async ({ page }) => {
  await setup(page)
  await page.getByLabel('Занятий в неделю').selectOption('2')
  await save(page)
  await begin(page)
  await button(page, 'Пауза').click()
  await expect(button(page, 'Продолжить тренировку')).toBeEnabled()
  const { slots: [monday, wednesday], sessions: [session] } = await read(page)
  expect(monday).toMatchObject({ status: 'planned', linkedSessionId: session.id })

  const later = '2026-12-15T12:00Z'
  await at(page, later)
  const progress = await page.context().newPage()
  await at(progress, later)
  await progress.goto('/progress')
  await button(progress, 'Предыдущая неделя').click()
  await expect(progress.getByText('Начато по расписанию — 0 из 2')).toBeVisible()
  await expect(progress.getByText('История тренировок пока пуста.')).toBeVisible()
  await expect(progress.getByText(/^09[.]12.*Пропущено/)).toBeVisible()
  await expect(progress.getByText(/^07[.]12.*Пропущено/)).toBeVisible()
  const paused = await read(progress)
  expect(paused.slots.slice(0, 2)).toEqual([monday, wednesday].map(slot => ({ ...slot, status: 'missed' })))
  expect(paused.sessions).toMatchObject([{ id: session.id, slotId: monday.id, status: 'paused' }])
  expect(paused.sets).toEqual([])

  await button(page, 'Продолжить тренировку').click()
  await page.getByRole('spinbutton').fill('0')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toBeVisible()
  await expect(progress.getByText('Начато по расписанию — 1 из 2')).toBeVisible()
  await expect(progress.getByText(/^07[.]12.*Пропущено/)).toHaveCount(0)
  await expect(progress.getByText('История тренировок пока пуста.')).toBeVisible()
  const resumed = await read(progress)
  expect(resumed.sessions).toMatchObject([{ id: session.id, slotId: monday.id, status: 'active' }])
  expect(resumed.slots.filter(slot => slot.originalLocalDate === monday.originalLocalDate)).toEqual([monday])
  expect(resumed.sets).toMatchObject([{ sessionId: session.id, attempted: true, actualReps: 0 }])
  await finish(page)
  await expect(progress.getByText(/^07[.]12.*Частично/)).toBeVisible()
  await expect(progress.getByText('Начато по расписанию — 1 из 2')).toBeVisible()
  await expect(progress.getByRole('list', { name: 'История тренировок' }).getByRole('listitem')).toHaveCount(1)
})

for (const linked of [true, false]) {
  test(`an open ${linked ? 'scheduled' : 'unscheduled'} pull delays Wednesday through the recovery boundary`, async ({ page }) => {
    await setup(page)
    if (!linked) await page.getByLabel('День занятия 1').selectOption('2')
    await save(page)
    await begin(page)
    const { slots: [first, wednesday], sessions: [session] } = await read(page)
    expect(session.slotId).toBe(linked ? first.id : null)
    await at(page, '2026-12-07T16:10Z')
    await page.getByRole('spinbutton').fill('0')
    await button(page, 'Подтвердить подход').click()
    await expect(page.getByRole('timer')).toBeVisible()
    await button(page, 'Пауза').click()
    await expect(button(page, 'Продолжить тренировку')).toBeEnabled()

    const progress = await page.context().newPage()
    async function check(time: string, passed: number, missed = false) {
      await at(progress, '2026-12-09T' + time + 'Z')
      await progress.goto('/progress')
      await expect(progress.getByText(`Начато по расписанию — ${linked ? 1 : 0} из ${passed}`)).toBeVisible()
      await expect(progress.getByText(missed ? /09.12.*Пропущено/ : /09.12.*По плану/)).toBeVisible()
      expect((await read(progress)).slots[1]).toEqual({ ...wednesday, status: missed ? 'missed' : 'planned' })
    }
    await check('16:05', 1)
    await check('16:09:59.999', 1)
    await check('16:10', 2)
    await at(page, '2026-12-09T16:10Z')
    await button(page, 'Продолжить тренировку').click()
    await finish(page)
    await check('16:10', 2)
    await check('16:10:00.001', 2, true)
  })
}

const delayWednesday = prepared(async (page: Page) => {
  await setup(page)
  await save(page)
  await begin(page)
  const { slots: [slot], sessions: [empty] } = await read(page)
  expect(slot.linkedSessionId).toBe(empty.id)
  expect(empty.slotId).toBe(slot.id)
  await finish(page)
  const released = await read(page)
  expect(released.sessions[0].slotId).toBeNull()
  expect(released.slots[0].linkedSessionId).toBeNull()
  await begin(page)
  await at(page, '2026-12-07T16:10Z')
  await page.getByRole('spinbutton').fill('0')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toBeVisible()
  await at(page, '2026-12-07T18:00Z')
  await finish(page)
  await expect(page.getByText(/19:00.*19:10/)).toBeVisible()
  const logged = await read(page)
  expect(logged.sessions.filter(s => s.slotId === slot.id)).toMatchObject([{ status: 'partial' }])
  expect(logged.slots[0]).toMatchObject({ id: slot.id, status: 'partial', linkedSessionId: logged.sets[0].sessionId })
  return logged
})

test('a zero attempt delays Wednesday without a premature miss or an extra slot', async ({ page }) => {
  const { slots: [, wednesday] } = await delayWednesday(page)
  expect(wednesday).toMatchObject({ plannedAt: Date.parse('2026-12-09T16:00Z'), status: 'planned' })
  await at(page, '2026-12-09T16:09:59.999Z')
  await page.reload()
  await expect(page.getByText('Время для восстановления')).toBeVisible()
  await page.getByText('Расписание по неделям').click()
  await expect(page.getByText(/09.12.*По плану/)).toBeVisible()
  await expect(page.getByText('Начато по расписанию — 1 из 1')).toBeVisible()
  expect((await read(page)).slots[1]).toEqual(wednesday)
  await page.goto('/progress')
  await expect(page.getByText('Начато по расписанию — 1 из 1')).toBeVisible()
  await expect(page.getByText(/09.12.*По плану/)).toBeVisible()
  await page.goto('/')
  await expect(page.getByText('Время для восстановления')).toBeVisible()
  const shifted = page.getByText(/Ближайшее занятие.*09.12.*19:00.*19:10/)
  await expect(shifted).toBeVisible()
  await expect(button(page, 'Начать')).toHaveCount(0)
  await at(page, '2026-12-09T16:10Z')
  await expect(button(page, 'Начать')).toBeVisible()
  await expect(shifted).toBeVisible()
  expect((await read(page)).slots[1]).toEqual(wednesday)
  await begin(page)
  const { slots, sessions } = await read(page)
  const linked = sessions.filter(session => session.slotId === wednesday.id)
  expect(linked).toHaveLength(1)
  expect(slots[1]).toEqual({ ...wednesday, linkedSessionId: linked[0].id })
})

test('editing Friday preserves the delayed Wednesday and its session across reload', async ({ page }) => {
  const { slots: [, wednesday] } = await delayWednesday(page)
  await at(page, '2026-12-09T16:05Z')
  await button(page, 'Изменить расписание').click()
  await page.getByLabel('Время занятия 3').fill('20:00')
  await button(page, 'Сохранить расписание').click()
  await ready(page)
  await page.reload()
  await expect(page.getByText(/Ближайшее занятие.*09.12.*19:00.*19:10/)).toBeVisible()
  const revised = await read(page)
  expect(revised.revisions).toHaveLength(2)
  expect(revised.slots.filter(slot => slot.originalLocalDate === '2026-12-09')).toEqual([wednesday])
  expect(revised.slots.filter(slot => slot.originalLocalDate === '2026-12-11' && slot.status === 'planned'))
    .toMatchObject([{ plannedAt: Date.parse('2026-12-11T17:00Z') }])
  await at(page, '2026-12-09T16:10Z')
  await begin(page)
  await page.getByRole('spinbutton').fill('1')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toBeVisible()
  await finish(page)
  await page.goto('/progress')
  await expect(page.getByText('Начато по расписанию — 2 из 2')).toBeVisible()
  const { sessions, slots } = await read(page)
  const linked = sessions.filter(session => session.slotId === wednesday.id)
  expect(linked).toHaveLength(1)
  expect(slots.filter(slot => slot.originalLocalDate === '2026-12-09'))
    .toEqual([{ ...wednesday, status: 'partial', linkedSessionId: linked[0].id }])
})

test('a later weekly time cannot duplicate a retained start on the same day', async ({ page }) => {
  const { slots: [, wednesday] } = await delayWednesday(page)
  await at(page, '2026-12-09T16:05Z')
  await button(page, 'Изменить расписание').click()
  await page.getByLabel('Время занятия 2').fill('20:00')
  await button(page, 'Сохранить расписание').click()
  await ready(page)
  await at(page, '2026-12-09T16:11Z')
  await page.reload()
  await expect(page.getByText(/Ближайшее занятие.*09.12.*19:00/)).toBeVisible()
  await begin(page)
  const { slots, sessions, sets } = await read(page)
  const linked = sessions.filter(session => session.slotId === wednesday.id)
  expect(linked).toHaveLength(1)
  // The delayed start has passed, but opening the workout is not an attempt.
  expect(sets.filter(set => set.sessionId === linked[0].id)).toEqual([])
  expect(slots.filter(slot => slot.originalLocalDate === '2026-12-09'))
    .toEqual([{ ...wednesday, status: 'missed', linkedSessionId: linked[0].id }])
  expect(slots.filter(slot => slot.originalLocalDate === '2026-12-16' && slot.status === 'planned'))
    .toMatchObject([{ plannedAt: Date.parse('2026-12-16T17:00Z') }])
})

test('a delayed Wednesday without an attempt is missed the next day', async ({ page }) => {
  const logged = await delayWednesday(page)
  await at(page, '2026-12-10T10:00Z')
  await page.goto('/progress')
  await expect(page.getByText(/09.12.*Пропущено/)).toBeVisible()
  await expect(page.getByText('Начато по расписанию — 1 из 2')).toBeVisible()
  const missed = await read(page)
  expect(missed.slots[1]).toMatchObject({ status: 'missed', linkedSessionId: null })
  expect(missed.sessions).toEqual(logged.sessions)
  expect(missed.sets).toEqual(logged.sets)
})

test('one Sunday workout spans midnight, Monday is a new week, timezone edits preserve results', async ({ page }) => {
  await setup(page, '2026-12-06T20:58Z')
  await page.getByLabel('Время занятия 1').fill('00:30')
  await page.getByLabel('День занятия 3').selectOption('7')
  await page.getByLabel('Время занятия 3').fill('23:58')
  await save(page)
  await begin(page)
  await page.getByRole('spinbutton').fill('3')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toBeVisible()
  await at(page, '2026-12-06T21:02Z')
  await finish(page)
  const snapshot = await read(page)
  const [sunday, monday] = snapshot.slots
  expect(snapshot.sessions).toMatchObject([{ slotId: sunday.id, localDate: '2026-12-06', timezoneAtStart: 'Europe/Moscow' }])
  expect(monday).toMatchObject({ originalLocalDate: '2026-12-07', plannedAt: Date.parse('2026-12-06T21:30Z') })
  await page.goto('/progress')
  await expect(page.getByText('Неделя с 2026-12-07')).toBeVisible()
  await expect(page.getByText(/07.12.*00:30/)).toBeVisible()
  await button(page, 'Предыдущая неделя').click()
  await expect(page.getByText('Начато по расписанию — 1 из 1')).toBeVisible()
  await at(page, '2026-12-08T10:00Z')
  await page.goto('/')
  await button(page, 'Изменить расписание').click()
  await page.getByLabel('Часовой пояс').fill('Asia/Tokyo')
  await button(page, 'Сохранить расписание').click()
  await expect(page.getByText(/Ближайшее занятие.*Asia\/Tokyo/)).toBeVisible()
  await page.reload()
  await expect(page.getByText(/Ближайшее занятие.*Asia\/Tokyo/)).toBeVisible()
  const after = await read(page)
  expect(after.revisions).toHaveLength(2)
  expect(after.slots[0]).toEqual(sunday)
  expect(after.slots[1]).toEqual({ ...monday, status: 'missed' })
  expect(after.slots.filter(s => s.status === 'planned')[0]).toMatchObject({
    plannedAt: Date.parse('2026-12-09T10:00Z'), timezone: 'Asia/Tokyo',
  })
  expect(after.sessions).toEqual(snapshot.sessions)
  expect(after.sets).toEqual(snapshot.sets)
  await page.goto('/progress')
  await page.getByRole('list', { name: 'История тренировок' }).getByRole('link').click()
  await expect(page.getByText('Лучший подход на турнике: 3')).toBeVisible()
})

test('a stale tab cannot overwrite another revision or revive its future slots', async ({ context, page }) => {
  await setup(page)
  await save(page)
  const other = await context.newPage()
  await at(other, '2026-12-07T15:00Z')
  await other.goto('/')
  await button(other, 'Изменить расписание').click()
  await other.getByLabel('Время занятия 1').fill('20:00')
  await button(page, 'Изменить расписание').click()
  await page.getByLabel('Время занятия 1').fill('18:30')
  await button(page, 'Сохранить расписание').click()
  await expect(other.getByText(/Ближайшее занятие.*18:30/)).toBeVisible()
  await button(other, 'Сохранить расписание').click()
  await expect(other.getByRole('alert')).toContainText('Расписание изменилось')
  const { revisions, slots } = await read(page)
  expect(revisions).toHaveLength(2)
  expect(slots.filter(slot => slot.status === 'planned' && slot.originalLocalDate === '2026-12-07'))
    .toMatchObject([{ plannedAt: Date.parse('2026-12-07T15:30Z') }])
})

test('legacy profile can train before opting into its first schedule and keep history after reload', async ({ page }) => {
  await at(page, '2026-12-07T15:00Z')
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Настроить профиль' })).toBeVisible()
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('gymbro')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      const tx = db.transaction(['profiles', 'calibrations'], 'readwrite')
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
      })
      const id = crypto.randomUUID()
      tx.objectStore('calibrations').add({
        id, source: 'initial', maxReps: 3, movementStandardId: 'pull-up-standard', recordedAt: Date.now(), sourceSessionId: null,
      } satisfies Calibration)
      tx.objectStore('profiles').add({
        id: crypto.randomUUID(), name: 'Локальный профиль', timezone: 'UTC', equipment: ['pull-up-bar'], capabilities: [],
        goalReps: 10, initialBaseline: 3, currentCalibrationId: id, preferences: {},
      } satisfies Profile)
      await done
    } finally {
      db.close()
    }
  })
  await page.reload()
  await begin(page)
  await page.getByRole('spinbutton').fill('0')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toBeVisible()
  for (const name of ['Завершить досрочно', 'Сохранить итог']) await button(page, name).click()
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  const history = await read(page)
  expect(history.sessions).toMatchObject([{ slotId: null, status: 'partial' }])
  expect(history.sets).toHaveLength(1)
  expect(history.revisions).toEqual([])
  await expect(button(page, 'Настроить расписание')).toBeVisible()
  await button(page, 'Настроить расписание').click()
  await button(page, 'Без изменений').click()
  expect(await read(page)).toEqual(history)
  await at(page, '2026-12-09T15:30Z')
  await page.reload()
  await button(page, 'Настроить расписание').click()
  await page.getByLabel('Занятий в неделю').selectOption('2')
  await page.getByLabel('Время занятия 2').fill('16:00')
  await button(page, 'Сохранить расписание').click()
  await ready(page)
  await page.reload()
  await expect(page.getByText(/Ближайшее занятие.*09.12.*16:00.*UTC/)).toBeVisible()
  const saved = await read(page)
  expect(saved.revisions).toMatchObject([{ revision: 1, weekdays: [1, 3], localTime: ['19:00', '16:00'], timezone: 'UTC' }])
  expect(saved.sessions).toEqual(history.sessions)
  expect(saved.sets).toEqual(history.sets)
  expect(saved.slots[0].originalLocalDate).toBe('2026-12-09')
  await begin(page)
  const started = await read(page)
  const next = started.sessions.find(session => session.id !== history.sessions[0].id)
  expect(next?.slotId).toBe(saved.slots[0].id)
  expect(started.slots[0].linkedSessionId).toBe(next?.id)
  expect(started.sessions).toContainEqual(history.sessions[0])
})

async function expectNoStart(page: Page) {
  await expect(page.getByRole('button', { name: /начать|короткая тренировка|готов/i })).toHaveCount(0)
  await expect(page.getByText(/начните не раньше|можно начать с/i)).toHaveCount(0)
}

test('calendar during pain moves the same slot without clearing the restriction', async ({ page }) => {
  await setup(page)
  await save(page)
  const { slots: [first] } = await read(page)
  await button(page, 'Есть боль').click()
  const affected = page.getByRole('checkbox', { name: 'Подтягивания', exact: true })
  await affected.click()
  await expect(affected).toBeChecked()
  await button(page, 'Подтвердить упражнения').click()
  const warning = page.getByText(/недоступны из-за отметки боли/)
  await expect(warning).toBeVisible()
  await expectNoStart(page)
  await expect(button(page, 'Перенести занятие')).toBeVisible()
  await button(page, 'Перенести занятие').click()
  await page.getByLabel('Новая дата').fill('2026-12-08')
  await button(page, 'Сохранить перенос').click()
  await ready(page)
  await page.reload()
  await expect(warning).toBeVisible()
  await expect(button(page, 'Снять отметку')).toBeVisible()
  await expectNoStart(page)
  await page.getByText('Расписание по неделям').click()
  await expect(page.getByText(/08.12.*перенесено с 07.12/)).toBeVisible()
  const { slots, sessions } = await read(page)
  expect(slots[0]).toEqual({ ...first, plannedAt: Date.parse('2026-12-08T16:00Z'), movedFrom: first.plannedAt })
  expect(sessions).toEqual([])
})

async function reachMinimumPause(page: Page, time: string) {
  await setup(page)
  await page.getByLabel(/Текущий максимум/).fill('3')
  await save(page)
  for (const date of ['2026-12-07', '2026-12-09']) {
    await at(page, date + 'T' + time + 'Z')
    await begin(page)
    await page.getByRole('spinbutton').fill('0')
    await button(page, 'Подтвердить подход').click()
    await expect(page.getByRole('timer')).toBeVisible()
    await button(page, 'Завершить досрочно').click()
    await page.getByLabel(/Как дались подтягивания/).selectOption('hard')
    await button(page, 'Сохранить итог').click()
    await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
    await expect(page.getByText('Время для восстановления')).toBeVisible()
  }
  await at(page, '2026-12-11T' + time + 'Z')
  await page.reload()
}

test('minimum pause suppresses start advice at a shifted slot', async ({ page }) => {
  await reachMinimumPause(page, '16:10')
  await expect(page.getByText(/переоцените исходный уровень/)).toBeVisible()
  await expect(page.getByText(/Ближайшее занятие.*11.12.*19:00/)).toBeVisible()
  await expectNoStart(page)
})

test('calendar during minimum pause allows cancellation and keeps the pause', async ({ page }) => {
  await reachMinimumPause(page, '15:00')
  const warning = page.getByText(/переоцените исходный уровень/)
  await expect(warning).toBeVisible()
  await expectNoStart(page)
  const { slots: [, , friday], sessions } = await read(page)
  await expect(button(page, 'Перенести занятие')).toBeVisible()
  await button(page, 'Перенести занятие').click()
  await button(page, 'Отменить это занятие').click()
  await ready(page)
  await page.reload()
  await expect(warning).toBeVisible()
  await expectNoStart(page)
  const after = await read(page)
  expect(after.slots[2]).toEqual({ ...friday, status: 'cancelled' })
  expect(after.sessions).toEqual(sessions)
})

test('pain suppresses start advice at a shifted slot', async ({ page }) => {
  await delayWednesday(page)
  await at(page, '2026-12-09T16:10Z')
  await button(page, 'Есть боль').click()
  await page.getByRole('checkbox', { name: 'Подтягивания', exact: true }).click()
  await button(page, 'Подтвердить упражнения').click()
  await expect(page.getByText(/недоступны из-за отметки боли/)).toBeVisible()
  await expect(page.getByText(/Ближайшее занятие.*09.12.*19:00/)).toBeVisible()
  await expectNoStart(page)
})

test('pain during recovery preserves the draft and removes start advice while editing', async ({ page }) => {
  await delayWednesday(page)
  await button(page, 'Есть боль').click()
  await expect(page.getByText('До подтверждения списка нагрузка приостановлена.')).toBeVisible()
  await expectNoStart(page)
  await button(page, 'Изменить расписание').click()
  await page.getByLabel('Время занятия 3').fill('20:00')
  await button(page, 'Сохранить расписание').click()
  await ready(page)
  await page.reload()
  await expect(page.getByText('До подтверждения списка нагрузка приостановлена.')).toBeVisible()
  await page.getByRole('checkbox', { name: 'Подтягивания', exact: true }).click()
  await button(page, 'Подтвердить упражнения').click()
  await expect(page.getByText(/недоступны из-за отметки боли/)).toBeVisible()
  await expect(button(page, 'Перенести занятие')).toBeVisible()
  await expectNoStart(page)
  await button(page, 'Снять отметку').click()
  await button(page, 'Подтвердить отсутствие боли').click()
  await expect(page.getByText(/19:00.*19:10/)).toBeVisible()
})

for (const max of [1, 10]) {
  test(`calendar remains editable outside the automatic plan at maximum ${max}`, async ({ page }) => {
    await setup(page)
    await page.getByLabel(/Текущий максимум/).fill(String(max))
    await save(page)
    await expectNoStart(page)
    await button(page, 'Изменить расписание').click()
    await page.getByLabel('Время занятия 1').fill('20:00')
    await button(page, 'Сохранить расписание').click()
    await expect(page.getByText(/Ближайшее занятие.*20:00/)).toBeVisible()
    await expectNoStart(page)
  })
}

for (const [date, offset] of [['2027-01-26', 7], ['2027-02-02', 8]] as const) {
  test(`keeps moved training accessible after reload on ${date}`, async ({ page }) => {
    await setup(page)
    await save(page)
    const { slots: [first, ...others] } = await read(page)
    expect(first).toMatchObject({ originalLocalDate: '2026-12-07', timezone: 'Europe/Moscow' })

    async function move(target: string) {
      await page.getByLabel('Новая дата').fill(target)
      await button(page, 'Сохранить перенос').click()
      await ready(page)
    }

    async function reopen(target: string, weeks: number) {
      await page.reload()
      await page.getByText('Расписание по неделям').click()
      const { slots } = await read(page)
      expect(slots.filter(slot => slot.id !== first.id)).toEqual(others)
      expect(slots.filter(slot => slot.id === first.id)).toEqual([
        { ...first, movedFrom: first.plannedAt, plannedAt: Date.parse(target + 'T16:00Z') },
      ])
      const next = button(page, 'Следующая неделя')
      for (let i = 0; i < weeks; i++) {
        await expect(next).toBeEnabled({ timeout: 1500 })
        await next.click()
      }
      await expect(next).toBeDisabled()
      await page.getByRole('button', { name: /^Изменить занятие/ }).filter({
        hasText: target.slice(8) + '.' + target.slice(5, 7),
      }).click()
      await expect(page.getByLabel('Новая дата')).toHaveValue(target)
    }

    await button(page, 'Перенести занятие').click()
    await move(date)
    await reopen(date, offset)
    const repeat = offset === 7 ? '2027-01-28' : '2027-02-16'
    await move(repeat)
    await reopen(repeat, offset === 7 ? 7 : 10)
    await button(page, 'Отменить это занятие').click()
    await ready(page)
    await page.reload()
    await page.getByText('Расписание по неделям').click()
    const { slots } = await read(page)
    expect(slots.filter(slot => slot.id !== first.id)).toEqual(others)
    expect(slots.filter(slot => slot.id === first.id)).toEqual([{
      ...first, movedFrom: first.plannedAt, plannedAt: Date.parse(repeat + 'T16:00Z'), status: 'cancelled',
    }])
    const next = button(page, 'Следующая неделя')
    for (let i = 0; i < 7; i++) await next.click()
    await expect(next).toBeDisabled()
  })
}

async function recordManual(page: Page, plannedAt: number, edit = false) {
  // The manual form uses the browser's local clock, even for a Moscow schedule.
  const [date, time] = await page.evaluate(at => {
    const local = new Date(at)
    const pad = (n: number) => String(n).padStart(2, '0')
    return [
      [local.getFullYear(), pad(local.getMonth() + 1), pad(local.getDate())].join('-'),
      [pad(local.getHours()), pad(local.getMinutes())].join(':'),
    ]
  }, plannedAt)
  if (!edit) await page.goto('/progress')
  await button(page, edit ? 'Исправить запись' : 'Добавить выполненное вручную').click()
  await page.getByLabel('Дата выполнения').fill(date)
  await page.getByLabel(/Время выполнения/).fill(time)
  await page.getByRole('spinbutton').fill('3')
  await page.getByRole('checkbox').check()
  await button(page, 'Проверить запись').click()
  await button(page, 'Подтвердить сохранение').click()
  await expectVisible(button(page, 'Исправить запись'))
  return page.url()
}

test('one slot per day, even for two manual entries, and deletion releases only the original', async ({ page }) => {
  await setup(page, '2026-12-07T17:00Z')
  await page.getByLabel('День занятия 2').selectOption('1')
  await page.getByLabel('Время занятия 2').fill('19:30')
  await save(page)
  const { slots: [first, second] } = await read(page)
  expect([first.plannedAt, second.plannedAt]).toEqual([
    Date.parse('2026-12-07T16:00Z'), Date.parse('2026-12-07T16:30Z'),
  ])
  const url = await recordManual(page, first.plannedAt)
  const secondUrl = await recordManual(page, second.plannedAt)
  await page.goto('/progress')
  await expect(page.getByText('Начато по расписанию — 1 из 2')).toBeVisible()
  await expect(page.getByText(/Уровень .* · 0 XP/)).toBeVisible()
  await expect(page.getByText('Всего подтягиваний: 6')).toBeVisible()
  const { slots, sessions } = await read(page)
  expect(sessions.map(s => s.startedAt).sort((a, b) => a - b)).toEqual([first.plannedAt, second.plannedAt])
  expect(slots[0]).toMatchObject({ id: first.id, status: 'completed' })
  expect(sessions.find(s => s.id === slots[0].linkedSessionId)?.slotId).toBe(first.id)
  expect(sessions.filter(s => !s.slotId)).toHaveLength(1)
  expect(slots[1]).toEqual(second)
  await page.goto(url)
  await button(page, 'Удалить тренировку').click()
  await button(page, 'Подтвердить удаление').click()
  await expect(page.getByText('Начато по расписанию — 0 из 2')).toBeVisible()
  await expect(page.getByText('Всего подтягиваний: 3')).toBeVisible()
  const after = await read(page)
  expect(after.slots.slice(0, 2)).toEqual([first, second])
  expect(after.sessions).toMatchObject([{ slotId: null }])
  await page.goto(secondUrl)
  await recordManual(page, second.plannedAt, true)
  expect((await read(page)).sessions).toMatchObject([{ slotId: null }])
})

test('corrections recompute the linked result and daily award, a missed day changes neither', async ({ page }) => {
  await setup(page, '2026-12-07T16:00Z')
  await save(page)
  await button(page, 'Короткая тренировка').click()
  await button(page, 'Готов').click()
  await button(page, 'Разминка выполнена').click()
  for (let i = 0; i < 2; i++) {
    if (i) {
      await expect(page.getByRole('timer')).toBeVisible()
      await at(page, '2026-12-07T16:02Z')
      await button(page, 'Можно начинать').click()
    }
    await page.getByRole('spinbutton').fill('1')
    await page.getByLabel('Подтверждаю технику подтягиваний').check()
    await button(page, 'Подтвердить подход').click()
  }
  await button(page, 'Сохранить итог').click()
  await expectVisible(button(page, 'Исправить запись'))
  const { sessions: [session], slots: [slot] } = await read(page)
  expect(slot).toMatchObject({ status: 'completed', linkedSessionId: session.id })
  await expect(page.getByText(/40 XP/)).toBeVisible()
  await button(page, 'Исправить запись').click()
  await page.getByRole('spinbutton').first().fill('0')
  await button(page, 'Проверить запись').click()
  await button(page, 'Подтвердить сохранение').click()
  await expect(page.getByText(/20 XP/)).toBeVisible()
  await at(page, '2026-12-10T10:00Z')
  await page.goto('/progress')
  await expect(page.getByText(/09.12.*Пропущено/)).toBeVisible()
  await expect(page.getByText(/Уровень .* · 20 XP/)).toBeVisible()
  await expect(page.getByText(/подтверждённой техникой: 1/)).toBeVisible()
  const after = await read(page)
  expect(after.sessions).toMatchObject([{ id: session.id, slotId: slot.id, status: 'partial' }])
  expect(after.slots[0]).toEqual({ ...slot, status: 'partial' })
})

const retainMonday = prepared(async (page: Page, timezone: string, tuesday: boolean = false) => {
  await setup(page, '2026-12-07T08:00Z')
  await save(page)
  const { slots: [original] } = await read(page)
  expect(original).toMatchObject({ timezone: 'Europe/Moscow', plannedAt: Date.parse('2026-12-07T16:00Z') })
  const url = await recordManual(page, Date.parse('2026-12-07T08:00Z'))
  expect((await read(page)).sessions).toMatchObject([{ slotId: original.id }])
  await page.goto('/')
  await button(page, 'Изменить расписание').click()
  if (tuesday) await page.getByLabel('День занятия 2').selectOption('2')
  await page.getByLabel('Часовой пояс').fill(timezone)
  await button(page, 'Сохранить расписание').click()
  await ready(page)
  return { original, url }
})

async function releaseMonday(page: Page, timezone: string, tuesday = false) {
  const { original, url } = await retainMonday(page, timezone, tuesday)
  await removeResult(page, url)
  return original
}

async function removeResult(page: Page, url: string) {
  await page.goto(url)
  await button(page, 'Удалить тренировку').click()
  await button(page, 'Подтвердить удаление').click()
  await expectVisible(page.getByText('История тренировок пока пуста.'))
  await page.goto('/')
  await page.reload()
  await ready(page)
}

async function startReleased(page: Page, original: ScheduleSlot, timezone: string, start: string, date: string) {
  await at(page, start)
  await page.reload()
  await begin(page)
  const active = await read(page)
  expect.soft(active.sessions).toMatchObject([{ slotId: original.id, localDate: date, timezoneAtStart: timezone }])
  expect.soft(active.slots.filter(slot => slot.linkedSessionId)).toMatchObject([
    { id: original.id, linkedSessionId: active.sessions[0].id },
  ])
  await page.getByRole('spinbutton').fill('3')
  await button(page, 'Подтвердить подход').click()
  await expect(page.getByRole('timer')).toBeVisible()
  await at(page, new Date(Date.parse(start) + 60_000).toISOString())
  await finish(page)
  await page.reload()
  const done = await read(page)
  expect.soft(done.sessions).toMatchObject([{ id: active.sessions[0].id, slotId: original.id, status: 'partial' }])
  expect.soft(done.slots.filter(slot => slot.linkedSessionId || slot.status === 'missed')).toMatchObject([
    { id: original.id, status: 'partial', linkedSessionId: active.sessions[0].id },
  ])
  await page.goto('/progress')
  await expect(page.getByText('Начато по расписанию — 1 из 1')).toBeVisible()
}

for (const [timezone, date, time] of [
  ['Europe/Moscow', '2026-12-07', '19:00'],
  ['Asia/Tokyo', '2026-12-08', '01:00'],
]) {
  test(`starts a released occurrence without moving it in ${timezone}`, async ({ page }) => {
    const original = await releaseMonday(page, timezone)
    expect.soft(await page.getByText(/Ближайшее занятие/).textContent()).toContain(`${date.slice(-2)}.12.2026, ${time}`)
    await page.getByText('Расписание по неделям').click()
    await expect(button(page, `Изменить занятие ${date.slice(-2)}.12.2026, ${time}`)).toBeVisible()
    await expect(page.getByText(/перенесено с/)).toHaveCount(0)
    await startReleased(page, original, timezone, '2026-12-07T16:00Z', date)
  })

  test(`rejects moving Wednesday onto a released occurrence in ${timezone}`, async ({ page }) => {
    const original = await releaseMonday(page, timezone)
    const before = await read(page)
    await page.getByText('Расписание по неделям').click()
    await page.getByRole('button', { name: /^Изменить занятие 09\.12/ }).click()
    await page.getByLabel('Новая дата').fill(date)
    await page.getByLabel('Новое время').fill(time)
    await button(page, 'Сохранить перенос').click()
    await expect.soft(page.getByRole('alert')).toHaveText('На этот день уже назначено занятие')
    await page.reload()
    await ready(page)
    expect.soft((await read(page)).slots).toEqual(before.slots)
    await startReleased(page, original, timezone, '2026-12-07T16:00Z', date)
  })
}

test('a retained result keeps its original date and protects the new day before release', async ({ page }) => {
  const { original } = await retainMonday(page, 'Asia/Tokyo')
  const before = await read(page)
  expect(before.sessions).toMatchObject([{
    slotId: original.id, localDate: '2026-12-07', timezoneAtStart: 'Europe/Moscow',
  }])
  await page.getByText('Расписание по неделям').click()
  await page.getByRole('button', { name: /^Изменить занятие 09\.12/ }).click()
  await page.getByLabel('Новая дата').fill('2026-12-08')
  await page.getByLabel('Новое время').fill('08:00')
  await button(page, 'Сохранить перенос').click()
  await expect(page.getByRole('alert')).toHaveText('На этот день уже назначено занятие')
  await page.reload()
  await ready(page)
  expect(await read(page)).toEqual(before)
})

test('a retained Monday reserves Tuesday in Tokyo when generating a new schedule', async ({ page }) => {
  const original = await releaseMonday(page, 'Asia/Tokyo', true)
  const { slots } = await read(page)
  expect(slots.filter(slot => slot.status !== 'cancelled' && slot.plannedAt < Date.parse('2026-12-08T15:00Z')))
    .toMatchObject([{ id: original.id, plannedAt: original.plannedAt, timezone: 'Asia/Tokyo', status: 'planned' }])
  await startReleased(page, original, 'Asia/Tokyo', '2026-12-07T16:00Z', '2026-12-08')
})

for (const [timezone, time, start] of [
  ['Europe/Moscow', '00:30', '2026-12-07T21:30Z'],
  ['Asia/Tokyo', '00:30', '2026-12-07T15:30Z'],
  ['Asia/Tokyo', '01:00', '2026-12-07T16:00Z'], // Same instant as the original Moscow slot.
]) {
  test(`moves a released occurrence in the current timezone ${timezone} at ${time}`, async ({ page }) => {
    const original = await releaseMonday(page, timezone)
    await page.getByText('Расписание по неделям').click()
    const day = timezone === 'Asia/Tokyo' ? '08.12.2026, 01:00' : '07.12.2026, 19:00'
    await button(page, `Изменить занятие ${day}`).click()
    if (timezone === 'Asia/Tokyo') {
      expect.soft(await page.getByLabel('Новая дата').inputValue()).toBe('2026-12-08')
      expect.soft(await page.getByLabel('Новое время').inputValue()).toBe('01:00')
    }
    await page.getByLabel('Новая дата').fill('2026-12-08')
    await page.getByLabel('Новое время').fill(time)
    await button(page, 'Сохранить перенос').click()
    await ready(page)
    await page.reload()
    await page.getByText('Расписание по неделям').click()
    expect.soft(await page.getByText(/Ближайшее занятие/).textContent()).toContain(`08.12.2026, ${time}`)
    const row = page.getByText(/перенесено с/)
    await expect(row).toBeVisible()
    expect.soft(await row.textContent()).toContain(`08.12.2026, ${time} · ${timezone}`)
    expect.soft(await row.textContent()).toContain('перенесено с 07.12.2026, 19:00')
    const { slots } = await read(page)
    const moved = slots.filter(slot => slot.status !== 'cancelled' &&
      (slot.originalLocalDate === original.originalLocalDate || slot.plannedAt === Date.parse(start)))
    expect.soft(moved).toMatchObject([{
      id: original.id, plannedAt: Date.parse(start), movedFrom: original.plannedAt, timezone, status: 'planned',
    }])

    await startReleased(page, original, timezone, start, '2026-12-08')
  })
}

for (const [timezone, release, start, date] of [
  ['Europe/Moscow', '2026-12-07T16:01Z', '2026-12-07T16:02Z', '2026-12-07'],
  ['Asia/Tokyo', '2026-12-07T16:00Z', '2026-12-07T16:02Z', '2026-12-08'],
  ['Asia/Tokyo', '2026-12-07T16:00:00.001Z', '2026-12-07T16:02Z', '2026-12-08'],
  ['Asia/Tokyo', '2026-12-07T16:01Z', '2026-12-07T16:02Z', '2026-12-08'],
  ['Asia/Tokyo', '2026-12-08T14:59Z', '2026-12-08T14:59:59.999Z', '2026-12-08'],
]) {
  test(`late release at ${release} keeps the original slot in ${timezone}`, async ({ page }) => {
    const { original, url } = await retainMonday(page, timezone)
    await at(page, release)
    await removeResult(page, url)
    await startReleased(page, original, timezone, start, date)
  })
}

test('late release still uses the calendar in effect at the scheduled instant after another edit', async ({ page }) => {
  const { original, url } = await retainMonday(page, 'Asia/Tokyo')
  const before = await read(page)
  await at(page, '2026-12-07T16:01Z')
  await button(page, 'Изменить расписание').click()
  await page.getByLabel('День занятия 2').selectOption('2')
  await button(page, 'Сохранить расписание').click()
  await ready(page)
  const after = await read(page)
  expect(after.sessions).toEqual(before.sessions)
  expect(after.slots.find(slot => slot.id === original.id)).toEqual(before.slots[0])
  await removeResult(page, url)
  const { slots } = await read(page)
  expect.soft(slots.filter(slot => slot.status !== 'cancelled' && slot.plannedAt < Date.parse('2026-12-08T15:00Z')))
    .toMatchObject([{ id: original.id, plannedAt: original.plannedAt, timezone: 'Asia/Tokyo' }])
  await startReleased(page, original, 'Asia/Tokyo', '2026-12-07T16:02Z', '2026-12-08')
})

test('late release does not carry the slot across local midnight', async ({ page }) => {
  const { original, url } = await retainMonday(page, 'Asia/Tokyo')
  await at(page, '2026-12-07T16:01Z')
  await removeResult(page, url)
  await at(page, '2026-12-08T15:00Z')
  await page.reload()
  await begin(page)
  const { slots, sessions } = await read(page)
  expect(sessions[0].slotId).not.toBe(original.id)
  expect(slots.find(slot => slot.id === original.id)).toMatchObject({ status: 'missed', linkedSessionId: null })
})

const retainTokyoMonday = prepared(async (page: Page, changeAt: string = '2026-12-06T15:30Z') => {
  const manual = '2026-12-06T15:30Z'
  await setup(page, manual)
  await page.getByLabel('Часовой пояс').fill('Asia/Tokyo')
  await page.getByLabel('Время занятия 1').fill('01:00')
  await save(page)
  const { slots: [original] } = await read(page)
  expect(original).toMatchObject({
    originalLocalDate: '2026-12-07', timezone: 'Asia/Tokyo', plannedAt: Date.parse('2026-12-06T16:00Z'),
  })
  const url = await recordManual(page, Date.parse(manual))
  const before = await read(page)
  expect(before.sessions).toMatchObject([{ slotId: original.id, localDate: '2026-12-07', timezoneAtStart: 'Asia/Tokyo' }])
  await at(page, changeAt)
  await page.goto('/')
  await button(page, 'Изменить расписание').click()
  await page.getByLabel('Часовой пояс').fill('Europe/Moscow')
  await button(page, 'Сохранить расписание').click()
  await ready(page)
  const after = await read(page)
  expect(after.sessions).toEqual(before.sessions)
  expect(after.slots.find(slot => slot.id === original.id)).toEqual(before.slots[0])
  return { original, url }
})

for (const release of ['2026-12-06T20:59Z', '2026-12-06T21:00Z', '2026-12-06T21:01Z']) {
  test(`Tokyo Monday stays on Moscow Sunday after release at ${release}`, async ({ page }) => {
    const { original, url } = await retainTokyoMonday(page)
    await at(page, release)
    await removeResult(page, url)
    await at(page, '2026-12-06T21:02Z')
    await page.reload()
    expect.soft(await page.getByText(/Ближайшее занятие/).innerText()).toContain('09.12.2026, 19:00')
    await page.getByText('Расписание по неделям').click()
    const calendar = page.locator('details').filter({ hasText: 'Расписание по неделям' })
    expect.soft(await calendar.innerText()).toContain('Пока нет прошедших тренировок')
    await button(page, 'Предыдущая неделя').click()
    expect.soft(await calendar.innerText()).toContain('06.12.2026, 19:00 · Europe/Moscow · Пропущено')
    expect.soft(await calendar.innerText()).toContain('Начато по расписанию — 0 из 1')

    await begin(page)
    const { slots, sessions } = await read(page)
    expect.soft(sessions).toMatchObject([{ slotId: null, localDate: '2026-12-07', timezoneAtStart: 'Europe/Moscow' }])
    expect.soft(slots.filter(slot => slot.plannedAt === original.plannedAt)).toMatchObject([{
      id: original.id, originalLocalDate: original.originalLocalDate, timezone: 'Europe/Moscow',
      status: 'missed', linkedSessionId: null,
    }])
    await page.getByRole('spinbutton').fill('3')
    await button(page, 'Подтвердить подход').click()
    await expect(page.getByRole('timer')).toBeVisible()
    await at(page, '2026-12-06T21:03Z')
    await finish(page)
    await page.goto('/progress')
    await expect(page.getByText('Неделя с 2026-12-07')).toBeVisible()
    const week = page.locator('section').filter({ hasText: 'Неделя с 2026-12-07' }).last()
    expect.soft(await week.innerText()).toContain('Пока нет прошедших тренировок')
    await button(page, 'Предыдущая неделя').click()
    await expect(page.getByText('Начато по расписанию — 0 из 1')).toBeVisible()
  })
}

test('Tokyo Monday is still available just before Moscow midnight', async ({ page }) => {
  const { original, url } = await retainTokyoMonday(page)
  await at(page, '2026-12-06T20:59Z')
  await removeResult(page, url)
  await at(page, '2026-12-06T20:59:59.999Z')
  await begin(page)
  expect((await read(page)).sessions).toMatchObject([{ slotId: original.id, localDate: '2026-12-06' }])
})

for (const changeAt of ['2026-12-06T16:00Z', '2026-12-06T16:01Z']) {
  test(`changing to Moscow at ${changeAt} preserves Tokyo history without offering yesterday`, async ({ page }) => {
    const { original, url } = await retainTokyoMonday(page, changeAt)
    await at(page, '2026-12-06T21:01Z')
    await removeResult(page, url)
    expect.soft(await page.getByText(/Ближайшее занятие/).innerText()).toContain('09.12.2026, 19:00')
    await begin(page)
    const { sessions, slots } = await read(page)
    expect(sessions).toMatchObject([{ slotId: null, localDate: '2026-12-07' }])
    expect(slots.find(slot => slot.id === original.id)).toEqual({ ...original, status: 'missed' })
  })
}

for (const [fromTokyo, shorter] of [[true, false], [true, true], [false, false]]) {
  const tokyo = 'Asia/Tokyo'
  const moscow = 'Europe/Moscow'
  const zone = fromTokyo ? tokyo : moscow
  test(`manual history checks both dates after leaving ${zone} for ${shorter ? 2 : 3} days per week`, async ({ page }) => {
    await setup(page, '2026-12-07T08:00Z')
    await page.getByLabel('Часовой пояс').fill(zone)
    await save(page)
    const { slots: [original] } = await read(page)
    await at(page, '2026-12-07T16:01Z')
    await button(page, 'Изменить расписание').click()
    await page.getByLabel('Часовой пояс').fill(fromTokyo ? moscow : tokyo)
    if (shorter) {
      await page.getByLabel('Занятий в неделю').selectOption('2')
      await page.getByLabel('День занятия 1').selectOption('3')
      await page.getByLabel('День занятия 2').selectOption('5')
    }
    await button(page, 'Сохранить расписание').click()
    await ready(page)
    await at(page, '2026-12-07T16:02Z')
    const times = shorter ? ['14:59', '15:00', '14:59'] : fromTokyo ? ['16:02', '14:59'] : ['14:59']
    for (const [i, time] of times.entries()) {
      const startedAt = Date.parse(`2026-12-07T${time}Z`)
      await recordManual(page, startedAt, i > 0)
      await page.reload()
      await expectVisible(button(page, 'Исправить запись'))
      const { sessions, slots } = await read(page)
      const linked = fromTokyo && time === '14:59'
      expect.soft(sessions).toMatchObject([{ startedAt, localDate: '2026-12-07', slotId: linked ? original.id : null }])
      expect.soft(slots.find(slot => slot.id === original.id)).toEqual({
        ...original, status: linked ? 'completed' : 'missed', linkedSessionId: linked ? sessions[0].id : null,
      })
    }
  })
}
