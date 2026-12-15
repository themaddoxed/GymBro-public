import { expect, test } from 'vitest'
import type { Calibration, SetLog } from '../storage/workoutRepository'
import { recommendNextPlan, type ProgressionInput } from './progression'
import { summarizeReadiness } from './readiness'
import { buildInitialSnapshot, pullUpId } from './stageA'

const day = 86_400_000
const minimum = [1, 1, 1, 1, 1]
const regular = [2, 2, 1, 1, 1]
const calibration: Calibration = {
  id: 'initial', maxReps: 3, source: 'initial', movementStandardId: 'pull-up-standard',
  recordedAt: 0, sourceSessionId: null,
}
type Workout = ProgressionInput['history'][number]
type Effort = 'easy' | 'normal' | 'unknown' | 'hard' | 'failure'

function snapshot(id: string, sets: number[], extras = false, baseline = calibration) {
  return buildInitialSnapshot(baseline, { kind: 'plan', sets, restSeconds: 120 }, id, extras ? 'withExtras' : 'main')
}

function workout(at: number, effort: Effort, sets = regular, extras = false, baseline = calibration): Workout {
  const id = String(at)
  const planSnapshot = snapshot(id, sets, extras, baseline)
  const failed = effort === 'failure'
  const logs = planSnapshot.sets.map((target, i): SetLog => ({
    ...target, sessionId: id, status: 'done', attempted: true,
    actualReps: failed ? 0 : target.targetReps, actualSeconds: null,
    performedAt: failed ? at : at + (i - 4) * 120_000, savedAt: at + day, formConfirmed: true,
  }))
  return {
    session: {
      id, planSnapshot, mode: 'standard', status: failed ? 'partial' : 'completed',
      mainRestOverridden: false, mainPlanOverridden: false, extraMainWork: false,
    },
    sets: failed ? logs.slice(0, 1) : logs,
    feedback: {
      mainBlockEffort: failed ? 'unknown' : effort, pain: false, painExerciseIds: [],
      earlyFinishReason: failed ? 'Не смог выполнить нагрузку' : null,
    },
  }
}

function input(history: Workout[], sets = regular, baseline = calibration): ProgressionInput {
  return {
    calibration: baseline, goalReps: 10, plan: snapshot('current', sets, false, baseline),
    history, readiness: summarizeReadiness([]),
  }
}

test.each([
  [minimum, [2, 1, 1, 1, 1]],
  [[2, 1, 1, 1, 1], regular],
  [regular, [2, 2, 2, 1, 1]],
])('raises only the first minimum in %j after two easy blocks', (sets, nextSets) => {
  const first = workout(day, 'easy', sets)
  const second = workout(3 * day, 'easy', sets)
  expect(recommendNextPlan(input([first], sets), 3 * day)).toMatchObject({ action: 'keep', nextSets: sets })
  const value = input([second, first], sets)
  const original = structuredClone(value)
  const decision = recommendNextPlan(value, 5 * day)
  expect(decision).toMatchObject({
    action: 'increase', nextSets, restSeconds: 120, reasonCode: 'two_easy',
    reason: expect.stringContaining('одно повторение'), basedOnSessionIds: [first.session.id, second.session.id],
    prescriptionKey: value.plan!.prescriptionKey, algorithmVersion: value.plan!.algorithmVersion,
    calibrationId: calibration.id,
  })
  expect(recommendNextPlan(value, 5 * day)).toEqual(decision)
  expect(value).toEqual(original)
})

test('stops at the cap', () => {
  const cap = [2, 2, 2, 2, 2]
  const value = input([workout(day, 'easy', cap), workout(3 * day, 'easy', cap)], cap)
  expect(recommendNextPlan(value, 5 * day)).toMatchObject({ action: 'keep', reasonCode: 'cap', nextSets: cap })
})

test('both easy blocks are in the rolling window and at least 48 hours apart', () => {
  const first = workout(day, 'easy')
  const value = input([first, workout(3 * day, 'easy')])
  expect(recommendNextPlan(value, 15 * day).action).toBe('increase')
  expect(recommendNextPlan(value, 15 * day + 1).action).toBe('keep')
  expect(recommendNextPlan(input([first, workout(3 * day - 1, 'easy')]), 5 * day).action).toBe('keep')
})

