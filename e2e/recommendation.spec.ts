import { expect, test, type Page } from '@playwright/test'
import type { Feedback, ReadinessCheck, Session, SetLog } from '../src/storage/workoutRepository'
import type { PlanChange } from '../src/workout/recommendation'

const start = Date.parse('2026-12-07T16:08Z')
const recovery = 48 * 3600_000
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const at = (page: Page, time: number) => page.clock.setFixedTime(new Date(time))

async function read(page: Page) {
  return page.evaluate(async () => {
    const get = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await get(indexedDB.open('gymbro'))
    try {
      const tx = db.transaction(['sessions', 'setLogs', 'readinessChecks', 'feedback', 'recommendations'])
      const [sessions, logs, checks, feedback, changes] = await Promise.all([
        get<Session[]>(tx.objectStore('sessions').getAll()),
        get<SetLog[]>(tx.objectStore('setLogs').getAll()),
        get<ReadinessCheck[]>(tx.objectStore('readinessChecks').getAll()),
        get<Feedback[]>(tx.objectStore('feedback').getAll()),
        get<PlanChange[]>(tx.objectStore('recommendations').getAll()),
      ])
      return { sessions, logs, checks, feedback, changes }
    } finally { db.close() }
  })
}

async function setup(page: Page, maximum = 3) {
  await at(page, start)
  await page.goto('/')
  await button(page, 'Настроить профиль').click()
  await page.getByLabel(/Текущий максимум/).fill(String(maximum))
  await button(page, 'Сохранить профиль').click()
  await expect(button(page, 'Начать')).toBeVisible()
}

async function enter(page: Page, reps: number, form = false) {
  await page.getByRole('spinbutton').fill(String(reps))
  const check = page.getByRole('checkbox', { name: 'Подтверждаю технику подтягиваний' })
  await expect(check).not.toBeChecked()
  if (form) await check.check()
  await button(page, 'Подтвердить подход').click()
}

async function finishRest(page: Page, deadline: number) {
  await at(page, deadline)
  await page.clock.fastForward(120_000)
  await button(page, 'Можно начинать').click()
}

async function save(page: Page) {
  await button(page, 'Сохранить итог').click()
  await page.getByRole('link', { name: 'Вернуться на сегодня' }).click()
}

test('fatigue replaces extras with two sets, then pain takes precedence over recovery', async ({ page }) => {
  await setup(page)
  await button(page, 'Начать с дополнениями').click()
  await button(page, 'Устал').click()
  await button(page, 'Начать короткую').click()
  await button(page, 'Разминка выполнена').click()
  await enter(page, 1)
  await expect(page.getByRole('timer')).toHaveText('2:00')
  const last = start + 120_000
  await finishRest(page, last)
  await enter(page, 1)
  await expect(button(page, 'Сохранить итог')).toBeEnabled()
  await at(page, last + 3600_000)
  await save(page)
  await expect(page.getByText(/19:00.*19:10/)).toBeVisible()
  await expect(page.getByRole('button', { name: /Начать|Короткая тренировка/ })).toHaveCount(0)
  const data = await read(page)
  expect(data.sessions).toMatchObject([{ mode: 'quick', status: 'completed', readinessCheckId: data.checks[0].id,
    planSnapshot: { mainSets: [1, 1], restSeconds: 120 } }])
  expect(data.checks).toMatchObject([{ readiness: 'tired' }])
  expect(data.logs).toMatchObject([{ formConfirmed: false }, { formConfirmed: false }])
  expect(data.feedback).toEqual([])
  await button(page, 'Есть боль').click()
  const affected = page.getByRole('checkbox', { name: 'Подтягивания', exact: true })
  await affected.click()
  await expect(affected).toBeChecked()
  await button(page, 'Подтвердить упражнения').click()
  await expect(page.getByText(/недоступны из-за отметки боли/)).toBeVisible()
  await page.reload()
  await expect(page.getByText(/недоступны из-за отметки боли/)).toBeVisible()
  await expect(page.getByText('Время для восстановления')).toHaveCount(0)
  await button(page, 'Снять отметку').click()
  await button(page, 'Подтвердить отсутствие боли').click()
  await expect(page.getByText('Время для восстановления')).toBeVisible()
  await at(page, last + recovery - 1)
  await page.reload()
  await expect(page.getByText('Время для восстановления')).toBeVisible()
  await at(page, last + recovery)
  await expect.poll(() => button(page, 'Начать').isVisible(), { intervals: [20] }).toBe(true)
})

