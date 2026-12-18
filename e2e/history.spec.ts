import { expect, test, type Page } from '@playwright/test'
import type { Calibration, Profile, Session, SetLog } from '../src/storage/workoutRepository'
import type { PlanChange } from '../src/workout/recommendation'

const start = Date.parse('2026-12-01T10:00Z')
const day = 86_400_000
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function click(page: Page, ...names: string[]) {
  for (const name of names) await button(page, name).click()
}
async function setup(page: Page) {
  await page.clock.setFixedTime(start)
  await page.goto('/')
  await click(page, 'Настроить профиль')
  await page.getByLabel(/Текущий максимум/).fill('9')
  await page.getByLabel('Цель по подтягиваниям').fill('10')
  await click(page, 'Сохранить профиль')
  await expect(page.getByText(/Источник результата/)).toBeVisible()
}
async function read(page: Page) {
  return page.evaluate(async () => {
    const get = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await get(indexedDB.open('gymbro'))
    try {
      const tx = db.transaction(['profiles', 'calibrations', 'sessions', 'setLogs', 'recommendations'])
      const [[profile], calibrations, sessions, sets, decisions] = await Promise.all([
        get<Profile[]>(tx.objectStore('profiles').getAll()), get<Calibration[]>(tx.objectStore('calibrations').getAll()),
        get<Session[]>(tx.objectStore('sessions').getAll()), get<SetLog[]>(tx.objectStore('setLogs').getAll()),
        get<PlanChange[]>(tx.objectStore('recommendations').getAll()),
      ])
      return { profile, sessions, sets, decisions, current: calibrations.find(c => c.id === profile.currentCalibrationId)! }
    } finally { db.close() }
  })
}
async function today(page: Page, days: number) {
  await page.clock.setFixedTime(start + days * day)
  await page.goto('/')
}
async function control(page: Page, days: number, reps: number) {
  await today(page, days)
  await click(page, 'Пройти контрольный тест', 'Готов', 'Разминка выполнена')
  await page.getByRole('spinbutton').fill(String(reps))
  await page.getByLabel('Подтверждаю технику подтягиваний').check()
  await click(page, 'Подтвердить подход')
  await page.getByLabel(/Как дались подтягивания/).selectOption('hard')
  await click(page, 'Сохранить итог')
  await expect(page.getByText(/· Контрольный тест/)).toBeVisible()
  return page.url()
}
async function save(page: Page) {
  await click(page, 'Проверить запись', 'Подтвердить сохранение')
  await expect(button(page, 'Исправить запись')).toBeVisible()
}
async function remove(page: Page) {
  await click(page, 'Удалить тренировку', 'Подтвердить удаление')
  await expect(page).toHaveURL('/progress')
}

test('five singles, a stale tab, a timed exercise and cancelled deletion', async ({ page, context }) => {
  await setup(page)
  const initial = await read(page)
  await page.goto('/progress')
  await click(page, 'Добавить выполненное вручную')
  await page.getByLabel('Дата выполнения').fill('2026-11-30')
  await page.getByLabel(/Время выполнения/).fill('12:15')
  for (let i = 0; i < 5; i++) {
    if (i) await click(page, 'Добавить подход')
    await page.getByRole('spinbutton').nth(i).fill('1')
  }
  await page.getByRole('checkbox').check()
  await save(page)
  await expect(page.getByText('Лучший подход на турнике: 1')).toBeVisible()
  await expect(page.getByText('Всего повторений: 5')).toBeVisible()
  await expect(page.getByText(/0 XP/)).toBeVisible()
  const saved = await read(page)
  expect(saved.current).toEqual(initial.current)
  expect(saved.decisions).toEqual([])
  expect(saved.sessions).toMatchObject([{ mode: 'manual', status: 'completed' }])
  expect(saved.sets[0].performedAt).toBe(await page.evaluate(() => new Date('2026-11-30T12:15').getTime()))
  const url = page.url()
  const stale = await context.newPage()
  await stale.goto(url)
  await click(stale, 'Удалить тренировку')
  await page.goto('/progress')
  await expect(page.getByText('Всего подтягиваний: 5')).toBeVisible()
  await expect(page.getByText(/подтверждённой техникой: 1/)).toBeVisible()
  await expect(page.getByText('Подтягивания за неделю — 5')).toBeVisible()
  await expect(page.getByText('Вне расписания — 1')).toBeVisible()
  await expect(page.getByRole('list', { name: 'Достижения' }).getByText(/5 строгих/)).toContainText('Пока закрыто')
  await today(page, 0)
  await expect(page.getByText('Время для восстановления')).toBeVisible()
  await page.goto(url)
  await click(page, 'Исправить запись')
  await page.getByLabel('Упражнение', { exact: true }).selectOption('dead_hang_two_hands')
  await page.getByRole('spinbutton').fill('35')
  await save(page)
  await expect(page.getByText('35 с', { exact: true })).toBeVisible()
  await click(stale, 'Подтвердить удаление')
  await expect(stale.getByRole('alert')).toContainText('Проверьте текущее состояние')
  await click(page, 'Удалить тренировку', 'Отмена')
  expect((await read(page)).sets).toMatchObject([{ actualSeconds: 35, actualReps: null }])
  await today(page, 0)
  await expect(button(page, 'Начать')).toBeVisible()
  await page.goto(url)
  await remove(page)
  await expect(page.getByText('История тренировок пока пуста.')).toBeVisible()
  expect(await read(page)).toEqual(initial)
})

