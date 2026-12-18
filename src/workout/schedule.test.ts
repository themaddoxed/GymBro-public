import { expect, test } from 'vitest'
import { availableSlot, horizon, localInstant, occurrences, weekSummary, type ScheduleRevision, type ScheduleSlot } from './schedule'

const timezone = 'Europe/Moscow'
const now = Date.parse('2026-12-06T20:58Z')
const schedule: ScheduleRevision = {
  id: 'revision', scheduleId: 'schedule', weekdays: [1, 3], localTime: ['00:30', '19:00'],
  timezone, effectiveFrom: now, through: null, revision: 1,
}
const slots: ScheduleSlot[] = occurrences(schedule, '2026-12-14').map((item, index) => ({
  ...item, id: String(index), scheduleId: schedule.scheduleId, scheduleRevisionId: schedule.id,
  timezone, status: 'planned', movedFrom: null, linkedSessionId: null,
}))

test('the local week starts on Monday even while UTC is still Sunday', () => {
  expect(slots[0]).toMatchObject({ plannedAt: Date.parse('2026-12-06T21:30Z'), originalLocalDate: '2026-12-07' })
  expect(weekSummary(slots, '2026-12-06', now, 0).week).toEqual([])
  expect(weekSummary(slots, '2026-12-06', now, 1).week).toEqual(slots.slice(0, 2))
  expect(weekSummary(slots, '2026-12-07', now, 0).passed).toBe(0)
  expect(horizon(now, timezone)).toBe('2027-01-31')
})

test('recovery can delay the displayed start but cannot rewrite or roll over a slot', () => {
  const eligible = Date.parse('2026-12-09T16:10Z')
  for (const at of [now, eligible - 1, eligible]) {
    expect(availableSlot(slots, [schedule], at, eligible)).toEqual({ slot: slots[1], suggestedAt: eligible })
  }
  expect(weekSummary(slots, '2026-12-09', eligible - 1, 0, eligible).passed).toBe(1)
  expect(weekSummary(slots, '2026-12-09', eligible, 0, eligible).passed).toBe(2)
  const tomorrow = Date.parse('2026-12-09T21:00Z')
  expect(weekSummary(slots, '2026-12-09', eligible - 1, 0, tomorrow).passed).toBe(2)
  expect(slots[1].plannedAt).toBe(Date.parse('2026-12-09T16:00Z'))
  expect(availableSlot(slots, [schedule], Date.parse('2026-12-09T21:00Z'), eligible)?.slot).toEqual(slots[2])
})

test('count each elapsed slot once, using its new date and excluding cancelled or future slots', () => {
  const moved = { ...slots[0], plannedAt: slots[2].plannedAt + 86_400_000, movedFrom: slots[0].plannedAt,
    linkedSessionId: 'session', status: 'partial' as const }
  const input = [moved, moved, { ...slots[1], status: 'cancelled' as const }, slots[2]]
  expect(weekSummary(input, '2026-12-07', moved.plannedAt, 0).week).toEqual([])
  expect(weekSummary(input, '2026-12-14', moved.plannedAt - 1, 0)).toMatchObject({ passed: 1, started: 0 })
  expect(weekSummary(input, '2026-12-14', moved.plannedAt, 0)).toMatchObject({ passed: 2, started: 1 })
})

test('only actual attempts of the linked session count once the slot has passed', () => {
  const slot = { ...slots[0], linkedSessionId: 'active' }
  const attempt = { sessionId: 'active', status: 'done' as const, attempted: true }
  const summary = (sets: Parameters<typeof weekSummary>[5], at = slot.plannedAt) =>
    weekSummary([slot, slot], slot.originalLocalDate, at, 0, null, sets)
  expect(summary([{ ...attempt, status: 'skipped', attempted: false }]).started).toBe(0)
  expect(summary([{ ...attempt, sessionId: 'unlinked' }]).started).toBe(0)
  expect(summary([attempt], slot.plannedAt - 1)).toMatchObject({ passed: 0, started: 0 })
  expect(summary([attempt, attempt])).toMatchObject({ passed: 1, started: 1 })
})

