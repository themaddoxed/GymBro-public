import { exercises } from '../catalog'
import type { ReadinessCheck, Session } from '../storage/workoutRepository'
import { exerciseName, pullUpId } from './stageA'

export function readinessExerciseId(id: string) {
  return id === 'pullup_strict_pronated' ? pullUpId : id
}

export const painExerciseOptions = exercises.map(({ id }) => {
  const exerciseId = readinessExerciseId(id)
  return { id: exerciseId, name: exerciseName(exerciseId) }
})

export function isRestrictedExercise(id: string, blockedExerciseIds: readonly string[]) {
  return blockedExerciseIds.includes(readinessExerciseId(id))
}

export function summarizeReadiness(checks: ReadinessCheck[]) {
  const resolvedIds = new Set(checks.filter(({ readiness }) => readiness === 'ready')
    .flatMap(({ resolvedPainEventIds }) => resolvedPainEventIds))
  const orderedEvents = checks.filter(({ readiness }) => readiness === 'pain')
    .sort((a, b) => a.checkedAt - b.checkedAt || a.id.localeCompare(b.id))
  const draft = orderedEvents.find(({ painExerciseIds }) => painExerciseIds.length === 0)
  const restrictions = orderedEvents.filter(({ id, painExerciseIds }) =>
    painExerciseIds.length > 0 && !resolvedIds.has(id))
  return {
    // Checks are appended, even when two answers share the same timestamp.
    checkCount: checks.length,
    draft,
    restrictions,
    blockedExerciseIds: [...new Set(restrictions.flatMap(({ painExerciseIds }) =>
      painExerciseIds.map(readinessExerciseId)))],
  }
}

export type ReadinessState = ReturnType<typeof summarizeReadiness>

export function controlTestRestrictionMessage(mode: Session['mode'], state: ReadinessState) {
  if (mode === 'test' && state.restrictions.length > 0) {
    return 'Контрольный тест недоступен при активной отметке боли'
  }
}