test('correcting and removing tests rebuilds the plan and keeps open and closed snapshots', async ({ page }) => {
  await setup(page)
  const initial = await read(page)
  const firstUrl = await control(page, 14, 8)
  const first = await read(page)
  const lastUrl = await control(page, 28, 10)
  const completed = await read(page)
  expect(completed.current.maxReps).toBe(10)
  await click(page, 'Исправить запись')
  await page.getByRole('spinbutton').fill('7')
  await click(page, 'Проверить запись', 'Отмена')
  expect(await read(page)).toEqual(completed)
  await save(page)
  const edited = await read(page)
  expect(edited.current).toMatchObject({ maxReps: 7, recordedAt: start + 28 * day })
  expect(edited.current.id).not.toBe(completed.current.id)
  expect(edited.sessions.map(s => s.planSnapshot)).toEqual(completed.sessions.map(s => s.planSnapshot))
  await page.goto('/progress')
  await expect(page.getByText('Исходная оценка — 9')).toBeVisible()
  const chart = page.getByRole('list', { name: 'Динамика тестов' })
  await expect(chart.getByRole('link')).toHaveText(['15.12.2026 — 8', '29.12.2026 — 7'])
  await expect(page.getByText(/подтверждённой техникой: 8/)).toBeVisible()
  await expect(page.getByText('Текущий план — 3 · 3 · 3 · 3 · 3')).toBeVisible()
  await chart.getByRole('link').last().click()
  await expect(page).toHaveURL(lastUrl)
  await today(page, 28)
  await expect(page.getByText('Время для восстановления')).toBeVisible()
  await expect(page.getByText(/7 из 10.*контрольный тест/)).toBeVisible()
  await today(page, 30)
  await expect(page.getByText('5 подходов по 3 повторения')).toBeVisible()
  await today(page, 42)
  await click(page, 'Принять и начать')
  await expect(button(page, 'Готов')).toBeVisible()
  expect((await read(page)).decisions).toMatchObject([{ status: 'accepted' }])
  await page.goto(firstUrl)
  await click(page, 'Исправить запись')
  await page.getByRole('spinbutton').fill('6')
  await save(page)
  const earlier = await read(page)
  expect(earlier.current.sourceSessionId).toBe(edited.current.sourceSessionId)
  expect(earlier.current.id).not.toBe(edited.current.id)
  expect(earlier.decisions).toMatchObject([{ status: 'invalidated' }])
  await today(page, 42)
  await expect(page.getByText('Текущий план — 3 · 3 · 3 · 3 · 3')).toBeVisible()
  await click(page, 'Оставить прежний план')
  await click(page, 'Готов')
  await expect(button(page, 'Разминка выполнена')).toBeVisible()
  const open = (await read(page)).sessions.find(s => s.status === 'active')!
  await page.goto(lastUrl)
  await remove(page)
  const remaining = await read(page)
  expect(remaining.current).toMatchObject({ maxReps: 6, sourceSessionId: first.current.sourceSessionId })
  expect(remaining.current.id).not.toBe(first.current.id)
  expect(remaining.sessions).toContainEqual(open)
  await page.goto(firstUrl)
  await remove(page)
  const final = await read(page)
  expect(final.current).toEqual({ ...initial.current, id: expect.any(String) })
  expect(final.current.id).not.toBe(initial.current.id)
  expect(final.sessions).toEqual([open])
  await page.goto('/')
  await expect(button(page, 'Разминка выполнена')).toBeVisible()
})