test('only the main block counts, whether extras are disabled, completed or skipped', () => {
  const decide = (second: Workout) => recommendNextPlan(input([workout(day, 'easy'), second]), 5 * day)
  const expected = decide(workout(3 * day, 'easy'))
  const extra = workout(3 * day, 'easy', regular, true)
  expect(decide(extra)).toEqual(expected)
  extra.session.status = 'partial'
  extra.sets = extra.sets.map(set => set.exerciseId === pullUpId ? set : {
    ...set, attempted: false, status: 'skipped', actualReps: null, performedAt: null, formConfirmed: false,
  })
  expect(decide(extra)).toEqual(expected)
  extra.feedback!.earlyFinishReason = 'Не смог выполнить нагрузку'
  extra.feedback!.mainBlockEffort = 'unknown'
  expect(recommendNextPlan(input([workout(day, 'hard'), extra]), 5 * day).action).toBe('keep')
})

const disqualifiers: Record<string, (block: Workout) => void> = {
  'hard effort': b => { b.feedback!.mainBlockEffort = 'hard' },
  'changed rest': b => { b.session.mainRestOverridden = true },
  'extra work': b => { b.session.extraMainWork = true },
  'extra set': b => { b.sets = [...b.sets, { ...b.sets[0], id: 'extra' }] },
  'extra rep': b => { b.sets[0].actualReps = 3 },
  'missed rep': b => { b.sets[0].actualReps = 1 },
  'unconfirmed form': b => { b.sets[0].formConfirmed = false },
  'pain during the block': b => { b.feedback!.pain = true },
}
test.each(Object.keys(disqualifiers))('no increase after %s', key => {
  const block = workout(3 * day, 'easy')
  disqualifiers[key](block)
  expect(recommendNextPlan(input([workout(day, 'easy'), block]), 5 * day).action).toBe('keep')
})

for (const first of ['failure', 'hard'] as const) {
  for (const second of ['failure', 'hard'] as const) {
    test(first + ' then ' + second + ' reduces volume or pauses at minimum after recovery', () => {
      for (const sets of [regular, minimum]) {
        const value = input([workout(day, first, sets), workout(15 * day, second, sets)], sets)
        expect(recommendNextPlan(value, 17 * day - 1)).toMatchObject({
          action: 'rest', eligibleAfter: new Date(17 * day).toISOString(), nextSets: null,
        })
        expect(recommendNextPlan(value, 17 * day)).toMatchObject(sets === minimum
          ? { action: 'pause', nextSets: null, reason: expect.stringContaining('переоцените') }
          : { action: 'decrease', nextSets: minimum, reasonCode: 'two_hard', reason: expect.stringContaining('трудными') })
        const late = input([workout(day, first, sets), workout(15 * day + 1, second, sets)], sets)
        expect(recommendNextPlan(late, 17 * day + 1).action).toBe('keep')
      }
    })
  }
}

test('two signals in one workout count once, lack of time alone is not failure', () => {
  const both = workout(day, 'failure')
  both.feedback!.mainBlockEffort = 'hard'
  expect(recommendNextPlan(input([both]), 3 * day).action).toBe('keep')
  const partial = workout(3 * day, 'failure')
  partial.feedback!.earlyFinishReason = 'Не хватило времени'
  expect(recommendNextPlan(input([both, partial]), 5 * day).action).toBe('keep')
  expect(recommendNextPlan(input([both, workout(3 * day, 'hard')]), 5 * day).action).toBe('decrease')
})

const interruptions: Record<string, (block: Workout) => void> = {
  quick: b => { b.session.mode = 'quick' },
  manual: b => { b.session.mode = 'manual' },
  test: b => { b.session.mode = 'test' },
  changed: b => { b.session.mainPlanOverridden = true },
  key: b => { b.session.planSnapshot.prescriptionKey = 'other' },
  calibration: b => { b.session.planSnapshot.calibration.id = 'other' },
  version: b => { b.session.planSnapshot.algorithmVersion = 'other' },
  rest: b => { b.session.planSnapshot.restSeconds = 150 },
  normal: b => { b.feedback!.mainBlockEffort = 'normal' },
  unknown: b => { b.feedback!.mainBlockEffort = 'unknown' },
  unrated: b => { b.feedback = undefined },
}
test.each(Object.keys(interruptions))('%s breaks both streaks', key => {
  for (const effort of ['hard', 'easy'] as const) {
    const between = workout(3 * day, effort)
    interruptions[key](between)
    const value = input([workout(day, effort), workout(5 * day, effort), between])
    expect(recommendNextPlan(value, 7 * day).action).toBe('keep')
  }
})

