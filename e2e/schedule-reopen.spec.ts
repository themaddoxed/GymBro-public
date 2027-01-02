import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import type { ScheduleRevision } from '../src/workout/schedule'

test('rapid edits preserve untouched times even when the profile notification trails the calendar', async ({ page }) => {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const edit = button('Изменить расписание')
  const save = button('Сохранить расписание')
  const time = (index: number) => page.getByLabel(`Время занятия ${index}`)
  const times = () => page.getByLabel(/^Время занятия /).evaluateAll(inputs =>
    inputs.map(input => (input as HTMLInputElement).value))

  await page.clock.setFixedTime(new Date('2026-12-07T08:00Z'))
  await page.goto('/')
  await button('Настроить профиль').click()
  await page.getByLabel('Часовой пояс').fill('UTC')
  await time(1).fill('12:05')
  await time(2).fill('13:06')
  await button('Сохранить профиль').click()
  await edit.press('Enter')
  expect(await times()).toEqual(['12:05', '13:06', '19:00'])

  // Simulate the program subscription still showing the initial schedule.
  // Leave calendar reads, committed records and write transactions untouched.
  const reader = await page.evaluateHandle(() => {
    const original = IDBObjectStore.prototype.get
    let staleReads = 0
    IDBObjectStore.prototype.get = function (...args) {
      const request = original.apply(this, args)
      if (this.name === 'profiles' && this.transaction.mode === 'readonly'
        && this.transaction.objectStoreNames.contains('calibrations')) {
        request.addEventListener('success', () => {
          if (request.result?.preferences.currentSchedule) {
            delete request.result.preferences.currentSchedule
            staleReads++
          }
        })
      }
      return request
    }
    return {
      count: () => staleReads,
      restore() { IDBObjectStore.prototype.get = original },
    }
  })
  await time(1).fill('14:07')
  await save.press('Enter')
  await expect(page.getByText(/Ближайшее занятие.*14:07/)).toBeVisible()
  await expect.poll(() => reader.evaluate(r => r.count())).toBeGreaterThan(0)
  await edit.press('Enter')
  const reopened = await times()
  await reader.evaluate(r => r.restore())
  await time(2).fill('15:08')
  await save.press('Enter')
  await edit.press('Enter')
  const finalTimes = ['14:07', '15:08', '19:00']
  const finalReopened = await times()
  await button('Без изменений').click()
  const download = page.waitForEvent('download')
  await button('Скачать копию JSON').click()
  const { scheduleRevisions } = JSON.parse(await readFile(await (await download).path(), 'utf8'))
  const revisions: ScheduleRevision[] = scheduleRevisions
  expect(revisions.sort((a, b) => a.revision - b.revision).map(item => item.localTime)).toEqual([
    ['12:05', '13:06', '19:00'], ['14:07', '13:06', '19:00'], finalTimes,
  ])
  expect(finalReopened).toEqual(finalTimes)
  expect(reopened).toEqual(['14:07', '13:06', '19:00'])
})