test('correcting actual work changes completion but preserves targets, zero load and pain events', async ({ page }) => {
  await setup(page)
  await click(page, 'Короткая тренировка', 'Готов', 'Разминка выполнена')
  for (let i = 0; i < 2; i++) {
    if (i) {
      await expect(page.getByRole('timer')).toBeVisible()
      await page.clock.setFixedTime(start + 120000)
      await click(page, 'Можно начинать')
    }
    await page.getByRole('spinbutton').fill('4')
    await click(page, 'Подтвердить подход')
  }
  await click(page, 'Сохранить итог')
  await expect(page.getByRole('heading', { name: 'Тренировка завершена' })).toBeVisible()
  const original = await read(page)
  await click(page, 'Исправить запись')
  for (const input of await page.getByRole('spinbutton').all()) await input.fill('0')
  await save(page)
  await expect(page.getByRole('heading', { name: 'Неполная тренировка' })).toBeVisible()
  const corrected = await read(page)
  expect(corrected.sessions[0].planSnapshot).toEqual(original.sessions[0].planSnapshot)
  expect(corrected.sets.map(log => log.performedAt)).toEqual(original.sets.map(log => log.performedAt))
  const result = page.url()
  await page.goto('/')
  await expect(page.getByText('Время для восстановления')).toBeVisible()
  await click(page, 'Есть боль')
  const affected = page.getByRole('checkbox', { name: 'Подтягивания', exact: true })
  await affected.click()
  await expect(affected).toBeChecked()
  await click(page, 'Подтвердить упражнения')
  await expect(page.getByText(/недоступны из-за отметки боли/)).toBeVisible()
  await page.goto(result)
  await remove(page)
  await click(page, 'Добавить выполненное вручную')
  await page.getByRole('spinbutton').fill('0')
  await save(page)
  await page.goto('/')
  await expect(page.getByText(/недоступны из-за отметки боли/)).toBeVisible()
  await click(page, 'Снять отметку', 'Подтвердить отсутствие боли')
  await expect(page.getByText('Время для восстановления')).toBeVisible()
})

test('a started control test remains finishable after correcting the preceding baseline', async ({ page }) => {
  await setup(page)
  const firstUrl = await control(page, 14, 8)
  await today(page, 28)
  await click(page, 'Пройти контрольный тест', 'Готов', 'Разминка выполнена')
  await expect(page.getByRole('spinbutton')).toBeVisible()
  const open = (await read(page)).sessions.find(session => session.status === 'active')!
  await page.goto(firstUrl)
  await click(page, 'Исправить запись')
  await page.getByRole('spinbutton').fill('6')
  await save(page)
  expect((await read(page)).sessions).toContainEqual(open)
  await page.goto('/')
  await click(page, 'Продолжить здесь')
  await page.getByRole('spinbutton').fill('7')
  await page.getByLabel('Подтверждаю технику подтягиваний').check()
  await click(page, 'Подтвердить подход')
  await page.getByLabel(/Как дались подтягивания/).selectOption('normal')
  await click(page, 'Сохранить итог')
  await expect(page.getByText(/· Контрольный тест/)).toBeVisible()
  const final = await read(page)
  expect(final.current).toMatchObject({ maxReps: 7, sourceSessionId: open.id, startingSets: [3, 3, 3, 3, 3] })
  expect(final.sessions.find(session => session.id === open.id)?.planSnapshot).toEqual(open.planSnapshot)
})