for (const accept of [true, false]) {
  test(`return after a break remembers ${accept ? 'acceptance' : 'dismissal'} after reload`, async ({ page }) => {
    await setup(page, 4)
    for (const action of ['Начать', 'Готов', 'Разминка выполнена']) await button(page, action).click()
    await enter(page, 0)
    await expect(page.getByRole('timer')).toBeVisible()
    await button(page, 'Завершить досрочно').click()
    await save(page)
    await at(page, start + 14 * 86400_000)
    await expect(page.getByText(/Предлагаем — 2 · 2 · 2 · 1 · 1/)).toBeVisible()
    await button(page, accept ? 'Принять и начать' : 'Оставить прежний план').click()
    await expect(button(page, 'Готов')).toBeEnabled()
    await page.reload()
    await expect(button(page, 'Начать')).toBeEnabled()
    const expected = accept ? [2, 2, 2, 1, 1] : [2, 2, 2, 2, 2]
    for (const action of ['Начать', 'Готов', 'Разминка выполнена']) await button(page, action).click()
    const { changes, sessions } = await read(page)
    expect(changes).toMatchObject([{ status: accept ? 'accepted' : 'dismissed', currentSets: expected }])
    expect(sessions.find(s => s.status === 'active')?.planSnapshot.mainSets).toEqual(expected)
  })
}

async function completeBlock(page: Page, time: number, cancelEarly = false) {
  for (const action of ['Начать', 'Готов', 'Разминка выполнена']) await button(page, action).click()
  for (let i = 0; i < 5; i++) {
    if (i) {
      await expect(page.getByRole('timer')).toBeVisible()
      time += 120_000
      await finishRest(page, time)
    }
    await enter(page, 1, true)
    if (i === 0 && cancelEarly) {
      await expect(page.getByRole('timer')).toBeVisible()
      await button(page, 'Завершить досрочно').click()
      await page.getByLabel(/Как дались подтягивания/).selectOption('easy')
      await button(page, 'Продолжить тренировку').click()
    }
  }
  return time
}

test('cancelled early finish only counts effort selected again for the completed block', async ({ page }) => {
  await setup(page)
  let time = start
  for (const rateAgain of [false, true]) {
    time = await completeBlock(page, time, true)
    const effort = page.getByLabel(/Как дались подтягивания/)
    await expect.soft(effort).toHaveValue('')
    if (rateAgain) await effort.selectOption('easy')
    await save(page)
    await expect(page.getByText('Время для восстановления')).toBeVisible()
    const { feedback } = await read(page)
    expect.soft(feedback.map(row => row.mainBlockEffort)).toEqual(rateAgain ? ['easy'] : [])
    time += recovery
    await at(page, time)
  }
  await expect.poll(() => page.getByText('5 подходов по 1 повторению').isVisible(), { intervals: [20] }).toBe(true)
  await expect(button(page, 'Начать')).toBeEnabled()
})

test('explicit form and effort produce an increase and the short option uses the accepted vector', async ({ page }) => {
  await setup(page)
  let time = start
  for (let block = 0; block < 2; block++) {
    time = await completeBlock(page, time)
    await page.getByLabel(/Как дались подтягивания/).selectOption('easy')
    await save(page)
    await expect(page.getByText('Время для восстановления')).toBeVisible()
    time += recovery
    await at(page, time)
  }
  await expect.poll(() => page.getByText(/Предлагаем — 2 · 1 · 1 · 1 · 1/).isVisible(), { intervals: [20] }).toBe(true)
  const { logs, feedback } = await read(page)
  expect(logs.filter(log => log.formConfirmed)).toHaveLength(10)
  expect(feedback).toMatchObject([{ mainBlockEffort: 'easy' }, { mainBlockEffort: 'easy' }])
  for (const action of ['Принять и начать короткую', 'Готов', 'Разминка выполнена']) await button(page, action).click()
  const quick = (await read(page)).sessions.find(session => session.mode === 'quick')
  expect(quick?.planSnapshot.mainSets).toEqual([2, 1])
  await enter(page, 2, true)
  await expect(page.getByRole('timer')).toBeVisible()
  await finishRest(page, time + 120_000)
  await enter(page, 1, true)
  await button(page, 'Сохранить итог').click()
  await expect(page.getByText('За тренировку начислено 40 XP.')).toBeVisible()
  const before = await read(page)
  expect(before.changes).toMatchObject([{ status: 'accepted' }])
  await page.reload()
  await expect(page.getByText('За тренировку начислено 40 XP.')).toBeVisible()
  await page.goto('/progress')
  await expect(page.getByText('Уровень 1 · 240 XP')).toBeVisible()
  expect(await read(page)).toEqual(before)
})
