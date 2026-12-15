import type { Calibration, PlanSnapshot, Profile, SetLog } from '../storage/workoutRepository'
import { pilotCatalogVersion } from '../catalog'
import { algorithmVersion, getInitialPlan, movementStandardId, pullUpId, supportsPullUps } from './stageA'
import { readinessExerciseId, type ReadinessState } from './readiness'
import { recoveryDeadline, type ProgressionInput } from './progression'

type History = ProgressionInput['history']

export function canTest(profile: Profile, calibration: Calibration, state: ReadinessState, history: History, now: number) {
  // The initial calibration marks campaign creation. A test is dated at the attempt, not the later save.
  return supportsPullUps(profile) && calibration.movementStandardId === movementStandardId &&
    !state.draft && !state.restrictions.length &&
    now >= calibration.recordedAt + 14 * 86_400_000 && now >= (recoveryDeadline(history) ?? -Infinity)
}

export function testSnapshot(calibration: Calibration, sessionId: string): PlanSnapshot {
  return {
    catalogVersion: pilotCatalogVersion, algorithmVersion, prescriptionKey: null, calibration: { ...calibration },
    mainSets: [], restSeconds: 0,
    sets: [{
      id: sessionId + ':1', exerciseId: pullUpId, movementStandardId, ordinal: 1, trackingUnit: 'reps',
      targetReps: null, targetSeconds: null, restAfter: false,
    }],
  }
}

export function isControlResult(set: SetLog): set is SetLog & { actualReps: number; performedAt: number } {
  return readinessExerciseId(set.exerciseId) === pullUpId && set.movementStandardId === movementStandardId &&
    set.status === 'done' && set.attempted && set.performedAt !== null && set.trackingUnit === 'reps' &&
    set.actualReps !== null && (set.formConfirmed || set.actualReps === 0)
}

export function bestObservedSet(history: History) {
  let best: number | undefined
  for (const { sets } of history) {
    for (const set of sets) {
      if (isControlResult(set) && set.actualReps > (best ?? 0)) best = set.actualReps
    }
  }
  return best
}

export function testCalibration(log: SetLog, goal: number, previous?: number[]): Calibration {
  if (!isControlResult(log)) throw new RangeError('Проверьте контрольный результат')
  const maxReps = log.actualReps
  const next: Calibration = {
    id: crypto.randomUUID(), source: 'test', maxReps, movementStandardId,
    recordedAt: log.performedAt, sourceSessionId: log.sessionId,
  }
  if (previous && getInitialPlan(maxReps, goal).kind === 'plan') {
    const total = Math.min(previous.reduce((sum, reps) => sum + reps, 0), 5 * (maxReps - 1))
    next.startingSets = Array.from({ length: 5 }, (_, i) => Math.floor(total / 5) + Number(i < total % 5))
  }
  return next
}
