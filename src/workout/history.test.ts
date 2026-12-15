import { expect, test } from 'vitest'
import { bestObservedSet, testSnapshot } from './controlTest'
import { correctedSets, manualWorkout, recalibrate } from './history'
import { recoveryDeadline } from './progression'
import { createInitialProfile, getProfilePlan, pullUpId } from './stageA'
import { getResult } from './result'

const { profile, calibration } = createInitialProfile({
  name: 'Test', timezone: 'Asia/Tokyo', maxReps: 9, goalReps: 10, capabilities: [], equipment: [],
  schedule: [1, 4].map(weekday => ({ weekday, time: '10:00' })),
}, 0)
const now = Date.parse('2026-11-12T23:45Z')
const entry = { exerciseId: pullUpId, performedAt: now, values: [1, 1, 1, 1, 1], formConfirmed: true }
const manual = manualWorkout(profile, calibration, entry, now + 42)

test('manual attempts use actual time, separate volume and record and preserve a zero', () => {
  expect(manual.session).toMatchObject({ localDate: '2026-11-13', mode: 'manual', status: 'completed', slotId: null })
  expect(getResult(manual)).toMatchObject({ best: 1, total: 5, mainBlockCompleted: false })
  expect(bestObservedSet([manual])).toBe(1)
  expect(recoveryDeadline([manual])).toBe(now + 48 * 3600000)
  const zero = manualWorkout(profile, calibration, { ...entry, values: [0] }, now)
  expect(zero.sets[0]).toMatchObject({ actualReps: 0, attempted: true, actualSeconds: null })
  expect(recoveryDeadline([zero])).toBe(now + 48 * 3600000)
  for (const bad of [{ values: [] }, { values: [-1] }, { values: [1.5] }, { performedAt: now + 1 }, { exerciseId: '?' }]) {
    expect(() => manualWorkout(profile, calibration, { ...entry, ...bad }, now)).toThrow()
  }
})

function testResult(id: string, reps: number, at: number) {
  const planSnapshot = testSnapshot(calibration, id)
  const session = { ...manual.session, mode: 'test' as const, id, planSnapshot }
  const sets = [{ ...manual.sets[0], ...planSnapshot.sets[0], sessionId: id, actualReps: reps, performedAt: at }]
  return { session, sets }
}

test('recalibration ranks by attempt then session id, accepts zero and ignores unrelated or unconfirmed work', () => {
  const older = testResult('z', 8, now - 1)
  const a = testResult('a', 10, now)
  const b = testResult('b', 0, now)
  b.sets[0].formConfirmed = false
  const invalid = testResult('c', 14, now)
  invalid.sets[0].formConfirmed = false
  for (const history of [[a, older, b, manual, invalid], [b, older, a]]) {
    expect(recalibrate(profile, history, [calibration])).toMatchObject({ sourceSessionId: 'b', maxReps: 0 })
  }
  const changes = [{ id: a.sets[0].id, actual: 7, formConfirmed: true }]
  const sets = correctedSets(a.session, a.sets, changes, now + 100)
  expect(sets[0]).toMatchObject({ actualReps: 7, performedAt: now, savedAt: now + 100 })
  const corrected = { ...a, sets }
  const next = recalibrate(profile, [older, corrected], [calibration])
  expect(getProfilePlan(profile, next)?.sets).toEqual([3, 3, 3, 3, 3])
  expect(recalibrate(profile, [corrected], [calibration]).id).not.toBe(next.id)
  const fallback = recalibrate(profile, [manual], [calibration, next])
  expect(fallback).toEqual({ ...calibration, id: expect.any(String) })
  expect(fallback.id).not.toBe(calibration.id)
})
