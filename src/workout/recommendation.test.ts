import { expect, test } from 'vitest'
import { createInitialProfile, nextTrainingSlot } from './stageA'

function schedule(timezone: string, weekdays = [1, 3, 5]) {
  return createInitialProfile({
    name: 'Test', timezone, maxReps: 3, goalReps: 10, capabilities: [], equipment: [],
    schedule: weekdays.map(weekday => ({ weekday, time: '19:00' })),
  }, 0).profile
}

test('recovery shifts a same-day slot without moving the weekly schedule', () => {
  const profile = schedule('Europe/Moscow')
  const now = Date.parse('2026-12-07T16:10Z')
  const eligible = Date.parse('2026-12-09T16:10Z')
  const expected = { plannedAt: Date.parse('2026-12-09T16:00Z'), suggestedAt: eligible }
  expect(nextTrainingSlot(profile, now, eligible)).toEqual(expected)
  expect(nextTrainingSlot(profile, eligible, eligible)).toEqual(expected)
  expect(nextTrainingSlot(profile, eligible, null)?.plannedAt).toBe(expected.plannedAt)
  expect(nextTrainingSlot(profile, Date.parse('2026-12-09T21:00Z'), eligible)?.plannedAt)
    .toBe(Date.parse('2026-12-11T16:00Z'))
})

test('local dates exclude a day too early and roll over the weekend', () => {
  const profile = schedule('Asia/Tokyo')
  const now = Date.parse('2026-12-09T15:00Z')
  const eligible = now + 48 * 3600_000
  expect(nextTrainingSlot(profile, now, eligible)).toEqual({
    plannedAt: Date.parse('2026-12-14T10:00Z'), suggestedAt: Date.parse('2026-12-14T10:00Z'),
  })
})

test('spring clock change keeps 48 elapsed hours even with a 47-hour schedule', () => {
  const now = Date.parse('2027-03-26T18:00Z')
  const eligible = now + 48 * 3600_000
  expect(nextTrainingSlot(schedule('Europe/Berlin', [5, 7]), now, eligible)).toEqual({
    plannedAt: Date.parse('2027-03-28T17:00Z'), suggestedAt: eligible,
  })
})