test('a dismissed reduction cannot restore an invalidated increase after a correction', async ({ page }) => {
  await setup(page)
  let firstUrl = ''
  for (const days of [0, 3]) {
    await today(page, days)
    await click(page, 'Начать', 'Готов', 'Разминка выполнена')
    for (let i = 0; i < 5; i++) {
      if (i) {
        await expect(page.getByRole('timer')).toBeVisible()
        await page.clock.setFixedTime(start + days * day + i * 120_000)
        await click(page, 'Можно начинать')
      }
      await page.getByRole('spinbutton').fill('4')
      await page.getByLabel('Подтверждаю технику подтягиваний').check()
      await click(page, 'Подтвердить подход')
    }
    await page.getByLabel(/Как дались подтягивания/).selectOption('easy')
    await click(page, 'Сохранить итог')
    await expect(button(page, 'Исправить запись')).toBeVisible()
    if (!days) firstUrl = page.url()
  }

  await today(page, 6)
  await click(page, 'Принять и начать', 'Назад')
  await today(page, 18)
  await expect(page.getByText('Текущий план — 5 · 4 · 4 · 4 · 4')).toBeVisible()
  await expect(page.getByText('Предлагаем — 4 · 3 · 3 · 3 · 3')).toBeVisible()
  await click(page, 'Оставить прежний план', 'Назад')
  const { decisions } = await read(page)
  expect(decisions.map(d => d.status).sort()).toEqual(['accepted', 'dismissed'])

  await page.goto(firstUrl)
  await click(page, 'Исправить запись')
  await page.getByRole('spinbutton').first().fill('3')
  await save(page)
  await page.goto('/')
  const edited = await read(page)
  expect.soft(edited.decisions.map(d => d.status)).toEqual(['invalidated', 'invalidated'])
  await expect(page.getByText('Текущий план — 4 · 4 · 4 · 4 · 4')).toBeVisible()
  await expect(page.getByText('Предлагаем — 4 · 3 · 3 · 3 · 3')).toBeVisible()
})

test('progress separates full and quick sessions and follows corrections and elapsed slots', async ({ page }) => {
  await page.goto('/progress')
  await expect(page.getByText('История тренировок пока пуста.')).toBeVisible()
  await setup(page)
  await page.goto('/progress')
  await expect(page.getByText('Пока нет прошедших тренировок')).toBeVisible()
  await expect(page.getByText('Результатов тестов пока нет.')).toBeVisible()
  await expect(page.getByText(/подтверждённой техникой: —/)).toBeVisible()
  await expect(page.getByText('Текущий план — 4 · 4 · 4 · 4 · 4')).toBeVisible()
  for (const quick of [false, true]) {
    const time = Date.parse(quick ? '2026-12-04T16:10Z' : '2026-12-02T16:00Z')
    await page.clock.setFixedTime(time)
    await page.goto('/')
    await click(page, quick ? 'Короткая тренировка' : 'Начать', 'Готов', 'Разминка выполнена')
    for (let i = 0; i < (quick ? 2 : 5); i++) {
      if (i) {
        await expect(page.getByRole('timer')).toBeVisible()
        await page.clock.setFixedTime(time + i * 120000)
        await click(page, 'Можно начинать')
      }
      await page.getByRole('spinbutton').fill('4')
      await click(page, 'Подтвердить подход')
    }
    await click(page, 'Сохранить итог')
    await expect(page.getByRole('heading', { name: 'Тренировка завершена' })).toBeVisible()
    await page.goto('/progress')
    const count = quick ? 2 : 1
    await expect(page.getByText('Начато по расписанию — ' + count + ' из ' + count)).toBeVisible()
    await expect(page.getByText('Полное выполнение — 1 из ' + count)).toBeVisible()
    await expect(page.getByText('Завершено коротких — ' + Number(quick))).toBeVisible()
    if (!quick) {
      await page.clock.setFixedTime(Date.parse('2026-12-04T16:07Z'))
      await page.reload()
      await expect(page.getByText('Полное выполнение — 1 из 1')).toBeVisible()
    }
  }
  await expect(page.getByText('Подтягивания за неделю — 28')).toBeVisible()
  await page.getByRole('link', { name: /Короткая/ }).click()
  await click(page, 'Исправить запись')
  await page.getByRole('spinbutton').first().fill('0')
  await save(page)
  await page.goto('/progress')
  await expect(page.getByText('Завершено коротких — 0')).toBeVisible()
  await expect(page.getByText('Начато по расписанию — 2 из 2')).toBeVisible()
  await expect(page.getByText('Подтягивания за неделю — 24')).toBeVisible()
  await click(page, 'Следующая неделя')
  await expect(page.getByText('Пока нет прошедших тренировок')).toBeVisible()
  await expect(page.getByText('Подтягивания за неделю — 0')).toBeVisible()
})
