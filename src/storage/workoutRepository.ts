import Dexie, { liveQuery, type EntityTable } from 'dexie'
import {
  controlTestRestrictionMessage, isRestrictedExercise, painExerciseOptions,
  readinessExerciseId, summarizeReadiness, type ReadinessState,
} from '../workout/readiness'

export const workoutDatabaseVersion = 2

export type Profile = {
  id: string
  name: string
  timezone: string
  equipment: string[]
  capabilities: string[]
  goalReps: number
  initialBaseline: number
  currentCalibrationId: string
  preferences: Record<string, string | number | boolean>
}

export type Calibration = {
  id: string
  source: 'initial' | 'test'
  maxReps: number
  movementStandardId: string
  recordedAt: number
  sourceSessionId: string | null
}

export type ReadinessCheck = {
  id: string
  checkedAt: number
  readiness: 'ready' | 'tired' | 'pain'
  painExerciseIds: string[]
  resolvedPainEventIds: string[]
  draftPainExerciseIds?: string[]
  sessionId?: string
}

export type PlannedSet = {
  id: string
  exerciseId: string
  movementStandardId: string
  ordinal: number
  restAfter: boolean
} & (
  | { trackingUnit: 'reps'; targetReps: number | null; targetSeconds: null }
  | { trackingUnit: 'seconds'; targetReps: null; targetSeconds: number | null }
)

export type PlanSnapshot = {
  catalogVersion: string
  algorithmVersion: string
  prescriptionKey: string | null
  calibration: Calibration
  mainSets: number[]
  restSeconds: number
  sets: PlannedSet[]
}

type TerminalStatus = 'completed' | 'partial' | 'abandoned'

export type SessionStart = {
  id: string
  profileId: string
  planSnapshot: PlanSnapshot
  mode: 'standard' | 'quick' | 'test' | 'manual'
  slotId: string | null
  readinessCheckId: string | null
  startedAt: number
  localDate: string
  timezoneAtStart: string
}

export type Session = SessionStart & {
  status: 'active' | 'paused' | TerminalStatus
  phase: 'warmup' | 'set' | 'rest' | 'feedback' | 'summary'
  currentSetId: string | null
  revision: number
  endedAt: number | null
  pauseIntervals: { startedAt: number; endedAt: number | null }[]
  mainPlanOverridden: boolean
  mainRestOverridden: boolean
  extraMainWork: boolean
}

export type SetLog = Omit<PlannedSet, 'restAfter'> & {
  sessionId: string
  actualReps: number | null
  actualSeconds: number | null
  status: 'pending' | 'done' | 'skipped'
  attempted: boolean
  performedAt: number | null
  savedAt: number
  formConfirmed: boolean
}

export type TimerState = {
  sessionId: string
  restStartedAt: number
  restEndsAt: number
  extensionSeconds: number
}

export type Feedback = {
  sessionId: string
  mainBlockEffort: 'easy' | 'normal' | 'hard' | 'unknown'
  pain: boolean
  painExerciseIds: string[]
  earlyFinishReason: string | null
  userNote: string
}

export type SetConfirmation = {
  sessionId: string
  setId: string
  expectedRevision: number
  actual: number | null
  formConfirmed: boolean
  performedAt?: number
}

// Missing secondary keys are omitted from IndexedDB indexes.
type StoredSession = Session & { openProfileId?: string }

type ReadinessTable = EntityTable<ReadinessCheck, 'id'>

class WorkoutDatabase extends Dexie {
  profiles!: EntityTable<Profile, 'id'>
  calibrations!: EntityTable<Calibration, 'id'>
  readinessChecks!: ReadinessTable
  sessions!: EntityTable<StoredSession, 'id'>
  setLogs!: EntityTable<SetLog, 'id'>
  timers!: EntityTable<TimerState, 'sessionId'>
  feedback!: EntityTable<Feedback, 'sessionId'>

