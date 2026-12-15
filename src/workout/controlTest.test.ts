import { expect, test } from 'vitest'
import type { SetLog } from '../storage/workoutRepository'
import { bestObservedSet, canTest, testCalibration, testSnapshot } from './controlTest'
import type { ProgressionInput } from './progression'
import { summarizeReadiness } from './readiness'
import { createInitialProfile, equipmentOptions, getProfilePlan } from './stageA'

const day = 86_400_000
const { profile, calibration } = createInitialProfile({
  name: 'Test', timezone: 'UTC', maxReps: 9, goalReps: 10,
  capabilities: [equipmentOptions[0].capability], equipment: [equipmentOptions[0].value],
  schedule: [1, 4].map(weekday => ({ weekday, time: '10:00' })),
}, 0)
const ready = summarizeReadiness([])
const planSnapshot = testSnapshot(calibration, 'session')
const result: SetLog = {
  ...planSnapshot.sets[0], sessionId: 'session', actualSeconds: null, actualReps: 7,
  attempted: true, formConfirmed: true, status: 'done', performedAt: 14 * day, savedAt: 15 * day,
}
function history(...sets: SetLog[]): ProgressionInput['history'] {
  return [{ sets, session: {
    id: 'session', status: 'completed', mode: 'standard', planSnapshot,
    mainPlanOverridden: false, mainRestOverridden: false, extraMainWork: false,
  } }]
}

test('campaign and test use inclusive periods, every pull attempt independently gates recovery', () => {
  expect(canTest(profile, calibration, ready, [], 14 * day - 1)).toBe(false)
  expect(canTest(profile, calibration, ready, [], 14 * day)).toBe(true)
  const next = testCalibration(result, 10)
  const attempts = history({ ...result, exerciseId: 'negative_pullup', actualReps: 0, performedAt: 27 * day })
  expect(canTest(profile, next, ready, [], 28 * day - 1)).toBe(false)
  expect(canTest(profile, next, ready, [], 28 * day)).toBe(true)
  expect(canTest(profile, next, ready, attempts, 29 * day - 1)).toBe(false)
  expect(canTest(profile, next, ready, attempts, 29 * day)).toBe(true)
  expect(canTest({ ...profile, capabilities: [] }, next, ready, [], 29 * day)).toBe(false)
  for (const painExerciseIds of [[], ['pushup_floor']]) {
    const pain = summarizeReadiness([{ id: 'event', readiness: 'pain', checkedAt: 1, resolvedPainEventIds: [], painExerciseIds }])
    expect(canTest(profile, next, pain, attempts, 29 * day)).toBe(false)
  }
})

test('new calibration preserves working volume within the new cap or initializes from scratch', () => {
  const prior = [5, 4, 4, 4, 4]
  const next = testCalibration(result, 10, prior)
  expect(next.startingSets).toEqual(prior)
  expect(getProfilePlan(profile, next)?.sets).toEqual(prior)
  expect(testCalibration({ ...result, actualReps: 4 }, 10, prior).startingSets).toEqual([3, 3, 3, 3, 3])
  expect(testCalibration(result, 10, [2, 1, 1, 2, 1]).startingSets).toEqual([2, 2, 1, 1, 1])
  expect(testCalibration(result, 10, prior).id).not.toBe(next.id)
  expect(getProfilePlan(profile, testCalibration(result, 10))?.sets).toEqual([3, 3, 3, 3, 3])
  for (const actualReps of [0, 1, 10, 11]) {
    const manual = testCalibration({ ...result, actualReps }, 20, prior)
    expect(getProfilePlan({ ...profile, goalReps: 20 }, manual)?.kind).toBe('manual')
    expect(manual.startingSets).toBeUndefined()
  }
  expect(getProfilePlan({ ...profile, goalReps: 7 }, testCalibration(result, 7, prior))?.kind).toBe('goal_complete')
})

test('only completed clean reps of the target variation count towards the historical best', () => {
  expect(bestObservedSet([])).toBeUndefined()
  expect(bestObservedSet(history(
    { ...result, actualReps: 20, formConfirmed: false },
    { ...result, actualReps: 18, movementStandardId: 'other' },
    { ...result, actualReps: 16, exerciseId: 'pushup_floor' },
    { ...result, actualReps: 14, attempted: false },
    result, { ...result, actualReps: 0, formConfirmed: false },
  ))).toBe(7)
})
