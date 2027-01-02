import { campaign } from '../workout/campaign'
import { correctedSets, manualWorkout, recalibrate, type Correction, type Entry } from '../workout/history'
import { canTest, testCalibration } from '../workout/controlTest'
import { movementStandardId, pullUpId } from '../workout/stageA'
import { getResult } from '../workout/result'
import { exportWarning } from './backup'
import { restoredBackup, validateBackup, type Backup } from './validateBackup'
import { liveQuery, type Table } from 'dexie'
import {
  acquireWorkoutLock, currentWorkoutToken, releaseWorkoutLock, takeReloadToken, workoutLockAvailable, workoutLockName,
} from './workoutWriteLock'
import {
  isRestrictedExercise, painExerciseOptions,
  readinessExerciseId, summarizeReadiness, type ReadinessState,
} from '../workout/readiness'

import { isPull, recoveryDeadline, type Decision } from '../workout/progression'
import { currentPlan, recommendToday, type PlanChange } from '../workout/recommendation'

import { attachManual, attachSlot, editSchedule, finishSlot, materialize, reservationQuestions, type ScheduleEdit } from './scheduleStore'
import {
  WorkoutDatabase, restExtensionSeconds, type Calibration, type Feedback, type Profile,
  type ReadinessCheck, type RestChange, type Session, type SessionStart, type SetConfirmation, type SetLog,
  type StoredSession, type TerminalStatus,
} from './workoutDatabase'
import {
  WorkoutConflictError, WorkoutOwnershipError, requireCurrentAnswer, requireAvailableLoad, requirePainDraft,
  requireUniquePlannedSets, requireSession, requireRevision, toSession, changePause, withPain,
} from './workoutChecks'

export * from './workoutDatabase'
export { WorkoutConflictError, WorkoutOwnershipError } from './workoutChecks'

// An empty key cannot be a profile ID. This local generation stays out of
// backups and invalidates commands even when a file restores the same IDs.
const generationKey = ''
const documentGenerations = new Map<string, string>()

export class WorkoutRepository {
  private readonly db: WorkoutDatabase

  constructor(databaseName = 'gymbro') {
    this.db = new WorkoutDatabase(databaseName)
  }

  private async generationChanged() {
    const generation = (await this.db.workoutOwners.get(generationKey))?.token ?? ''
    if (!documentGenerations.has(this.db.name)) documentGenerations.set(this.db.name, generation)
    return documentGenerations.get(this.db.name) !== generation
  }

  watchReplacement(refresh: () => void) {
    const subscription = liveQuery(() => this.generationChanged()).subscribe({
      next: changed => { if (changed) refresh() },
      error: () => {}, // The screen that opens storage reports access errors.
    })
    const check = () => {
      void this.generationChanged().then(changed => { if (changed) refresh() }).catch(() => {})
    }
    window.addEventListener('pageshow', check)
    window.addEventListener('focus', check)
    return () => {
      window.removeEventListener('pageshow', check)
      window.removeEventListener('focus', check)
      subscription.unsubscribe()
    }
  }

  private write<T>(tables: Table[], action: () => Promise<T>) {
    return this.db.transaction('rw', [...new Set([...tables, this.db.workoutOwners])], async () => {
      if (await this.generationChanged()) throw new WorkoutConflictError('Данные заменены. Обновите страницу')
      return action()
    })
  }

  async replaceData(input: Backup | null, expectedProfileId: string | null, acknowledgedWarning = '') {
    const backup = input && validateBackup(structuredClone(input))
    const db = this.db
    const commit = (ownerToken?: string) => this.write(db.tables, async () => {
      if (ownerToken && expectedProfileId) await this.requireWriteAccess(expectedProfileId, ownerToken)
      if (((await this.getProfile())?.id ?? null) !== expectedProfileId) {
        throw new WorkoutConflictError('Профиль изменился. Проверьте данные заново')
      }
      // Recheck under the write lock in case the data changed after preview.
      const warning = exportWarning(await this.readBackupData())
      if (warning && warning !== acknowledgedWarning) {
        throw new WorkoutConflictError(warning + ' Откройте подтверждение заново.')
      }
      const restored = backup && restoredBackup(backup, Date.now())
      for (const table of db.tables) await table.clear()
      if (restored) {
        const sessions = restored.sessions.map(session => session.status === 'paused'
          ? { ...session, openProfileId: session.profileId } : session)
        await db.sessions.bulkAdd(sessions)
        for (const name of ['profiles', 'calibrations', 'readinessChecks', 'setLogs', 'timers',
          'feedback', 'recommendations', 'scheduleRevisions', 'scheduleSlots'] as const) {
          await db.table(name).bulkAdd(restored[name])
        }
      }
      await db.workoutOwners.add({ profileId: generationKey, token: crypto.randomUUID() })
    })
    if (expectedProfileId === null) return commit()
    const name = this.lockName(expectedProfileId)
    const token = currentWorkoutToken(name)
    if (token) {
      await commit(token)
      await releaseWorkoutLock(name, token)
      return
    }
    if (!navigator.locks) throw new WorkoutOwnershipError('Невозможно проверить право записи тренировки')
    await navigator.locks.request(name, { ifAvailable: true }, async lock => {
      if (!lock) throw new WorkoutOwnershipError('Тренировка редактируется в другой вкладке. Завершите её или закройте вкладку и повторите попытку.')
      await commit()
    })
  }