test('empty starts, skipped pulls and non-pulling work do not affect either streak', () => {
  const empty = workout(3 * day, 'normal')
  empty.sets = []
  const other = workout(4 * day, 'normal', regular, true)
  other.sets = other.sets.map(set => set.exerciseId === pullUpId
    ? { ...set, status: 'skipped', attempted: false, performedAt: null, actualReps: null } : set)
  for (const effort of ['hard', 'easy'] as const) {
    const pair = [workout(day, effort), workout(5 * day, effort)]
    expect(recommendNextPlan(input([...pair, empty, other]), 7 * day)).toEqual(recommendNextPlan(input(pair), 7 * day))
    expect(recommendNextPlan({ ...input(pair), resetAt: day }, 7 * day).action).toBe('keep')
  }
})

test('pain precedes recovery, including for a zero-rep manual attempt after a reset', () => {
  const block = workout(day, 'failure')
  block.session.mode = 'manual'
  const value = { ...input([block]), resetAt: day }
  expect(recommendNextPlan(value, 3 * day - 1).action).toBe('rest')
  for (const painExerciseIds of [[], [pullUpId], ['pullup_strict_pronated']]) {
    const readiness = summarizeReadiness([{ id: 'pain', readiness: 'pain', painExerciseIds, checkedAt: day, resolvedPainEventIds: [] }])
    expect(recommendNextPlan({ ...value, readiness }, 2 * day)).toMatchObject({ action: 'pause', reasonCode: 'pain', nextSets: null })
  }
})

test('a break takes priority over two hard sessions and distributes the floored total', () => {
  const sets = [4, 4, 4, 3, 3]
  const baseline = { ...calibration, maxReps: 6 }
  const value = input([workout(day, 'hard', sets, false, baseline), workout(3 * day, 'hard', sets, false, baseline)], sets, baseline)
  expect(recommendNextPlan(value, 17 * day - 1)).toMatchObject({ reasonCode: 'two_hard', nextSets: [3, 3, 3, 3, 2] })
  for (const now of [17 * day, 18 * day]) {
    expect(recommendNextPlan(value, now)).toMatchObject({
      action: 'decrease', reasonCode: 'break', reason: expect.stringContaining('перерыва'), nextSets: [3, 3, 3, 3, 2],
    })
    const small = input([workout(day, 'hard', minimum), workout(3 * day, 'hard', minimum)], minimum)
    expect(recommendNextPlan(small, now)).toMatchObject({ action: 'keep', reasonCode: 'break_minimum', nextSets: minimum })
  }
})

test.each(['accepted', 'dismissed'])('a %s return plan is not offered again for the same break', choice => {
  const sets = [3, 3, 3, 3, 3]
  const baseline = { ...calibration, maxReps: 6 }
  const history = [workout(day, 'normal', sets, false, baseline)]
  const resetAt = 15 * day
  const offer = recommendNextPlan({ ...input(history, sets, baseline), resetAt: resetAt - 1 }, resetAt)
  expect(offer).toMatchObject({ reasonCode: 'break', nextSets: [3, 3, 2, 2, 2] })
  const current = choice === 'accepted' ? offer.nextSets! : sets
  const value = { ...input(history, current, baseline), resetAt }
  for (const now of [resetAt + 1, resetAt + 14 * day]) {
    expect(recommendNextPlan(value, now)).toMatchObject({ action: 'keep', nextSets: current })
  }
})

test('a fresh attempt starts recovery and can lead to another break', () => {
  const value = { ...input([workout(day, 'normal'), workout(16 * day, 'normal')]), resetAt: 15 * day }
  expect(recommendNextPlan(value, 18 * day - 1).action).toBe('rest')
  expect(recommendNextPlan(value, 30 * day - 1).action).toBe('keep')
  expect(recommendNextPlan(value, 30 * day).reasonCode).toBe('break')
})

test('goal and manual modes never issue working sets', () => {
  for (const maxReps of [0, 1, 10, 11]) {
    const value = { ...input([]), plan: null, calibration: { ...calibration, maxReps }, goalReps: 11 }
    expect(recommendNextPlan(value, day)).toMatchObject({ action: maxReps === 11 ? 'goal_complete' : 'manual', nextSets: null })
  }
})
