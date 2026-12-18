import { expect, test } from 'vitest'
import type { Session } from '../storage/workoutRepository'
import { manualWorkout } from './history'
import { campaign, weeklyMetrics } from './campaign'
import { weekSummary, type ScheduleSlot } from './schedule'
import { createInitialProfile, pullUpId } from './stageA'

const { profile, calibration } = createInitialProfile({
  name: 'Test', timezone: 'Asia/Tokyo', maxReps: 9, goalReps: 10, capabilities: [], equipment: [],
  schedule: [1, 4].map(weekday => ({ weekday, time: '10:00' })),
}, 0)
const start = Date.parse('2026-11-12T14:59Z')

function workout(mode: Session['mode'], values: number[], status: Session['status'] = 'completed', at = start) {
  const item = manualWorkout(profile, calibration, {
    exerciseId: pullUpId, performedAt: at, values, formConfirmed: true,
  }, at)
  return { ...item, session: { ...item.session, mode, status, endedAt: at + 120_000 } }
}

test('singles count as volume only, the profile estimate is never a record', () => {
  expect(campaign([])).toMatchObject({ total: 0, best: undefined, totalXp: 0, level: 1, achievements: { first: false } })
  const single = workout('standard', [1, 1, 1, 1, 1])
  expect(campaign([single, single])).toMatchObject({
    total: 5, best: 1, totalXp: 100, level: 1,
    achievements: { first: true, fiveWorkouts: false, fiveReps: false, tenReps: false },
  })
})

test('only confirmed strict sets unlock physical achievements, even in a manual entry', () => {
  const manual = workout('manual', [5, 12, 14, 16, 18, 20, 22])
  const [, unconfirmed, other, different, skipped, pending, notAttempted] = manual.sets
  unconfirmed.formConfirmed = false
  other.exerciseId = 'pushup_floor'
  different.movementStandardId = 'other'
  skipped.status = 'skipped'
  pending.status = 'pending'
  notAttempted.attempted = false
  expect(campaign([manual])).toMatchObject({
    total: 33, best: 5, totalXp: 0, achievements: { fiveReps: true, tenReps: false },
  })
  unconfirmed.formConfirmed = true
  expect(campaign([manual])).toMatchObject({ best: 12, totalXp: 0, achievements: { tenReps: true } })
})

test('one award per saved start date, with deterministic ties and a fallback after removal', () => {
  const full = workout('standard', [6, 6, 6, 6, 6])
  const partial = workout('standard', [1], 'partial')
  const quick = workout('quick', [2, 2])
  const control = workout('test', [10], 'completed', start + 1)
  const tomorrow = workout('test', [10], 'completed', start + 60_000)
  const all = [partial, quick, control, full, tomorrow]
  expect(campaign(all).awards).toEqual(new Map([[full.session.id, 100], [tomorrow.session.id, 40]]))
  expect(campaign(all).totalXp).toBe(140)
  expect(campaign([...all].reverse())).toEqual(campaign(all))
  expect(campaign([control, quick, partial]).awards).toEqual(new Map([[quick.session.id, 40]]))
  const tie = workout('test', [5])
  const winner = [tie.session.id, quick.session.id].sort()[0]
  expect(campaign([tie, quick]).awards).toEqual(new Map([[winner, 40]]))
  expect(campaign([quick, tie]).awards).toEqual(new Map([[winner, 40]]))
  expect(campaign([partial]).totalXp).toBe(20)
})

test('no points without a successful rep, no award for an open or abandoned session', () => {
  const active = workout('standard', [11], 'active')
  active.session.phase = 'rest'
  const cancelled = { ...workout('quick', [0], 'abandoned'), sets: [] }
  expect(campaign([active, cancelled])).toEqual(campaign([]))
  const timed = workout('standard', [0], 'partial')
  Object.assign(timed.sets[0], { exerciseId: 'dead_hang_two_hands', trackingUnit: 'seconds', actualReps: null, actualSeconds: 30 })
  expect(campaign([timed, workout('test', [0]), workout('quick', [0], 'partial')]).totalXp).toBe(0)
})

test('five distinct completions and the level boundary follow corrected history', () => {
  const days = Array.from({ length: 5 }, (_, i) => workout('standard', [1, 1, 1, 1, 1], 'completed', start + i * 86400000))
  expect(campaign([...days, ...days])).toMatchObject({ totalXp: 500, level: 2, achievements: { fiveWorkouts: true } })
  days[4].session.status = 'partial'
  expect(campaign([...days, ...days])).toMatchObject({ totalXp: 420, level: 1, achievements: { fiveWorkouts: false } })
})

test('only unique elapsed, non-cancelled slots with completed standard sessions count as full', () => {
  const full = workout('standard', [1, 1, 1, 1, 1])
  const quick = workout('quick', [2])
  const partial = workout('standard', [1], 'partial')
  const manual = workout('manual', [4])
  const earlier = workout('quick', [6], 'completed', start - 7 * 86400000)
  function linked({ session }: typeof full, id: string, status: ScheduleSlot['status'], plannedAt = start): ScheduleSlot {
    session.slotId = id
    return {
      id, status, plannedAt, originalLocalDate: session.localDate, timezone: session.timezoneAtStart,
      scheduleId: 'schedule', scheduleRevisionId: 'revision', linkedSessionId: session.id, movedFrom: null,
    }
  }
  const elapsed = linked(full, 'full', 'completed')
  const future = workout('standard', [3])
  const cancelled = { ...elapsed, id: 'cancelled', linkedSessionId: null, status: 'cancelled' } as const
  const slots = [elapsed, elapsed, cancelled, linked(quick, 'quick', 'completed'),
    linked(partial, 'partial', 'partial'), linked(future, 'future', 'completed', start + 30000)]
  const history = [full, full, quick, quick, partial, manual, earlier, future]
  const summary = weekSummary(slots, full.session.localDate, start, 0)
  expect(summary).toMatchObject({ passed: 3, started: 3 })
  expect(weeklyMetrics(summary, history)).toEqual({ full: 1, quick: 1, unscheduled: 1, volume: 15 })
  expect(weeklyMetrics(weekSummary(slots, full.session.localDate, start + 30000, 0), history).full).toBe(2)
})
