import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import manifest from '../package.json' with { type: 'json' }
import { catalogVersion, getCatalog } from '../src/catalog'
import { algorithmVersion } from '../src/workout/stageA'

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