  constructor(name: string) {
    super(name)
    this.version(1).stores({
      profiles: 'id',
      calibrations: 'id',
      readinessChecks: 'id',
      sessions: 'id, profileId, &openProfileId, &slotId',
      setLogs: 'id, sessionId, &[sessionId+exerciseId+ordinal]',
      timers: 'sessionId',
      feedback: 'sessionId',
    })
    this.version(workoutDatabaseVersion).stores({
      readinessChecks: 'id, readiness, *resolvedPainEventIds',
    })
  }
}

export class WorkoutConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkoutConflictError'
  }
}

async function readReadinessState(table: ReadinessTable): Promise<ReadinessState> {
  const painEvents = await table.where('readiness').equals('pain').toArray()
  const confirmedIds = painEvents.filter(({ painExerciseIds }) => painExerciseIds.length > 0).map(({ id }) => id)
  const resolutions = confirmedIds.length > 0
    ? await table.where('resolvedPainEventIds').anyOf(confirmedIds).distinct().toArray()
    : []
  return summarizeReadiness(painEvents, resolutions)
}

function requireAvailableLoad(state: ReadinessState, mode: Session['mode'], sets: readonly PlannedSet[]) {
  if (state.draft) throw new WorkoutConflictError('Сначала подтвердите затронутые упражнения')
  const controlTestRestriction = controlTestRestrictionMessage(mode, state)
  if (controlTestRestriction) throw new WorkoutConflictError(controlTestRestriction)
  if (sets.some(({ exerciseId }) => isRestrictedExercise(exerciseId, state.blockedExerciseIds))) {
    throw new WorkoutConflictError('План содержит упражнения с активным ограничением из-за боли')
  }
}

function requirePainDraft(check: ReadinessCheck | undefined): ReadinessCheck {
  if (check?.readiness !== 'pain' || check.painExerciseIds.length > 0) {
    throw new WorkoutConflictError('Выбор затронутых упражнений уже изменился')
  }
  return check
}

