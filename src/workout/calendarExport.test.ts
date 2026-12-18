import { expect, test } from 'vitest'
import { calendarFile } from './calendarExport'
import { localInstant } from './schedule'

const url = 'https://example.org/'
const planned = (id: string, plannedAt: number) => ({ id, plannedAt, status: 'planned' as const })

test('eight local weeks include the start and exclude the end across daylight saving', () => {
  const zone = 'America/New_York'
  const start = localInstant('2026-03-01', '19:00', zone)
  const end = localInstant('2026-04-26', '19:00', zone)
  const file = calendarFile([
    planned('before', start - 60_000), planned('first', start),
    planned('last', end - 60_000), planned('after', end),
  ], zone, start, url)
  expect(file?.match(/UID:.+/g)).toEqual(['UID:first@gymbro', 'UID:last@gymbro'])
  expect(file?.match(/DTSTART:.+/g)).toEqual(['DTSTART:20260302T000000Z', 'DTSTART:20260426T225900Z'])
  expect(calendarFile([planned('after', end)], zone, start, url)).toBeNull()
})

test('moving an occurrence across dates keeps its UID and only its current time', () => {
  const zone = 'Europe/Moscow'
  const now = Date.parse('2026-12-07T15:00Z')
  const first = planned('first', localInstant('2026-12-07', '19:00', zone))
  const second = planned('second', localInstant('2026-12-09', '19:00', zone))
  const before = calendarFile([first, second], zone, now, url)
  const after = calendarFile([
    { ...first, plannedAt: localInstant('2026-12-08', '19:10', zone) },
    { ...second, status: 'cancelled' },
  ], zone, now, url)
  expect(before?.match(/UID:.+/g)).toEqual(['UID:first@gymbro', 'UID:second@gymbro'])
  expect(after?.match(/UID:.+/g)).toEqual(['UID:first@gymbro'])
  expect(after?.match(/DTSTART:.+/g)).toEqual(['DTSTART:20261208T161000Z'])
  expect(after).toContain('DTEND:20261208T163500Z')
})
