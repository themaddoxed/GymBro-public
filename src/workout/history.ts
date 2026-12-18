import { exercises, pilotCatalogVersion } from '../catalog'
import type { Calibration, PlannedSet, Profile, Session, SetLog } from '../storage/workoutRepository'
import { isControlResult, testCalibration } from './controlTest'
import { readinessExerciseId } from './readiness'
import { algorithmVersion, movementStandardId, pullUpId, workoutLocalDate } from './stageA'
import type { Program } from './recommendation'

export type Entry = { exerciseId: string; performedAt: number; values: number[]; formConfirmed: boolean }
export type Correction = { id: string; actual: number; formConfirmed: boolean }

export function requireActual(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Введите целое число от нуля')
}

export function manualWorkout(profile: Profile, calibration: Calibration, entry: Entry, now: number, previous?: Session) {
  const { exerciseId, performedAt, values, formConfirmed } = entry
  const exercise = exercises.find(item => readinessExerciseId(item.id) === exerciseId)
  if (!exercise || !values.length) throw new RangeError('Выберите упражнение и заполните подходы')
  if (!Number.isFinite(new Date(performedAt).getTime()) || performedAt > now) {
    throw new RangeError('Укажите фактическое время не позднее текущего')
  }
  const id = previous?.id ?? crypto.randomUUID()
  const timezoneAtStart = previous?.timezoneAtStart ?? profile.timezone
  const planned = values.map((value, i): PlannedSet => {
    requireActual(value)
    return {
      id: id + ':' + (i + 1), exerciseId, ordinal: i + 1, restAfter: false,
      movementStandardId: exerciseId === pullUpId ? movementStandardId : exercise.movementStandardId,
      trackingUnit: exercise.trackingUnit, targetReps: null, targetSeconds: null,
    }
  })
  const session: Session = {
    id, profileId: profile.id, mode: 'manual', status: 'completed', phase: 'summary',
    currentSetId: null, slotId: null, readinessCheckId: null, pauseIntervals: [],
    startedAt: performedAt, endedAt: performedAt, timezoneAtStart,
    localDate: workoutLocalDate(performedAt, timezoneAtStart), revision: (previous?.revision ?? -1) + 1,
    mainPlanOverridden: false, mainRestOverridden: false, extraMainWork: false,
    planSnapshot: previous?.planSnapshot ?? {
      catalogVersion: pilotCatalogVersion, algorithmVersion, calibration, prescriptionKey: null,
      mainSets: [], restSeconds: 0, sets: planned,
    },
  }
  const sets = planned.map(({ restAfter, ...set }, i): SetLog => ({
    ...set, sessionId: id, attempted: true, status: 'done', performedAt, savedAt: now,
    formConfirmed: exerciseId === pullUpId && formConfirmed,
    actualReps: set.trackingUnit === 'reps' ? values[i] : null,
    actualSeconds: set.trackingUnit === 'seconds' ? values[i] : null,
  }))
  return { session, sets }
}

export function correctedSets(session: Session, sets: SetLog[], changes: Correction[], now: number) {
  const edits = new Map(changes.map(item => [item.id, item]))
  if (!edits.size || edits.size !== changes.length) throw new RangeError('Проверьте исправленные подходы')
  const result = sets.map(set => {
    const edit = edits.get(set.id)
    if (!edit || !set.attempted || set.status !== 'done') return set
    edits.delete(set.id)
    requireActual(edit.actual)
    if (session.mode === 'test' && edit.actual > 0 && !edit.formConfirmed) {
      throw new RangeError('Подтвердите технику подтягиваний')
    }
    return {
      ...set, savedAt: now, formConfirmed: edit.formConfirmed,
      actualReps: set.trackingUnit === 'reps' ? edit.actual : null,
      actualSeconds: set.trackingUnit === 'seconds' ? edit.actual : null,
    }
  })
  if (edits.size) throw new RangeError('Подход не найден')
  return result
}

export function controlResults(history: Program['history']) {
  return history
    .filter(({ session }) => session.mode === 'test' && session.status === 'completed')
    .flatMap(({ session, sets }) => sets.filter(set => set.sessionId === session.id).filter(isControlResult))
    .sort((a, b) => b.performedAt - a.performedAt || (a.sessionId > b.sessionId ? -1 : a.sessionId < b.sessionId ? 1 : 0))
}

export function recalibrate(profile: Profile, history: Program['history'], calibrations: Calibration[]): Calibration {
  const [last] = controlResults(history)
  if (last) return testCalibration(last, profile.goalReps)
  const [initial] = calibrations.filter(item => item.source === 'initial').sort((a, b) => a.recordedAt - b.recordedAt)
  if (!initial) throw new RangeError('Не найдена исходная оценка')
  return {
    id: crypto.randomUUID(), recordedAt: initial.recordedAt, source: 'initial',
    maxReps: profile.initialBaseline, movementStandardId, sourceSessionId: null,
  }
}
