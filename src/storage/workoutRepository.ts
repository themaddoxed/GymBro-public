import Dexie, { type EntityTable } from 'dexie'
import {
  acquireWorkoutLock, currentWorkoutToken, releaseWorkoutLock, takeReloadToken, workoutLockAvailable, workoutLockName,
} from './workoutWriteLock'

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
type WorkoutOwner = { profileId: string; token: string }

class WorkoutDatabase extends Dexie {
  profiles!: EntityTable<Profile, 'id'>
  calibrations!: EntityTable<Calibration, 'id'>
  readinessChecks!: EntityTable<ReadinessCheck, 'id'>
  sessions!: EntityTable<StoredSession, 'id'>
  setLogs!: EntityTable<SetLog, 'id'>
  timers!: EntityTable<TimerState, 'sessionId'>
  feedback!: EntityTable<Feedback, 'sessionId'>
  workoutOwners!: EntityTable<WorkoutOwner, 'profileId'>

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
    this.version(workoutDatabaseVersion).stores({ workoutOwners: 'profileId' })
  }
}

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

  getWriteToken(profileId: string) {
    return currentWorkoutToken(this.lockName(profileId))
  }

  isWriteAvailable(profileId: string) {
    return workoutLockAvailable(this.lockName(profileId))
  }

  claimWriteAccess(profileId: string, sessionId: string) {
    return this.acquireWriteAccess(profileId, sessionId)
  }

  restoreWriteAccess(profileId: string, sessionId: string) {
    const current = this.getWriteToken(profileId)
    if (current) return Promise.resolve(current)
    const previous = takeReloadToken(this.lockName(profileId))
    return previous ? this.acquireWriteAccess(profileId, sessionId, previous) : Promise.resolve(undefined)
  }

  private lockName(profileId: string) {
    return workoutLockName(this.db.name, profileId)
  }

  private acquireWriteAccess(profileId: string, sessionId: string, previous?: string) {
    if (typeof navigator === 'undefined' || !navigator.locks) {
      throw new WorkoutOwnershipError('Браузер не поддерживает блокировку записи тренировки')
    }
    const { sessions, workoutOwners } = this.db
    return acquireWorkoutLock(this.lockName(profileId), (token) =>
      this.db.transaction('rw', sessions, workoutOwners, async () => {
        if ((await this.findOpenSession(profileId))?.id !== sessionId) return false
        if (previous && (await workoutOwners.get(profileId))?.token !== previous) return false
        await workoutOwners.put({ profileId, token })
        return true
      }),
    )
  }

  // Passing null represents a command rendered without write access. Repository
  // callers that omit the argument can use their document's grant or reload it.
  private async resolveWriteToken(sessionId: string, token: string | null | undefined) {
    if (token !== undefined) return token ?? undefined
    const session = await this.db.sessions.get(sessionId)
    if (session?.openProfileId) return this.restoreWriteAccess(session.profileId, sessionId)
    return undefined
  }

  private async requireWriteAccess(profileId: string, token: string | undefined) {
    if (!token || (await this.db.workoutOwners.get(profileId))?.token !== token ||
        this.getWriteToken(profileId) !== token) {
      throw new WorkoutOwnershipError()
    }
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

  async startSession(input: SessionStart, readiness?: ReadinessCheck): Promise<Session> {
    const { profileId } = input
    const current = this.getWriteToken(profileId)
    if (current) return this.insertSession(input, readiness, current, false)
    if (typeof navigator === 'undefined' || !navigator.locks) {
      throw new WorkoutOwnershipError('Браузер не поддерживает блокировку записи тренировки')
    }
    let started: Session | undefined
    const token = await acquireWorkoutLock(this.lockName(profileId), async (token) => {
      started = await this.insertSession(input, readiness, token, true)
      return true
    })
    if (!token || !started) throw new WorkoutOwnershipError('Тренировка уже открыта в другой вкладке')
    return started
  }

  private insertSession(input: SessionStart, readiness: ReadinessCheck | undefined, token: string, claiming: boolean) {
    const { profiles, calibrations, sessions, readinessChecks, setLogs, workoutOwners } = this.db
    return this.db.transaction('rw', [profiles, calibrations, sessions, readinessChecks, setLogs, workoutOwners], async () => {
      if (claiming) {
        if (await this.findOpenSession(input.profileId)) throw new WorkoutOwnershipError()
        await workoutOwners.put({ profileId: input.profileId, token })
      } else {
        await this.requireWriteAccess(input.profileId, token)
      }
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
      if (readiness) {
        if (readiness.id !== input.readinessCheckId) {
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

  async enterSet(sessionId: string, expectedRevision: number, now: number, writeToken?: string | null): Promise<Session> {
    const token = await this.resolveWriteToken(sessionId, writeToken)
    const { sessions, timers, workoutOwners } = this.db
    return this.db.transaction('rw', sessions, timers, workoutOwners, async () => {
      const session = requireSession(await sessions.get(sessionId))
      await this.requireWriteAccess(session.profileId, token)
      requireRevision(session, expectedRevision)
      if (session.status !== 'active' || !session.currentSetId ||
          (session.phase !== 'warmup' && session.phase !== 'rest')) {
        throw new WorkoutConflictError('Переход к подходу недоступен')
      }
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

  async recordSet(command: SetConfirmation, savedAt: number, writeToken?: string | null): Promise<SetLog> {
    const token = await this.resolveWriteToken(command.sessionId, writeToken)
    const { sessions, setLogs, timers, workoutOwners } = this.db
    return this.db.transaction('rw', sessions, setLogs, timers, workoutOwners, async () => {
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
      await this.requireWriteAccess(session.profileId, token)
      requireRevision(session, command.expectedRevision)
      const plannedSets = session.planSnapshot.sets
      const index = plannedSets.findIndex(({ id }) => id === command.setId)
      if (index < 0 || session.status !== 'active' || session.phase !== 'set' ||
          session.currentSetId !== command.setId || (previous && previous.sessionId !== session.id)) {
        throw new WorkoutConflictError('Тренировка ожидает другой подход')
      }
      const { actual, formConfirmed } = command
      if (actual !== null && (!Number.isSafeInteger(actual) || actual < 0)) {
        throw new RangeError('Введите целое неотрицательное значение')
      }
      if (actual === null && (formConfirmed || command.performedAt !== undefined)) {
        throw new WorkoutConflictError('Пропущенный подход не содержит результата')
      }
      const { restAfter, ...planned } = plannedSets[index]
      const next = plannedSets[index + 1]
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

  async setPaused(sessionId: string, expectedRevision: number, paused: boolean, now: number, writeToken?: string | null): Promise<Session> {
    const token = await this.resolveWriteToken(sessionId, writeToken)
    const { sessions, workoutOwners } = this.db
    return this.db.transaction('rw', sessions, workoutOwners, async () => {
      const session = requireSession(await sessions.get(sessionId))
      await this.requireWriteAccess(session.profileId, token)
      requireRevision(session, expectedRevision)
      if (session.status !== (paused ? 'active' : 'paused')) {
        throw new WorkoutConflictError('Проверьте текущее состояние тренировки')
      }
      const pauseIntervals = [...session.pauseIntervals]
      if (paused) pauseIntervals.push({ startedAt: now, endedAt: null })
      else {
        const interval = pauseIntervals[pauseIntervals.length - 1]
        pauseIntervals[pauseIntervals.length - 1] = { ...interval, endedAt: now }
      }
      const updated: StoredSession = {
        ...session,
        status: paused ? 'paused' : 'active',
        revision: session.revision + 1,
        pauseIntervals,
      }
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
  }, writeToken?: string | null): Promise<Session> {
    const token = await this.resolveWriteToken(input.sessionId, writeToken)
    const { sessions, timers, feedback, workoutOwners } = this.db
    let finalized = false
    const result = await this.db.transaction('rw', sessions, timers, feedback, workoutOwners, async () => {
      const session = requireSession(await sessions.get(input.sessionId))
      if (session.status !== 'active' && session.status !== 'paused') return toSession(session)
      await this.requireWriteAccess(session.profileId, token)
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
      if (input.feedback) await feedback.add({ ...input.feedback, sessionId: session.id })
      await timers.delete(session.id)
      await sessions.put(updated)
      await workoutOwners.delete(session.profileId)
      finalized = true
      return updated
    })
    if (finalized && token) await releaseWorkoutLock(this.lockName(result.profileId), token)
    return result
  }
}