test('revision boundaries and the generation cursor exclude earlier dates, even across daylight saving', () => {
  const revision = { ...schedule, revision: 2, effectiveFrom: slots[0].plannedAt }
  expect(occurrences(revision, '2026-12-07')).toEqual([])
  expect(occurrences({ ...revision, through: '2026-12-09' }, '2026-12-14'))
    .toEqual([{ originalLocalDate: '2026-12-14', plannedAt: slots[2].plannedAt }])
  expect(localInstant('2027-03-28', '02:30', 'Europe/Berlin')).toBe(Date.parse('2027-03-28T01:30Z'))
  expect(localInstant('2027-10-31', '02:30', 'Europe/Berlin')).toBe(Date.parse('2027-10-31T00:30Z'))
  expect(() => localInstant('2027-02-29', '12:00', timezone)).toThrow(RangeError)
})

test('a retained occurrence is available through its local day, even for a late start', () => {
  const wednesday = slots[1]
  const revised = { ...schedule, id: 'next', revision: 2, effectiveFrom: wednesday.plannedAt + 300_000 }
  const eligible = wednesday.plannedAt + 600_000
  expect(availableSlot([wednesday], [schedule, revised], revised.effectiveFrom, eligible))
    .toEqual({ slot: wednesday, suggestedAt: eligible })
  const late = { ...wednesday, status: 'missed' as const }
  expect(availableSlot([late], [schedule, revised], eligible + 1, null)?.slot).toEqual(late)
  expect(availableSlot([late], [schedule, revised], Date.parse('2026-12-09T21:00Z'), null)).toBeUndefined()
})

test('a same-day revision cannot offer the retired time or claim a second session', () => {
  const retired = { ...slots[0], scheduleRevisionId: 'old', status: 'missed' as const, id: 'old-slot' }
  const current = { ...slots[0], plannedAt: slots[0].plannedAt + 3600_000 }
  const versions = [{ ...schedule, id: retired.scheduleRevisionId, effectiveFrom: now - 3600_000 }, { ...schedule, revision: 2 }]
  expect(availableSlot([retired, current], versions, retired.plannedAt, null)?.slot).toEqual(current)
  expect(availableSlot([{ ...retired, linkedSessionId: 'workout' }, current], versions, retired.plannedAt, null))
    .toBeUndefined()
})

test('a later timezone edit cannot extend the day of a retained occurrence', () => {
  const plannedAt = Date.parse('2026-12-07T10:00Z') // 19:00 in Tokyo and 13:00 in Moscow
  const retained = { ...slots[0], timezone: 'Asia/Tokyo', plannedAt, status: 'missed' as const }
  const moscow = { ...schedule, id: 'moscow', revision: 2, effectiveFrom: plannedAt + 1 }
  const midnight = Date.parse('2026-12-07T15:00Z')
  expect(availableSlot([retained], [schedule, moscow], midnight - 1, null)?.slot).toEqual(retained)
  expect(availableSlot([retained], [schedule, moscow], midnight, null)).toBeUndefined()
})

test('a clock gap merges coincident starts only on the affected Sunday', () => {
  const berlin = {
    ...schedule, timezone: 'Europe/Berlin', effectiveFrom: Date.parse('2027-03-26T10:00Z'),
    weekdays: [7, 7], localTime: ['02:30', '03:30'],
  }
  for (const localTime of [berlin.localTime, [...berlin.localTime].reverse()]) {
    expect(occurrences({ ...berlin, localTime }, '2027-04-04').sort((a, b) => a.plannedAt - b.plannedAt)).toEqual([
      { originalLocalDate: '2027-03-28', plannedAt: Date.parse('2027-03-28T01:30Z') },
      { originalLocalDate: '2027-04-04', plannedAt: Date.parse('2027-04-04T00:30Z') },
      { originalLocalDate: '2027-04-04', plannedAt: Date.parse('2027-04-04T01:30Z') },
    ])
  }
})