function requireUniquePlannedSets(sets: PlannedSet[]) {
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

function requireSession(session: StoredSession | undefined): StoredSession {
  if (!session) throw new WorkoutConflictError('Тренировка не найдена')
  return session
}

function requireRevision(session: Session, expectedRevision: number) {
  if (session.revision !== expectedRevision) {
    throw new WorkoutConflictError('Проверьте текущее состояние тренировки')
  }
}

function toSession({ openProfileId: _openProfileId, ...session }: StoredSession): Session {
  return session
}

function changePause(session: StoredSession, paused: boolean, now: number): StoredSession {
  const pauseIntervals = [...session.pauseIntervals]
  if (paused) pauseIntervals.push({ startedAt: now, endedAt: null })
  else {
    const index = pauseIntervals.length - 1
    const interval = pauseIntervals[index]
    if (interval?.endedAt === null) pauseIntervals[index] = { ...interval, endedAt: now }
  }
  return { ...session, status: paused ? 'paused' : 'active', revision: session.revision + 1, pauseIntervals }
}

function withPain(sessionId: string, previous: Feedback | undefined, exerciseIds: string[], stoppedWork = false): Feedback {
  return {
    sessionId,
    mainBlockEffort: previous?.mainBlockEffort ?? 'unknown',
    userNote: previous?.userNote ?? '',
    pain: true,
    painExerciseIds: [...new Set([...(previous?.painExerciseIds ?? []), ...exerciseIds].map(readinessExerciseId))],
    earlyFinishReason: previous?.earlyFinishReason ?? (stoppedWork ? 'pain' : null),
  }
}

export class WorkoutRepository {
  private readonly db: WorkoutDatabase

  constructor(databaseName = 'gymbro') {
    this.db = new WorkoutDatabase(databaseName)
  }

  async open(): Promise<void> {
    await this.db.open()
  }

  close(): void {
    this.db.close()
  }

  async getProfile(): Promise<Profile | undefined> {
    return this.db.profiles.toCollection().first()
  }

  async getCalibration(id: string): Promise<Calibration | undefined> {
    return this.db.calibrations.get(id)
  }

  async saveProfile(profile: Profile, initialCalibration?: Calibration): Promise<void> {
    const { profiles, calibrations } = this.db
    await this.db.transaction('rw', profiles, calibrations, async () => {
      const current = await profiles.toCollection().first()
      if (current && current.id !== profile.id) {
        throw new WorkoutConflictError('Локальный профиль уже существует')
      }
      if (initialCalibration) {
        if (current || initialCalibration.id !== profile.currentCalibrationId ||
            initialCalibration.source !== 'initial' || initialCalibration.sourceSessionId !== null ||
            initialCalibration.maxReps !== profile.initialBaseline) {
          throw new WorkoutConflictError('Исходная калибровка не соответствует профилю')
        }
        await calibrations.add(initialCalibration)
      }
      if (!await calibrations.get(profile.currentCalibrationId)) {
        throw new WorkoutConflictError('Калибровка профиля не найдена')
      }
      await profiles.put(profile)
    })
  }

  readReadiness(): Promise<ReadinessState> {
    const { readinessChecks } = this.db
    return this.db.transaction('r', readinessChecks, () => readReadinessState(readinessChecks))
  }

  observeReadiness() {
    return liveQuery(() => this.readReadiness())
  }

  async beginPainDraft(profileId: string, now: number, sourceSessionId?: string): Promise<void> {
    const { profiles, readinessChecks, sessions, feedback } = this.db
    await this.db.transaction('rw', profiles, readinessChecks, sessions, feedback, async () => {
      if (!await profiles.get(profileId)) throw new WorkoutConflictError('Локальный профиль не найден')
      // A pre-start report also applies if another tab opened a workout for this profile.
      const open = await this.findOpenSession(profileId)
      if (sourceSessionId !== undefined && open?.id !== sourceSessionId) {
        throw new WorkoutConflictError('Проверьте текущее состояние тренировки')
      }
      if ((await readReadinessState(readinessChecks)).draft) return
      await readinessChecks.add({
        id: crypto.randomUUID(), checkedAt: now, readiness: 'pain', painExerciseIds: [], resolvedPainEventIds: [],
        ...(open && { sessionId: open.id }),
      })
      if (open) {
        const paused = open.status === 'active' ? changePause(open, true, now) : { ...open, revision: open.revision + 1 }
        await sessions.put(paused)
        await feedback.put(withPain(open.id, await feedback.get(open.id), []))
      }
    })
  }

  async selectPainExercise(draftId: string, exerciseId: string, selected: boolean): Promise<void> {
    const id = readinessExerciseId(exerciseId)
    if (!painExerciseOptions.some((option) => option.id === id)) {
      throw new WorkoutConflictError('Упражнение не найдено в каталоге')
    }
    const { readinessChecks } = this.db
    await this.db.transaction('rw', readinessChecks, async () => {
      const draft = requirePainDraft(await readinessChecks.get(draftId))
      const choices = new Set(draft.draftPainExerciseIds ?? [])
      if (selected) choices.add(id)
      else choices.delete(id)
      await readinessChecks.put({ ...draft, draftPainExerciseIds: [...choices] })
    })
  }

  async confirmPainDraft(profileId: string, draftId: string, expectedExerciseIds: readonly string[], now: number): Promise<void> {
    const { profiles, readinessChecks, sessions, feedback, timers } = this.db
    await this.db.transaction('rw', profiles, readinessChecks, sessions, feedback, timers, async () => {
      if (!await profiles.get(profileId)) throw new WorkoutConflictError('Локальный профиль не найден')
      const draft = requirePainDraft(await readinessChecks.get(draftId))
      const { draftPainExerciseIds = [], ...event } = draft
      const exerciseIds = [...new Set(draftPainExerciseIds.map(readinessExerciseId))]
      const expected = new Set(expectedExerciseIds.map(readinessExerciseId))
      if (exerciseIds.length === 0 || exerciseIds.some((id) => !painExerciseOptions.some((option) => option.id === id))) {
        throw new WorkoutConflictError('Выберите затронутые упражнения из каталога')
      }
      if (expected.size !== exerciseIds.length || exerciseIds.some((id) => !expected.has(id))) {
        throw new WorkoutConflictError('Сверьте текущий список затронутых упражнений')
      }
      await readinessChecks.put({ ...event, painExerciseIds: exerciseIds })

      const open = await this.findOpenSession(profileId)
      if (!open || open.id !== draft.sessionId) {
        const source = draft.sessionId ? await sessions.get(draft.sessionId) : undefined
        if (source?.profileId === profileId) {
          await feedback.put(withPain(source.id, await feedback.get(source.id), exerciseIds))
        }
        return
      }

      const index = open.planSnapshot.sets.findIndex(({ id }) => id === open.currentSetId)
      const remaining = index < 0 ? [] : open.planSnapshot.sets.slice(index)
      const stopsWork = remaining.some(({ exerciseId }) => isRestrictedExercise(exerciseId, exerciseIds))
      const marked = withPain(open.id, await feedback.get(open.id), exerciseIds, stopsWork)
      const { blockedExerciseIds } = await readReadinessState(readinessChecks)
      const blocked = [...blockedExerciseIds, ...marked.painExerciseIds]
      const next = remaining.find(({ exerciseId }) => !isRestrictedExercise(exerciseId, blocked))
      const finishedWork = !next && index >= 0
      const paused = open.status === 'active' ? changePause(open, true, now) : open
      await feedback.put(marked)
      await sessions.put({
        ...paused, revision: open.revision + 1,
        currentSetId: next?.id ?? null,
        phase: finishedWork ? 'feedback' : open.phase,
      })
      if (finishedWork) await timers.delete(open.id)
    })
  }

  async resolvePainEvent(eventId: string, now: number): Promise<void> {
    const { readinessChecks } = this.db
    await this.db.transaction('rw', readinessChecks, async () => {
      const event = await readinessChecks.get(eventId)
      if (event?.readiness !== 'pain' || event.painExerciseIds.length === 0) {
        throw new WorkoutConflictError('Подтверждённая отметка боли не найдена')
      }
      const { restrictions } = await readReadinessState(readinessChecks)
      if (!restrictions.some(({ id }) => id === eventId)) return
      await readinessChecks.add({
        id: crypto.randomUUID(), checkedAt: now, readiness: 'ready', painExerciseIds: [], resolvedPainEventIds: [eventId],
      })
    })
  }

  async startSession(input: SessionStart, readiness?: ReadinessCheck): Promise<Session> {
    const { profiles, calibrations, sessions, readinessChecks, setLogs } = this.db
    return this.db.transaction('rw', profiles, calibrations, sessions, readinessChecks, setLogs, async () => {
      const profile = await profiles.get(input.profileId)
      const { calibration: snapshot, sets } = input.planSnapshot
      if (!profile || profile.currentCalibrationId !== snapshot.id) {
        throw new WorkoutConflictError('Проверьте профиль и текущий план')
      }
      const calibration = await calibrations.get(profile.currentCalibrationId)
      if (!calibration || calibration.source !== snapshot.source || calibration.maxReps !== snapshot.maxReps ||
          calibration.movementStandardId !== snapshot.movementStandardId ||
          calibration.recordedAt !== snapshot.recordedAt || calibration.sourceSessionId !== snapshot.sourceSessionId) {
        throw new WorkoutConflictError('Калибровка плана не соответствует профилю')
      }
      const firstSet = sets[0]
      if (!firstSet) {
        throw new WorkoutConflictError('План тренировки не содержит подходов')
      }
      requireUniquePlannedSets(sets)
      const existingLogs = await setLogs.bulkGet(sets.map(({ id }) => id))
      if (existingLogs.some((log) => log !== undefined)) {
        throw new WorkoutConflictError('План содержит подход, уже сохранённый в другой тренировке')
      }
      requireAvailableLoad(await readReadinessState(readinessChecks), input.mode, sets)
      if (readiness) {
        if (readiness.id !== input.readinessCheckId || readiness.readiness === 'pain' ||
            readiness.painExerciseIds.length > 0 || readiness.resolvedPainEventIds.length > 0 ||
            readiness.draftPainExerciseIds?.length) {
          throw new WorkoutConflictError('Проверьте отметку самочувствия')
        }
        await readinessChecks.add(readiness)
      }
      if (input.readinessCheckId !== null && !await readinessChecks.get(input.readinessCheckId)) {
        throw new WorkoutConflictError('Отметка самочувствия не найдена')
      }
      const session: StoredSession = {
        ...input,
        openProfileId: input.profileId,
        status: 'active',
        phase: input.mode === 'manual' ? 'set' : 'warmup',
        currentSetId: firstSet.id,
        revision: 0,
        endedAt: null,
        pauseIntervals: [],
        mainPlanOverridden: false,
        mainRestOverridden: false,
        extraMainWork: false,
      }
      await sessions.add(session)
      return toSession(session)
    })
  }

  async getOpenSession(profileId: string): Promise<Session | undefined> {
    const session = await this.findOpenSession(profileId)
    return session && toSession(session)
  }

  readSession(sessionId: string) {
    return this.readSessionSnapshot(() => this.db.sessions.get(sessionId))
  }

  readOpenSession(profileId: string) {
    return this.readSessionSnapshot(() => this.findOpenSession(profileId))
  }

  private findOpenSession(profileId: string) {
    return this.db.sessions.where('openProfileId').equals(profileId).first()
  }

  private readSessionSnapshot(findSession: () => Promise<StoredSession | undefined>) {
    const { sessions, setLogs, timers, feedback } = this.db
    return this.db.transaction('r', sessions, setLogs, timers, feedback, async () => {
      const session = await findSession()
      if (!session) return undefined
      const sessionId = session.id
      return {
        session: toSession(session),
        sets: await setLogs.where('sessionId').equals(sessionId).toArray(),
        timer: await timers.get(sessionId),
        feedback: await feedback.get(sessionId),
      }
    })
  }

  async enterSet(sessionId: string, expectedRevision: number, now: number): Promise<Session> {
    const { sessions, timers, readinessChecks } = this.db
    return this.db.transaction('rw', sessions, timers, readinessChecks, async () => {
      const session = requireSession(await sessions.get(sessionId))
      requireRevision(session, expectedRevision)
      const set = session.planSnapshot.sets.find(({ id }) => id === session.currentSetId)
      if (session.status !== 'active' || !set || (session.phase !== 'warmup' && session.phase !== 'rest')) {
        throw new WorkoutConflictError('Переход к подходу недоступен')
      }
      requireAvailableLoad(await readReadinessState(readinessChecks), session.mode, [set])
      if (session.phase === 'rest') {
        const timer = await timers.get(sessionId)
        if (!timer || now < timer.restEndsAt) {
          throw new WorkoutConflictError('Отдых ещё продолжается')
        }
        await timers.delete(sessionId)
      }
      const updated: StoredSession = { ...session, phase: 'set', revision: session.revision + 1 }
      await sessions.put(updated)
      return toSession(updated)
    })
  }

  async recordSet(command: SetConfirmation, savedAt: number): Promise<SetLog> {
    const { sessions, setLogs, timers, readinessChecks, feedback } = this.db
    return this.db.transaction('rw', sessions, setLogs, timers, readinessChecks, feedback, async () => {
      const previous = await setLogs.get(command.setId)
      if (previous && previous.status !== 'pending') {
        const previousActual = previous.actualReps ?? previous.actualSeconds
        if (previous.sessionId === command.sessionId && previousActual === command.actual &&
            previous.formConfirmed === command.formConfirmed &&
            (command.performedAt === undefined || previous.performedAt === command.performedAt)) {
          return previous
        }
        throw new WorkoutConflictError('Подход уже сохранён с другими данными')
      }
      const session = requireSession(await sessions.get(command.sessionId))
      requireRevision(session, command.expectedRevision)
      const plannedSets = session.planSnapshot.sets
      const index = plannedSets.findIndex(({ id }) => id === command.setId)
      if (index < 0 || session.status !== 'active' || session.phase !== 'set' ||
          session.currentSetId !== command.setId || (previous && previous.sessionId !== session.id)) {
        throw new WorkoutConflictError('Тренировка ожидает другой подход')
      }
      const readiness = await readReadinessState(readinessChecks)
      requireAvailableLoad(readiness, session.mode, [plannedSets[index]])
      const { actual, formConfirmed } = command
      if (actual !== null && (!Number.isSafeInteger(actual) || actual < 0)) {
        throw new RangeError('Введите целое неотрицательное значение')
      }
      if (actual === null && (formConfirmed || command.performedAt !== undefined)) {
        throw new WorkoutConflictError('Пропущенный подход не содержит результата')
      }
      const { restAfter, ...planned } = plannedSets[index]
      const stopped = (await feedback.get(session.id))?.painExerciseIds ?? []
      const blocked = [...readiness.blockedExerciseIds, ...stopped]
      const next = plannedSets.slice(index + 1).find(({ exerciseId }) => !isRestrictedExercise(exerciseId, blocked))
      const resting = restAfter && actual !== null && next !== undefined
      const log: SetLog = {
        ...planned,
        sessionId: session.id,
        actualReps: planned.trackingUnit === 'reps' ? actual : null,
        actualSeconds: planned.trackingUnit === 'seconds' ? actual : null,
        status: actual === null ? 'skipped' : 'done',
        attempted: actual !== null,
        performedAt: actual === null ? null : (command.performedAt ?? savedAt),
        savedAt,
        formConfirmed,
      }
      if (previous) await setLogs.put(log)
      else await setLogs.add(log)
      await sessions.put({
        ...session,
        currentSetId: next?.id ?? null,
        phase: resting ? 'rest' : next ? 'set' : 'feedback',
        revision: session.revision + 1,
      })
      if (resting) {
        await timers.put({
          sessionId: session.id,
          restStartedAt: savedAt,
          restEndsAt: savedAt + session.planSnapshot.restSeconds * 1000,
          extensionSeconds: 0,
        })
      }
      return log
    })
  }

  async setPaused(sessionId: string, expectedRevision: number, paused: boolean, now: number): Promise<Session> {
    const { sessions, readinessChecks } = this.db
    return this.db.transaction('rw', sessions, readinessChecks, async () => {
      const session = requireSession(await sessions.get(sessionId))
      requireRevision(session, expectedRevision)
      if (session.status !== (paused ? 'active' : 'paused')) {
        throw new WorkoutConflictError('Проверьте текущее состояние тренировки')
      }
      if (!paused) {
        const set = session.planSnapshot.sets.find(({ id }) => id === session.currentSetId)
        requireAvailableLoad(await readReadinessState(readinessChecks), session.mode, set ? [set] : [])
      }
      const updated = changePause(session, paused, now)
      await sessions.put(updated)
      return toSession(updated)
    })
  }

  // The application calculates the outcome from readSession; the revision ties it to that snapshot.
  async finalizeSession(input: {
    sessionId: string
    expectedRevision: number
    status: TerminalStatus
    endedAt: number
    feedback?: Omit<Feedback, 'sessionId'>
  }): Promise<Session> {
    const { sessions, timers, feedback } = this.db
    return this.db.transaction('rw', sessions, timers, feedback, async () => {
      const session = requireSession(await sessions.get(input.sessionId))
      if (session.status !== 'active' && session.status !== 'paused') return toSession(session)
      requireRevision(session, input.expectedRevision)
      const updated: Session = {
        ...toSession(session),
        status: input.status,
        phase: 'summary',
        currentSetId: null,
        endedAt: input.endedAt,
        pauseIntervals: session.pauseIntervals.map((interval) => ({
          ...interval,
          endedAt: interval.endedAt ?? input.endedAt,
        })),
        revision: session.revision + 1,
      }
      if (input.feedback) {
        const previous = await feedback.get(session.id)
        const submitted = { ...input.feedback, sessionId: session.id }
        await feedback.put(previous?.pain ? withPain(session.id, {
          ...submitted,
          painExerciseIds: previous.painExerciseIds,
          earlyFinishReason: submitted.earlyFinishReason ?? previous.earlyFinishReason,
        }, submitted.painExerciseIds) : submitted)
      }
      await timers.delete(session.id)
      await sessions.put(updated)
      return updated
    })
  }
}
