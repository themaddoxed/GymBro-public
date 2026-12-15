import {
  controlTestRestrictionMessage, isRestrictedExercise, readinessExerciseId, type ReadinessState,
} from '../workout/readiness'
import type { Feedback, PlannedSet, ReadinessCheck, Session, StoredSession } from './workoutDatabase'

export class WorkoutConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkoutConflictError'
  }
}

export class WorkoutOwnershipError extends WorkoutConflictError {
  constructor(message = 'Право записи изменилось. Проверьте текущее состояние тренировки') {
    super(message)
    this.name = 'WorkoutOwnershipError'
  }
}

export function requireCurrentAnswer(state: ReadinessState, expectedCount?: number) {
  if (expectedCount !== undefined && state.checkCount !== expectedCount) {
    throw new WorkoutConflictError('Самочувствие изменилось. Проверьте его заново')
  }
}

export function requireAvailableLoad(state: ReadinessState, mode: Session['mode'], sets: readonly PlannedSet[]) {
  if (state.draft) throw new WorkoutConflictError('Сначала подтвердите затронутые упражнения')
  const controlTestRestriction = controlTestRestrictionMessage(mode, state)
  if (controlTestRestriction) throw new WorkoutConflictError(controlTestRestriction)
  if (sets.some(({ exerciseId }) => isRestrictedExercise(exerciseId, state.blockedExerciseIds))) {
    throw new WorkoutConflictError('План содержит упражнения с активным ограничением из-за боли')
  }
}

export function requirePainDraft(state: ReadinessState, draftId: string): ReadinessCheck {
  const { draft } = state
  if (!draft || draft.id !== draftId) {
    throw new WorkoutConflictError('Выбор затронутых упражнений уже изменился')
  }
  return draft
}

export function requireUniquePlannedSets(sets: PlannedSet[]) {
  const ids = new Set<string>()
  const ordinalsByExercise = new Map<string, Set<number>>()
  for (const { id, exerciseId, ordinal } of sets) {
    const ordinals = ordinalsByExercise.get(exerciseId) ?? new Set<number>()
    if (ids.has(id) || ordinals.has(ordinal)) {
      throw new WorkoutConflictError('План содержит повторяющиеся подходы')
    }
    ids.add(id)
    ordinals.add(ordinal)
    ordinalsByExercise.set(exerciseId, ordinals)
  }
}

export function requireSession(session: StoredSession | undefined): StoredSession {
  if (!session) throw new WorkoutConflictError('Тренировка не найдена')
  return session
}

export function requireRevision(session: Session, expectedRevision: number) {
  if (session.revision !== expectedRevision) {
    throw new WorkoutConflictError('Проверьте текущее состояние тренировки')
  }
}

export function toSession({ openProfileId: _openProfileId, ...session }: StoredSession): Session {
  return session
}

export function changePause(session: StoredSession, paused: boolean, now: number): StoredSession {
  const pauseIntervals = [...session.pauseIntervals]
  if (paused) pauseIntervals.push({ startedAt: now, endedAt: null })
  else {
    const index = pauseIntervals.length - 1
    const interval = pauseIntervals[index]
    if (interval?.endedAt === null) pauseIntervals[index] = { ...interval, endedAt: now }
  }
  return { ...session, status: paused ? 'paused' : 'active', revision: session.revision + 1, pauseIntervals }
}

export function withPain(sessionId: string, previous: Feedback | undefined, exerciseIds: string[], stoppedWork = false): Feedback {
  return {
    sessionId,
    mainBlockEffort: previous?.mainBlockEffort ?? 'unknown',
    userNote: previous?.userNote ?? '',
    pain: true,
    painExerciseIds: [...new Set([...(previous?.painExerciseIds ?? []), ...exerciseIds].map(readinessExerciseId))],
    earlyFinishReason: previous?.earlyFinishReason ?? (stoppedWork ? 'pain' : null),
  }
}
