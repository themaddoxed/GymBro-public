import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'

async function download(page: Page) {
  await page.getByText('Экспорт в календарь', { exact: true }).click()
  const pending = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Скачать .ics' }).click()
  const file = await pending
  expect(file.suggestedFilename()).toBe('gymbro.ics')
  const text = await readFile(await file.path(), 'utf8')
  expect(text.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true)
  expect(text.endsWith('END:VCALENDAR\r\n')).toBe(true)
  await expect(page.getByText('Добавь события в календарь и проверь его уведомления')).toBeVisible()
  await page.getByText('Экспорт в календарь', { exact: true }).click()
  const events = text.split('BEGIN:VEVENT\r\n').slice(1)
  const ids = events.map(event => {
    expect(event).toContain('SUMMARY:GymBro\r\nURL:' + new URL('/', page.url()).href + '\r\n')
    expect(event).toContain('BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT10M\r\nDESCRIPTION:GymBro\r\nEND:VALARM\r\nEND:VEVENT\r\n')
    expect(event).toMatch(/DTSTAMP:\d{8}T\d{6}Z\r\n/)
    const id = event.match(/^UID:(.+)$/m)?.[1]
    expect(id).toBeTruthy()
    return id
  })
  expect(new Set(ids).size).toBe(events.length)
  return events.map((event, index) => ({
    id: ids[index], start: event.match(/^DTSTART:(.+)$/m)?.[1], end: event.match(/^DTEND:(.+)$/m)?.[1],
  }))
}

test('downloads eight weeks twice and reflects edits without changing occurrence identities', async ({ page }) => {
  const click = (name: string | RegExp) => page.getByRole('button', { name, exact: true }).click()
  await page.clock.setFixedTime(new Date('2026-12-07T15:00Z'))
  await page.goto('/')
  await click('Настроить профиль')
  await click('Сохранить профиль')
  const initial = await download(page)
  expect(initial).toHaveLength(24)
  for (const [index, event] of initial.entries()) {
    const day = new Date(Date.UTC(2026, 11, 7 + Math.floor(index / 3) * 7 + index % 3 * 2))
    const date = day.toISOString().slice(0, 10).replaceAll('-', '')
    expect(event).toMatchObject({ start: date + 'T160000Z', end: date + 'T162500Z' })
  }
  expect(await download(page)).toEqual(initial)
  await click('Перенести занятие')
  await page.getByLabel('Новое время').fill('19:10')
  await click('Сохранить перенос')
  const moved = await download(page)
  expect(moved).toEqual([{ ...initial[0], start: '20261207T161000Z', end: '20261207T163500Z' }, ...initial.slice(1)])
  await page.getByText('Расписание по неделям').click()
  await click(/Изменить занятие 09\.12/)
  await click('Отменить это занятие')
  expect(await download(page)).toEqual([moved[0], ...moved.slice(2)])
})