  readBackupData() {
    const { profiles, calibrations, readinessChecks, sessions, setLogs, timers, feedback,
      recommendations, scheduleRevisions, scheduleSlots } = this.db
    // Ownership tokens belong to the current tabs, never to a portable snapshot.
    return this.db.transaction('r', [profiles, calibrations, readinessChecks, sessions, setLogs,
      timers, feedback, recommendations, scheduleRevisions, scheduleSlots], async () => ({
      profiles: await profiles.toArray(),
      calibrations: await calibrations.toArray(),
      readinessChecks: await readinessChecks.toArray(),
      sessions: (await sessions.toArray()).map(toSession),
      setLogs: await setLogs.toArray(),
      timers: await timers.toArray(),
      feedback: await feedback.toArray(),
      recommendations: await recommendations.toArray(),
      scheduleRevisions: await scheduleRevisions.toArray(),
      scheduleSlots: await scheduleSlots.toArray(),
    }))
  }

  async open(): Promise<void> {
    await this.db.open()
    await this.generationChanged()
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

  async restoreWriteAccess(profileId: string, sessionId: string) {
    const current = this.getWriteToken(profileId)
    if (current) return current
    const previous = takeReloadToken(this.lockName(profileId))
    // A stale tab must not occupy the lock during the owner's one-shot reload.
    // Recheck inside the transaction in case ownership changes after this read.
    if (!previous || (await this.db.workoutOwners.get(profileId))?.token !== previous) return undefined
    return this.acquireWriteAccess(profileId, sessionId, previous)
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
      this.write([sessions, workoutOwners], async () => {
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

  private get calendarTables() {
    const { profiles, scheduleRevisions, scheduleSlots, sessions } = this.db
    return [profiles, scheduleRevisions, scheduleSlots, sessions, this.db.setLogs]
  }

  async refreshSchedule(profileId: string, now: number) {
    return this.write(this.calendarTables, async () => {
      const profile = await this.db.profiles.get(profileId)
      if (profile) return materialize(this.db, profile, now, await this.readDeadline(profileId))
    })
  }

  observeSchedule(profileId: string) {
    const { scheduleRevisions, scheduleSlots } = this.db
    return liveQuery(() => this.db.transaction('r', this.calendarTables, async () => {
      const workouts = await this.readWorkouts(profileId)
      const open = workouts.find(({ session }) => session.openProfileId === profileId)
      const versions = await scheduleRevisions.where('scheduleId').equals(profileId).sortBy('revision')
      const slots = await scheduleSlots.where('scheduleId').equals(profileId).toArray()
      const sessions = new Map(workouts.map(({ session }) => [session.id, session]))
      const pendingIds = new Set<string>()
      const questions = reservationQuestions(versions, slots, sessions, Date.now(), pendingIds)
      return {
        eligibleAfter: recoveryDeadline(workouts),
        current: versions.at(-1),
        versions,
        slots,
        questions, pendingIds,
        openSets: open?.session.slotId ? open.sets : [],
      }
    }))
  }

  async updateSchedule(profileId: string, expectedId: string | null, edit: ScheduleEdit, now: number) {
    await this.write(this.calendarTables, async () => {
      const profile = await this.db.profiles.get(profileId)
      if (!profile || await this.findOpenSession(profileId)) {
        throw new WorkoutConflictError('Сначала завершите тренировку')
      }
      await editSchedule(this.db, profile, expectedId, edit, now, await this.readDeadline(profileId))
    })
  }

  async saveProfile(profile: Profile, initialCalibration?: Calibration): Promise<void> {
    const { profiles, calibrations } = this.db
    await this.write([...this.calendarTables, calibrations], async () => {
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
      if (current && (profile.timezone !== current.timezone ||
          profile.preferences.currentSchedule !== current.preferences.currentSchedule ||
          profile.preferences.initialSchedule !== current.preferences.initialSchedule)) {
        throw new WorkoutConflictError('Сохраните изменения через расписание')
      }
      await profiles.put(profile)
      if (initialCalibration) await materialize(this.db, profile, initialCalibration.recordedAt, null)
    })
  }

  async readReadiness(profileId: string): Promise<ReadinessState> {
    // Older checks belong to the single local profile and have no profileId.
    const checks = (await this.db.readinessChecks.toArray())
      .filter((check) => check.profileId === undefined || check.profileId === profileId)
    return summarizeReadiness(checks)
  }

  private async readWorkouts(profileId: string) {
    const { sessions, setLogs } = this.db
    // Recovery starts at the attempt, even in an unfinished, unscheduled workout.
    const workouts = await sessions.where('profileId').equals(profileId).toArray()
    const logs = new Map<string, SetLog[]>()
    for (const log of await setLogs.toArray()) {
      if (!logs.has(log.sessionId)) logs.set(log.sessionId, [])
      logs.get(log.sessionId)!.push(log)
    }
    return workouts.map(session => ({ session, sets: logs.get(session.id) ?? [] }))
  }

  private async readDeadline(profileId: string) {
    return recoveryDeadline(await this.readWorkouts(profileId))
  }

  private async readProgram(profileId: string) {
    const { feedback, recommendations } = this.db
    const workouts = (await this.readWorkouts(profileId)).filter(({ session }) => session.phase === 'summary')
    const reports = await feedback.bulkGet(workouts.map(({ session }) => session.id))
    return {
      history: workouts.map((workout, i) => ({ ...workout, feedback: reports[i] })),
      changes: await recommendations.where('profileId').equals(profileId).toArray(),
    }
  }

  observeProgram(profileId: string) {
    const { profiles, calibrations, sessions, setLogs, feedback, recommendations } = this.db
    return liveQuery(() => this.db.transaction('r', [profiles, calibrations, sessions, setLogs, feedback, recommendations],
      async () => {
        const profile = await profiles.get(profileId)
        const calibration = profile && await calibrations.get(profile.currentCalibrationId)
        return { profile, calibration, program: await this.readProgram(profileId) }
      }))
  }

  async decidePlan(profileId: string, proposal: Decision, status: 'accepted' | 'dismissed', now: number) {
    const { profiles, calibrations, sessions, setLogs, feedback, recommendations, readinessChecks } = this.db
    await this.write([profiles, calibrations, sessions, setLogs, feedback, recommendations, readinessChecks], async () => {
      const profile = await profiles.get(profileId)
      const calibration = profile && await calibrations.get(profile.currentCalibrationId)
      const current = profile && calibration && recommendToday(profile, calibration,
        await this.readReadiness(profileId), await this.readProgram(profileId), now)
      if (!current || await this.findOpenSession(profileId) ||
          !['increase', 'decrease'].includes(current.decision.action) || !current.decision.nextSets ||
          JSON.stringify(current.decision) !== JSON.stringify(proposal)) {
        throw new WorkoutConflictError('Рекомендация изменилась. Проверьте текущий план')
      }
      await recommendations.add({
        ...current.decision, id: crypto.randomUUID(), profileId, status,
        acceptedAt: status === 'accepted' ? now : null,
        dismissedAt: status === 'dismissed' ? now : null,
        currentSets: status === 'accepted' ? current.decision.nextSets : current.current.sets,
      })
    })
  }

  observeReadiness(profileId: string) {
    return liveQuery(() => this.readReadiness(profileId))
  }

  readToday(profileId: string, lastSessionId?: string) {
    const { sessions, setLogs, timers, feedback, readinessChecks } = this.db
    return this.db.transaction('r', [sessions, setLogs, timers, feedback, readinessChecks], async () => {
      const readiness = await this.readReadiness(profileId)
      const open = await this.readOpenSession(profileId)
      // A pending choice takes precedence over redirecting to a previous result.
      const workout = !open && !readiness.draft && lastSessionId ? await this.readSession(lastSessionId) : open
      return { readiness, workout }
    })
  }

  async saveRest(profileId: string, expectedCount: number, now: number): Promise<void> {
    const { profiles, readinessChecks, sessions } = this.db
    await this.write([profiles, readinessChecks, sessions], async () => {
      if (!await profiles.get(profileId)) throw new WorkoutConflictError('Локальный профиль не найден')
      const state = await this.readReadiness(profileId)
      if (state.draft) throw new WorkoutConflictError('Сначала подтвердите затронутые упражнения')
      requireCurrentAnswer(state, expectedCount)
      if (await this.findOpenSession(profileId)) throw new WorkoutConflictError('Тренировка уже начата')
      await readinessChecks.add({
        id: crypto.randomUUID(), profileId, checkedAt: now, readiness: 'tired', painExerciseIds: [], resolvedPainEventIds: [],
      })
    })
  }

  // A report can only stop work. It never uses the rendered session or grants
  // write access. Serializing with startSession covers either order of the race.
  async beginPainDraft(profileId: string, now: number): Promise<void> {
    const { profiles, readinessChecks, sessions, feedback } = this.db
    await this.write([profiles, readinessChecks, sessions, feedback], async () => {
      if (!await profiles.get(profileId)) throw new WorkoutConflictError('Локальный профиль не найден')
      if ((await this.readReadiness(profileId)).draft) return
      const open = await this.findOpenSession(profileId)
      await readinessChecks.add({
        id: crypto.randomUUID(), profileId, checkedAt: now, readiness: 'pain', painExerciseIds: [], resolvedPainEventIds: [],
        ...(open && { sessionId: open.id }),
      })
      if (open) {
        const paused = open.status === 'active' ? changePause(open, true, now) : { ...open, revision: open.revision + 1 }
        await sessions.put(paused)
        await feedback.put(withPain(open.id, await feedback.get(open.id), []))
      }
    })
  }

  private async checkPainAccess(profileId: string, token: string | null) {
    const open = await this.findOpenSession(profileId)
    if (open) await this.requireWriteAccess(profileId, token ?? undefined)
    return open
  }

  async selectPainExercise(profileId: string, draftId: string, exerciseId: string, selected: boolean, token: string | null): Promise<void> {
    const id = readinessExerciseId(exerciseId)
    if (!painExerciseOptions.some((option) => option.id === id)) {
      throw new WorkoutConflictError('Упражнение не найдено в каталоге')
    }
    const { readinessChecks, sessions, workoutOwners } = this.db
    await this.write([readinessChecks, sessions, workoutOwners], async () => {
      await this.checkPainAccess(profileId, token)
      const draft = requirePainDraft(await this.readReadiness(profileId), draftId)
      const choices = new Set(draft.draftPainExerciseIds ?? [])
      if (selected) choices.add(id)
      else choices.delete(id)
      await readinessChecks.put({ ...draft, draftPainExerciseIds: [...choices] })
    })
  }

  async confirmPainDraft(profileId: string, draftId: string, expectedExerciseIds: readonly string[], token: string | null): Promise<void> {
    const { readinessChecks, sessions, feedback, timers, workoutOwners } = this.db
    await this.write([readinessChecks, sessions, feedback, timers, workoutOwners], async () => {
      const open = await this.checkPainAccess(profileId, token)
      const state = await this.readReadiness(profileId)
      const draft = requirePainDraft(state, draftId)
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

      // Saving a partial result with a pending choice closes that session.
      // Confirmation still protects future starts without editing saved history.
      if (!open) return
      if (open.id !== draft.sessionId || open.status !== 'paused') {
        throw new WorkoutConflictError('Проверьте текущее состояние тренировки')
      }
      const index = open.planSnapshot.sets.findIndex(({ id }) => id === open.currentSetId)
      const remaining = index < 0 ? [] : open.planSnapshot.sets.slice(index)
      const stopsWork = remaining.some(({ exerciseId }) => isRestrictedExercise(exerciseId, exerciseIds))
      const marked = withPain(open.id, await feedback.get(open.id), exerciseIds, stopsWork)
      const blocked = [...state.blockedExerciseIds, ...marked.painExerciseIds]
      const next = remaining.find(({ exerciseId }) => !isRestrictedExercise(exerciseId, blocked))
      const finishedWork = !next && index >= 0
      await feedback.put(marked)
      await sessions.put({
        ...open, revision: open.revision + 1,
        currentSetId: next?.id ?? null,
        phase: finishedWork ? 'feedback' : open.phase,
      })
      if (finishedWork) await timers.delete(open.id)
    })
  }

  async resolvePainEvent(profileId: string, eventId: string, now: number, token: string | null): Promise<void> {
    const { readinessChecks, sessions, workoutOwners } = this.db
    await this.write([readinessChecks, sessions, workoutOwners], async () => {
      await this.checkPainAccess(profileId, token)
      const event = await readinessChecks.get(eventId)
      if (event?.readiness !== 'pain' || event.painExerciseIds.length === 0) {
        throw new WorkoutConflictError('Подтверждённая отметка боли не найдена')
      }
      const { restrictions } = await this.readReadiness(profileId)
      if (!restrictions.some(({ id }) => id === eventId)) return
      await readinessChecks.add({
        id: crypto.randomUUID(), profileId, checkedAt: now, readiness: 'ready', painExerciseIds: [], resolvedPainEventIds: [eventId],
      })
    })
  }

  async startSession(input: SessionStart, readiness?: ReadinessCheck, expectedCount?: number): Promise<Session> {
    const { profileId } = input
    const current = this.getWriteToken(profileId)
    if (current) return this.insertSession(input, readiness, current, false, expectedCount)
    if (typeof navigator === 'undefined' || !navigator.locks) {
      throw new WorkoutOwnershipError('Браузер не поддерживает блокировку записи тренировки')
    }
    let started: Session | undefined
    const token = await acquireWorkoutLock(this.lockName(profileId), async (token) => {
      started = await this.insertSession(input, readiness, token, true, expectedCount)
      return true
    })
    if (!token || !started) throw new WorkoutOwnershipError('Тренировка уже открыта в другой вкладке')
    return started
  }

  private insertSession(input: SessionStart, readiness: ReadinessCheck | undefined, token: string, claiming: boolean, expectedCount?: number) {
    const { profiles, calibrations, sessions, readinessChecks, setLogs, workoutOwners, feedback, recommendations } = this.db
    return this.write([...this.calendarTables, calibrations, readinessChecks, workoutOwners, feedback, recommendations], async () => {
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
          JSON.stringify(calibration.startingSets) !== JSON.stringify(snapshot.startingSets) ||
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
      const state = await this.readReadiness(input.profileId)
      requireAvailableLoad(state, input.mode, sets)
      requireCurrentAnswer(state, expectedCount)
      const program = await this.readProgram(profile.id)
      const deadline = recoveryDeadline(program.history)
      if (input.mode === 'test' || sets.some(set => isPull(set.exerciseId))) {
        if (deadline !== null && input.startedAt < deadline) {
          throw new WorkoutConflictError('После последней попытки тяги нужно выдержать 48 часов')
        }
        if (input.mode === 'test') {
          if (!canTest(profile, calibration, state, program.history, input.startedAt) || !input.readinessCheckId ||
              sets.length !== 1 || firstSet.exerciseId !== pullUpId || firstSet.movementStandardId !== movementStandardId ||
              firstSet.trackingUnit !== 'reps' || firstSet.targetReps !== null || firstSet.restAfter ||
              input.planSnapshot.mainSets.length !== 0 || input.planSnapshot.prescriptionKey !== null) {
            throw new WorkoutConflictError('Проверьте доступность и план контрольного теста')
          }
        }
        if (input.mode === 'standard' || input.mode === 'quick') {
          const recommendation = recommendToday(profile, calibration, state, program, input.startedAt)
          if (recommendation) {
            const count = input.mode === 'quick' ? 2 : 5
            const targets = sets.filter(set => isPull(set.exerciseId))
            if (recommendation.decision.action !== 'keep' || targets.length !== count ||
                targets.some((set, index) => set.targetReps !== recommendation.current.sets[index])) {
              throw new WorkoutConflictError('Проверьте текущий план и рекомендацию')
            }
          }
        }
      }
      const validAnswer = (answer: ReadinessCheck) => answer.readiness === 'ready' ||
        (answer.readiness === 'tired' && input.mode === 'quick' && state.restrictions.length === 0)
      if (readiness) {
        if (readiness.id !== input.readinessCheckId || !validAnswer(readiness) ||
            readiness.painExerciseIds.length > 0 || readiness.resolvedPainEventIds.length > 0 ||
            readiness.draftPainExerciseIds?.length) {
          throw new WorkoutConflictError('Проверьте отметку самочувствия')
        }
        await readinessChecks.add(readiness)
      }
      if (input.readinessCheckId !== null) {
        const check = await readinessChecks.get(input.readinessCheckId)
        if (!check) throw new WorkoutConflictError('Отметка самочувствия не найдена')
        if (!validAnswer(check)) throw new WorkoutConflictError('Проверьте отметку самочувствия')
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
      await attachSlot(this.db, profile, session, deadline)
      await sessions.add(session)
      return toSession(session)
    })
  }

  async getOpenSession(profileId: string): Promise<Session | undefined> {
    const session = await this.findOpenSession(profileId)
    return session && toSession(session)
  }

  observeHistory() {
    const { profiles, calibrations, sessions, setLogs, feedback, recommendations } = this.db
    const tables = [profiles, calibrations, sessions, setLogs, feedback, recommendations]
    return liveQuery(() => this.db.transaction('r', tables, async () => {
      const profile = await this.getProfile()
      if (!profile) return { profile, workouts: [] }
      const program = await this.readProgram(profile.id)
      const calibration = await calibrations.get(profile.currentCalibrationId)
      const plan = calibration && currentPlan(profile, calibration, program)?.current
      const workouts = program.history.map(({ session, sets }) => ({ session: toSession(session), sets }))
        .sort((a, b) => b.session.startedAt - a.session.startedAt || b.session.id.localeCompare(a.session.id))
      return { profile, workouts, plan }
    }))
  }

  async changeHistory(command:
    | { action: 'add'; profileId: string; entry: Entry }
    | ({ id: string; revision: number } & (
        | { action: 'manual'; entry: Entry }
        | { action: 'correct'; changes: Correction[] }
        | { action: 'delete' }
      ))
  ) {
    const { profiles, calibrations, sessions, setLogs, timers, feedback, recommendations } = this.db
    const stores = [...this.calendarTables, calibrations, timers, feedback, recommendations, this.db.readinessChecks]
    return this.write(stores, async () => {
      const now = Date.now()
      const profile = await this.getProfile()
      const calibration = profile && await calibrations.get(profile.currentCalibrationId)
      if (!profile || !calibration) throw new WorkoutConflictError('Сначала настройте профиль')
      let previous: Session | undefined
      if (command.action === 'add') {
        if (profile.id !== command.profileId) throw new WorkoutConflictError('Профиль изменился')
      } else {
        previous = requireSession(await sessions.get(command.id))
        requireRevision(previous, command.revision)
        if (previous.profileId !== profile.id || previous.phase !== 'summary' ||
            (command.action !== 'delete' && (command.action === 'manual') !== (previous.mode === 'manual'))) {
          throw new WorkoutConflictError('Изменение этой тренировки недоступно')
        }
      }
      let id: string | undefined
      let releasedDaySlotId: string | null = null
      if (command.action === 'delete') {
        releasedDaySlotId = previous!.slotId
        await setLogs.where('sessionId').equals(command.id).delete()
        await feedback.delete(command.id)
        await timers.delete(command.id)
        // Keep pain restrictions, but detach their optional link to the removed workout.
        await this.db.readinessChecks.filter(item => item.sessionId === command.id).modify(item => {
          delete item.sessionId
        })
        await sessions.delete(command.id)
      } else if (command.action === 'correct') {
        const session = previous!
        const logs = await setLogs.where('sessionId').equals(session.id).toArray()
        const sets = correctedSets(session, logs, command.changes, now)
        const status = session.mode === 'test' ? session.status : getResult({ session, sets }).status
        await setLogs.bulkPut(sets)
        const updated = { ...session, status, revision: session.revision + 1 }
        await finishSlot(this.db, updated, true, null)
        await sessions.put(updated)
        id = session.id
      } else {
        const { session, sets } = manualWorkout(profile, calibration, command.entry, now, previous)
        if (previous && previous.localDate !== session.localDate) releasedDaySlotId = previous.slotId
        const prior = (await this.readWorkouts(profile.id))
          .filter(item => item.session.id !== session.id && item.session.startedAt < session.startedAt)
          .map(item => ({ ...item, sets: item.sets.filter(set => set.performedAt !== null && set.performedAt <= session.startedAt) }))
        await attachManual(this.db, profile, session, now, recoveryDeadline(prior), previous)
        if (previous) {
          await setLogs.where('sessionId').equals(previous.id).delete()
          await sessions.put(session)
        } else await sessions.add(session)
        await setLogs.bulkAdd(sets)
        id = session.id
      }

      const program = await this.readProgram(profile.id)
      await materialize(this.db, profile, now, await this.readDeadline(profile.id), releasedDaySlotId)
      if (previous?.mode === 'test' && previous.status === 'completed') {
        const next = recalibrate(profile, program.history, await calibrations.toArray())
        await calibrations.add(next)
        await profiles.put({ ...profile, currentCalibrationId: next.id })
        for (const change of program.changes) {
          if (change.calibrationId === calibration.id || change.basedOnSessionIds.includes(previous.id)) await recommendations.put({ ...change, status: 'invalidated' })
        }
      } else {
        // Replay earlier decisions in order. A retroactive pull can interrupt a pair
        // even if its session was not listed in the original recommendation.
        const changes: PlanChange[] = []
        const at = (item: PlanChange) => item.acceptedAt ?? item.dismissedAt!
        for (const change of program.changes.sort((a, b) => at(a) - at(b))) {
          if (change.status === 'invalidated') continue
          if (command.action === 'delete' && change.basedOnSessionIds.includes(command.id)) {
            await recommendations.put({ ...change, status: 'invalidated' })
            continue
          }
          if (change.calibrationId !== calibration.id) continue
          const history = program.history.filter(({ session }) => session.endedAt! <= at(change))
          const decision = recommendToday(profile, calibration, summarizeReadiness([]), { history, changes }, at(change))?.decision
          if (decision?.reasonCode === change.reasonCode &&
              decision.prescriptionKey === change.prescriptionKey &&
              JSON.stringify(decision.basedOnSessionIds) === JSON.stringify(change.basedOnSessionIds) &&
              JSON.stringify(decision.nextSets) === JSON.stringify(change.nextSets)) changes.push(change)
          else await recommendations.put({ ...change, status: 'invalidated' })
        }
      }
      return id
    })
  }

  readSummary(sessionId: string) {
    const { sessions, setLogs, timers, feedback, recommendations } = this.db
    return this.db.transaction('r', [sessions, setLogs, timers, feedback, recommendations], async () => {
      const workout = await this.readSession(sessionId)
      if (!workout) return undefined
      const { history } = await this.readProgram(workout.session.profileId)
      return { ...workout, xp: campaign(history).awards.get(sessionId) ?? 0 }
    })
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
    const { sessions, timers, workoutOwners, readinessChecks } = this.db
    return this.write([sessions, timers, workoutOwners, readinessChecks], async () => {
      const session = requireSession(await sessions.get(sessionId))
      await this.requireWriteAccess(session.profileId, token)
      requireRevision(session, expectedRevision)
      if (session.status !== 'active' || !session.currentSetId ||
          (session.phase !== 'warmup' && session.phase !== 'rest')) {
        throw new WorkoutConflictError('Переход к подходу недоступен')
      }
      const set = session.planSnapshot.sets.find(({ id }) => id === session.currentSetId)
      requireAvailableLoad(await this.readReadiness(session.profileId), session.mode, set ? [set] : [])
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

  async changeRest(sessionId: string, expectedRevision: number, change: RestChange, now: number, writeToken: string | null) {
    const { sessions, timers, workoutOwners, readinessChecks } = this.db
    await this.write([sessions, timers, workoutOwners, readinessChecks], async () => {
      const session = requireSession(await sessions.get(sessionId))
      await this.requireWriteAccess(session.profileId, writeToken ?? undefined)
      requireRevision(session, expectedRevision)
      const timer = await timers.get(sessionId)
      const set = session.planSnapshot.sets.find(({ id }) => id === session.currentSetId)
      if (!timer || !set || session.status !== 'active' || session.phase !== 'rest') {
        throw new WorkoutConflictError('Таймер отдыха недоступен')
      }
      requireAvailableLoad(await this.readReadiness(session.profileId), session.mode, [set])
      if (change !== 'restart' && now >= timer.restEndsAt) {
        throw new WorkoutConflictError('Отдых уже завершён')
      }
      if (change === 'restart') {
        timer.restStartedAt = now
        timer.restEndsAt = now + session.planSnapshot.restSeconds * 1000
        timer.extensionSeconds = 0
      } else if (change === 'extend') {
        timer.restEndsAt += restExtensionSeconds * 1000
        timer.extensionSeconds += restExtensionSeconds
      } else {
        timer.restEndsAt = now
      }
      await timers.put(timer)
      await sessions.put({ ...session, mainRestOverridden: true, revision: session.revision + 1 })
    })
  }

  async recordSet(command: SetConfirmation, savedAt: number, writeToken?: string | null): Promise<SetLog> {
    const token = await this.resolveWriteToken(command.sessionId, writeToken)
    const { sessions, setLogs, timers, workoutOwners, readinessChecks, feedback, scheduleSlots } = this.db
    return this.write([sessions, setLogs, timers, workoutOwners, readinessChecks, feedback, scheduleSlots], async () => {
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
      const readiness = await this.readReadiness(session.profileId)
      requireAvailableLoad(readiness, session.mode, [plannedSets[index]])
      const { actual, formConfirmed } = command
      if (actual !== null && (!Number.isSafeInteger(actual) || actual < 0)) {
        throw new RangeError('Введите целое неотрицательное значение')
      }
      if (session.mode === 'test' && (actual === null || (actual > 0 && !formConfirmed))) {
        throw new WorkoutConflictError('Подтвердите результат по технике подтягиваний')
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
      if (log.attempted && session.slotId) {
        const slot = await scheduleSlots.get(session.slotId)
        if (slot?.linkedSessionId === session.id && slot.status === 'missed') {
          await scheduleSlots.update(slot.id, { status: 'planned' })
        }
      }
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
    const { sessions, workoutOwners, readinessChecks } = this.db
    return this.write([sessions, workoutOwners, readinessChecks, this.db.timers], async () => {
      const session = requireSession(await sessions.get(sessionId))
      await this.requireWriteAccess(session.profileId, token)
      requireRevision(session, expectedRevision)
      if (session.status !== (paused ? 'active' : 'paused')) {
        throw new WorkoutConflictError('Проверьте текущее состояние тренировки')
      }
      if (!paused) {
        const set = session.planSnapshot.sets.find(({ id }) => id === session.currentSetId)
        requireAvailableLoad(await this.readReadiness(session.profileId), session.mode, set ? [set] : [])
      }
      if (!paused && session.phase === 'rest') {
        const timer = await this.db.timers.get(sessionId)
        if (timer?.frozenRemainingMs !== undefined) {
          const { frozenRemainingMs, ...rest } = timer
          await this.db.timers.put({ ...rest, restEndsAt: frozenRemainingMs ? now + frozenRemainingMs : Math.min(now, rest.restEndsAt) })
        }
      }
      const updated = changePause(session, paused, now)
      await sessions.put(updated)
      return toSession(updated)
    })
  }

  async finalizeSession(input: {
    sessionId: string
    expectedRevision: number
    status?: TerminalStatus
    endedAt: number
    feedback?: Omit<Feedback, 'sessionId'>
  }, writeToken?: string | null): Promise<Session> {
    const token = await this.resolveWriteToken(input.sessionId, writeToken)
    const { sessions, setLogs, timers, feedback, workoutOwners, profiles, calibrations, recommendations } = this.db
    let finalized = false
    const stores = [...this.calendarTables, timers, feedback, workoutOwners, calibrations, recommendations]
    const result = await this.write(stores, async () => {
      const session = requireSession(await sessions.get(input.sessionId))
      if (session.status !== 'active' && session.status !== 'paused') return toSession(session)
      await this.requireWriteAccess(session.profileId, token)
      requireRevision(session, input.expectedRevision)
      // A caller cannot turn a missed target into a completed workout or discard a zero attempt.
      const sets = await setLogs.where('sessionId').equals(session.id).toArray()
      let status = input.status
      if (session.mode === 'standard' || session.mode === 'quick') {
        status = getResult({ session, sets }).status
      }
      if (session.mode === 'test') {
        const log = await setLogs.get(session.planSnapshot.sets[0].id)
        status = 'abandoned'
        if (log?.attempted) {
          const profile = await profiles.get(session.profileId)
          const live = profile && await calibrations.get(profile.currentCalibrationId)
          if (!profile || !live ||
              !input.feedback?.mainBlockEffort || log.sessionId !== session.id) {
            throw new WorkoutConflictError('Проверьте профиль и оценку контрольного теста')
          }
          const current = currentPlan(profile, live, await this.readProgram(profile.id))?.current
          const calibration = testCalibration(log, profile.goalReps, current?.sets)
          await calibrations.add(calibration)
          await profiles.put({ ...profile, currentCalibrationId: calibration.id })
          status = 'completed'
        }
      }
      if (!status) throw new WorkoutConflictError('Не указан результат тренировки')
      const updated: Session = {
        ...toSession(session),
        status,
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
      const attempted = sets.some(set => set.status === 'done' && set.attempted)
      await finishSlot(this.db, updated, attempted,
        updated.slotId && !attempted ? await this.readDeadline(updated.profileId) : null)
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
