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

for (const before of [true, false]) {
  test(`manual entry for 19:00 recorded ${before ? 'before' : 'after'} the 20:00 schedule revision`, async ({ page }) => {
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
    const at = (time: string) => page.clock.setFixedTime(new Date(instant(time)))
    async function record(time: string, url?: string) {
      await page.goto(url ?? '/progress')
      await click(url ? 'Исправить запись' : 'Добавить выполненное вручную')
      await page.getByLabel('Дата выполнения').fill(monday)
      await page.getByLabel(/Время выполнения/).fill(time)
      await page.getByRole('spinbutton').fill('3')
      await page.getByRole('checkbox').check()
      await click('Проверить запись')
      await click('Подтвердить сохранение')
      await expect(page.getByRole('button', { name: 'Исправить запись' })).toBeVisible()
      return page.url()
    }

    await at('18:00')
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
    if (before) {
      await at('19:05')
      await record('19:00')
      await page.goto('/')
    }
    await at('20:00')
    await edit.click()
    await page.getByLabel('Время занятия 1').fill('21:00')
    await click('Сохранить расписание')
    await expect(edit).toBeVisible()
    const revised = await history(page)
    expect(revised.revisions.find(item => item.revision === 2)?.effectiveFrom).toBe(instant('20:00'))
    const future = revised.slots.find(slot => slot.plannedAt === instant('21:00'))
    if (!before) expect(future?.status).toBe('planned')
    await at('20:05')
    const url = before ? undefined : await record('19:00')
    const sessionId = (await history(page)).sessions[0].id
    for (const time of before ? ['19:00'] : ['19:00', '20:00', '20:01', '19:59']) {
      if (time !== '19:00') await record(time, url)
      await page.goto('/progress')
      await page.reload()
      const current = time >= '20:00'
      await expect(page.getByText(/Начато по расписанию/)).toHaveText(
        'Начато по расписанию — ' + (current ? '0' : '1') + ' из 1',
      )
      const { slots, sessions } = await history(page)
      const id = current ? future!.id : original.id
      expect(sessions).toMatchObject([{ id: sessionId, startedAt: instant(time), localDate: monday, slotId: id }])
      expect(slots).toHaveLength(before ? 1 : 2)
      expect(slots.find(slot => slot.id === original.id)).toMatchObject({
        status: current ? 'missed' : 'completed', linkedSessionId: current ? null : sessionId,
      })
      if (!before) expect(slots.find(slot => slot.id === future!.id)).toMatchObject({
        status: current ? 'completed' : 'planned', linkedSessionId: current ? sessionId : null,
      })
    }
  })
}
