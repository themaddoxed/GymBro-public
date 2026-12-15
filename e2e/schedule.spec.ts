import { expect, test, type Page } from '@playwright/test'
import type { Calibration, Profile, Session, SetLog } from '../src/storage/workoutRepository'
import type { ScheduleRevision, ScheduleSlot } from '../src/workout/schedule'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const at = (page: Page, iso: string) => page.clock.setFixedTime(new Date(iso))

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
  await button(page, 'Настроить профиль').click()
}

async function save(page: Page) {
  await button(page, 'Сохранить профиль').click()
  await expect(button(page, 'Изменить расписание')).toBeVisible()
}

async function begin(page: Page) {
  for (const name of ['Начать', 'Готов', 'Разминка выполнена']) await button(page, name).click()
  await expect(page.getByRole('spinbutton')).toBeVisible()
}

async function finish(page: Page) {
  for (const name of ['Завершить досрочно', 'Сохранить итог']) await button(page, name).click()
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
  await expect(button(page, 'Изменить расписание')).toBeVisible()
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

async function delayWednesday(page: Page) {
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
}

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
  await at(page, '2026-12-09T16:10Z')
  await expect(button(page, 'Начать')).toBeVisible()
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
  await expect(button(page, 'Изменить расписание')).toBeVisible()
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
  await expect(button(page, 'Изменить расписание')).toBeVisible()
  await at(page, '2026-12-09T16:11Z')
  await page.reload()
  await expect(page.getByText(/Ближайшее занятие.*09.12.*19:00/)).toBeVisible()
  await begin(page)
  const { slots, sessions } = await read(page)
  const linked = sessions.filter(session => session.slotId === wednesday.id)
  expect(linked).toHaveLength(1)
  expect(slots.filter(slot => slot.originalLocalDate === '2026-12-09'))
    .toEqual([{ ...wednesday, linkedSessionId: linked[0].id }])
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
  await expect(button(page, 'Изменить расписание')).toBeVisible()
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
