import { expect, test, type Page } from '@playwright/test'
import type { Session } from '../src/storage/workoutRepository'
import type { ScheduleRevision, ScheduleSlot } from '../src/workout/schedule'

test.use({ timezoneId: 'Europe/Moscow' })
const monday = '2026-12-07'
const instant = (time: string) => Date.parse(monday + 'T' + time + ':00+03:00')

async function history(page: Page) {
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
  }, monday)
}

function calendar(page: Page) {
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const at = (time: string) => page.clock.setFixedTime(new Date(instant(time)))
  async function record(time: string, url?: string, date = monday) {
    await page.goto(url ?? '/progress')
    await click(url ? 'Исправить запись' : 'Добавить выполненное вручную')
    await page.getByLabel('Дата выполнения').fill(date)
    await page.getByLabel(/Время выполнения/).fill(time)
    await page.getByRole('spinbutton').fill('3')
    await page.getByRole('checkbox').check()
    await click('Проверить запись')
    await click('Подтвердить сохранение')
    await expect(page.getByRole('button', { name: 'Исправить запись' })).toBeVisible()
    return page.url()
  }

  async function setup(time: string) {
    await at(time)
    await page.goto('/')
    await click('Настроить профиль')
    await page.getByLabel('Часовой пояс').fill('Europe/Moscow')
    await page.getByLabel('Занятий в неделю').selectOption('2')
    await page.getByLabel('День занятия 1').selectOption('1')
    await page.getByLabel('День занятия 2').selectOption('3')
    await click('Сохранить профиль')
    const edit = page.getByRole('button', { name: 'Изменить расписание' })
    await expect(edit).toBeVisible()
    const { slots: [original] } = await history(page)
    expect(original.plannedAt).toBe(instant('19:00'))
    return original
  }

  async function revise(time: string, zone = 'Europe/Moscow') {
    await at(time)
    await page.goto('/')
    const edit = page.getByRole('button', { name: 'Изменить расписание' })
    await edit.click()
    await page.getByLabel('Часовой пояс').fill(zone)
    await page.getByLabel('Время занятия 1').fill('21:00')
    await click('Сохранить расписание')
    await expect(edit).toBeVisible()
  }
  return { at, click, record, setup, revise }
}

for (const before of [true, false]) {
  test(`manual entry for 19:00 recorded ${before ? 'before' : 'after'} the 20:00 schedule revision`, async ({ page }) => {
    const { at, click, record, setup, revise } = calendar(page)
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
      await page.goto('/progress')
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
    await page.goto(url)
    await click('Удалить тренировку')
    await click('Подтвердить удаление')
    await expect(page.getByText('Начато по расписанию — 0 из 2')).toBeVisible()
    await page.reload()
    const after = await history(page)
    expect(after.sessions).toEqual([])
    expect(after.slots.map(slot => slot.id).sort()).toEqual([original.id, future!.id].sort())
    for (const slot of after.slots) expect(slot).toMatchObject({ status: 'missed', linkedSessionId: null })
  })
}

for (const zone of ['Europe/Moscow', 'Asia/Tokyo']) {
  test(`returning an early workout restores its original slot after a revision in ${zone}`, async ({ page }) => {
    const { at, click, record, setup, revise } = calendar(page)
    const original = await setup('09:00')
    await at('10:05')
    const url = await record('10:00')
    const id = (await history(page)).sessions[0].id
    await revise('11:00', zone)
    await record('10:00', url, '2026-12-06')
    await page.reload()
    expect((await history(page)).slots).toMatchObject([{ id: original.id, linkedSessionId: null }])
    await record('10:00', url)
    await at('19:01')
    await page.goto('/progress')
    await page.reload()
    await expect.soft(page.getByText(/Начато по расписанию/)).toHaveText('Начато по расписанию — 1 из 1')
    const { slots, sessions } = await history(page)
    expect.soft(sessions).toMatchObject([{ id, slotId: original.id, startedAt: instant('10:00') }])
    expect(slots).toMatchObject([{
      id: original.id, linkedSessionId: id, status: 'completed', timezone: original.timezone,
      scheduleRevisionId: original.scheduleRevisionId, plannedAt: original.plannedAt,
    }])
    await page.goto(url)
    await click('Удалить тренировку')
    await click('Подтвердить удаление')
    await expect(page.getByText('Начато по расписанию — 0 из 1')).toBeVisible()
    await page.reload()
    if (zone === 'Asia/Tokyo') await expect(page.getByText(/08.12.2026, 01:00 · Asia\/Tokyo · Пропущено/)).toBeVisible()
    const after = await history(page)
    expect(after.sessions).toEqual([])
    expect(after.slots).toMatchObject([{ id: original.id, linkedSessionId: null, status: 'missed', timezone: zone }])
  })
}
