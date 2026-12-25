import { expect, test, vi } from 'vitest'
import { campaign } from '../workout/campaign'
import { summarizeReadiness } from '../workout/readiness'
import { recommendToday } from '../workout/recommendation'
import { testCalibration, testSnapshot } from '../workout/controlTest'
import { manualWorkout } from '../workout/history'
import { buildInitialSnapshot, createInitialProfile, pullUpId, type WorkoutTemplate } from '../workout/stageA'
import { buildBackup, exportWarning, prepareExport } from './backup'
import { BackupError, maxBackupBytes, readBackup, restoredBackup, validateBackup, type Backup } from './validateBackup'
import { WorkoutDatabase, WorkoutRepository } from './workoutRepository'

function sample() {
  const { profile, calibration } = createInitialProfile({
    name: '<em>Тест</em>', timezone: 'UTC', equipment: [], capabilities: [], maxReps: 4, goalReps: 10,
    schedule: [{ weekday: 1, time: '10:00' }, { weekday: 4, time: '12:00' }],
  }, 0)
  const { session, sets } = manualWorkout(profile, calibration, {
    exerciseId: pullUpId, performedAt: 0, values: [0, 7], formConfirmed: true,
  }, 100)
  return buildBackup({
    profiles: [profile], calibrations: [calibration], sessions: [session], setLogs: sets,
    readinessChecks: [], scheduleSlots: [], scheduleRevisions: [], timers: [], feedback: [], recommendations: [],
  })
}

test('round trip derives the record from primary attempts, without treating baseline or manual work as XP', async () => {
  const backup = sample()
  const restored = await readBackup(new Blob([JSON.stringify(backup)]))
  expect(restored).toEqual(backup)
  const workouts = restored.sessions.map(session => ({ session, sets: restored.setLogs }))
  expect(campaign(workouts)).toMatchObject({ best: 7, total: 7, totalXp: 0 })
  expect(campaign([...workouts, ...workouts])).toEqual(campaign(workouts))
})

test('size counts UTF-8 bytes before decoding and includes the upper boundary', async () => {
  const body = new Blob([JSON.stringify(sample())])
  for (const delta of [-1, 0, 1]) {
    const file = new Blob([body, ' '.repeat(maxBackupBytes - body.size + delta)])
    expect(file.size).toBe(10_485_760 + delta)
    if (delta > 0) {
      file.arrayBuffer = () => { throw new Error('must not read oversized file') }
      await expect(readBackup(file)).rejects.toThrow('10 МиБ включительно')
    } else await expect(readBackup(file)).resolves.toMatchObject({ schemaVersion: 1 })
  }
  await expect(readBackup(new Blob([new Uint8Array([0xff])]))).rejects.toThrow('JSON')
})

const invalid: Record<string, (backup: Backup) => void> = {
  catalog: b => { b.catalogVersion = 'future' },
  algorithm: b => { b.algorithmVersion = 'future' },
  plan: b => { b.plans[0].mainSets[0]++ },
  duplicate: b => { b.setLogs.push(b.setLogs[0]) },
  ordinal: b => { b.setLogs[1].ordinal = 1 },
  units: b => { b.setLogs[0].actualSeconds = 1 },
  skipped: b => { b.setLogs[0].status = 'skipped' },
  snapshot: b => { b.sessions[0].planSnapshot.calibration.maxReps++ },
  slot: b => { b.sessions[0].slotId = 'missing' },
  calibration: b => { b.profiles[0].currentCalibrationId = 'missing' },
  timezone: b => { b.profiles[0].timezone = 'invalid' },
  pain: b => { b.readinessChecks.push({
    id: 'check', checkedAt: 1, readiness: 'ready', painExerciseIds: [], resolvedPainEventIds: ['missing'],
  }) },
  timer: b => { b.timers.push({ sessionId: b.sessions[0].id, restStartedAt: 0, restEndsAt: 100, extensionSeconds: 0 }) },
  cached: b => { Object.assign(b.sessions[0], { xp: 999 }) },
  owner: b => { Object.assign(b, { workoutOwners: [] }) },
}
test.each(Object.keys(invalid))('rejects invalid %s', key => {
  const backup = structuredClone(sample())
  invalid[key](backup)
  expect(() => validateBackup(backup)).toThrow(BackupError)
})

test('allows deleted test provenance only for historical calibrations and snapshots', () => {
  const backup = sample()
  const historical = { ...backup.calibrations[0], id: crypto.randomUUID(), source: 'test' as const, sourceSessionId: crypto.randomUUID() }
  backup.calibrations.push(historical)
  backup.sessions[0].planSnapshot.calibration = historical
  expect(validateBackup(backup)).toEqual(backup)
  backup.profiles[0].currentCalibrationId = historical.id
  expect(() => validateBackup(buildBackup(backup))).toThrow(BackupError)
})

function openWorkout(template: WorkoutTemplate = 'main') {
  const data = sample()
  const session = data.sessions[0]
  session.mode = template === 'quick' ? 'quick' : 'standard'
  session.planSnapshot = buildInitialSnapshot(data.calibrations[0], {
    kind: 'plan', sets: data.plans[0].mainSets, restSeconds: 120,
  }, session.id, template)
  session.status = 'active'
  session.phase = 'set'
  session.endedAt = null
  session.currentSetId = session.planSnapshot.sets[0].id
  data.setLogs = []
  return data
}

function logAt(data: Backup, index: number, status: 'done' | 'skipped' | 'pending' = 'done') {
  const session = data.sessions[0]
  const { restAfter, ...set } = session.planSnapshot.sets[index]
  const attempted = status === 'done'
  data.setLogs.push({
    ...set, sessionId: session.id, actualReps: attempted ? 0 : null, actualSeconds: null,
    status, attempted, performedAt: attempted ? 100 : null, savedAt: 100, formConfirmed: false,
  })
}

function restingWorkout(now: number) {
  const data = openWorkout('quick')
  const session = data.sessions[0]
  session.phase = 'rest'
  session.currentSetId = session.planSnapshot.sets[1].id
  logAt(data, 0)
  data.timers = [{ sessionId: session.id, restStartedAt: now, restEndsAt: now + 120_000, extensionSeconds: 0 }]
  return data
}

test('validates an active timer and rejects two open sessions even with distinct set IDs', () => {
  const data = restingWorkout(100)
  const session = data.sessions[0]
  expect(validateBackup(data)).toEqual(data)
  const second = structuredClone(session)
  second.id = crypto.randomUUID()
  second.phase = 'set'
  second.planSnapshot.sets.forEach(set => { set.id = crypto.randomUUID() })
  second.currentSetId = second.planSnapshot.sets[0].id
  data.sessions.push(second)
  expect(() => validateBackup(data)).toThrow(BackupError)
})

test('keeps a historical invalidated decision but requires live evidence for the active plan', () => {
  const data = sample()
  const calibration = data.calibrations[0]
  data.recommendations.push({
    id: crypto.randomUUID(), profileId: data.profiles[0].id, calibrationId: calibration.id,
    acceptedAt: 100, dismissedAt: null, basedOnSessionIds: [crypto.randomUUID()],
    action: 'decrease', status: 'invalidated', reasonCode: 'break', reason: 'Перерыв',
    currentSets: [2, 2, 2, 1, 1], nextSets: [2, 2, 2, 1, 1], eligibleAfter: null,
    restSeconds: 120, algorithmVersion: data.algorithmVersion, prescriptionKey: data.plans[0].prescriptionKey,
  })
  expect(validateBackup(data)).toEqual(data)
  data.recommendations[0].status = 'accepted'
  expect(() => validateBackup(buildBackup(data))).toThrow(BackupError)
  data.recommendations[0].basedOnSessionIds = [data.sessions[0].id]
  expect(validateBackup(buildBackup(data)).plans[0].mainSets).toEqual([2, 2, 2, 1, 1])
})

test('export detaches only obsolete pain links and keeps history and resolutions intact', async () => {
  const data = sample()
  const pain = {
    id: crypto.randomUUID(), profileId: data.profiles[0].id, readiness: 'pain' as const,
    checkedAt: 1, painExerciseIds: [pullUpId], resolvedPainEventIds: [],
  }
  const linked = { ...pain, id: crypto.randomUUID(), sessionId: data.sessions[0].id }
  const resolution = {
    id: crypto.randomUUID(), readiness: 'ready' as const, checkedAt: 2,
    painExerciseIds: [], resolvedPainEventIds: [pain.id],
  }
  data.readinessChecks = [{ ...pain, sessionId: crypto.randomUUID() }, linked, resolution]
  const before = structuredClone(data)
  const exported = buildBackup(data)
  expect(data).toEqual(before)
  expect(() => validateBackup(data)).toThrow(BackupError)
  const restored = await readBackup(new Blob([JSON.stringify(exported)]))
  expect(restored).toEqual({ ...before, exportedAt: exported.exportedAt, readinessChecks: [pain, linked, resolution] })
})

function openTest(paused = false) {
  const data = sample()
  const session = data.sessions[0]
  session.mode = 'test'
  session.readinessCheckId = crypto.randomUUID()
  data.readinessChecks.push({
    id: session.readinessCheckId, checkedAt: 0, readiness: 'ready', painExerciseIds: [], resolvedPainEventIds: [],
  })
  session.planSnapshot = testSnapshot(data.calibrations[0], session.id)
  session.phase = 'feedback'
  session.status = paused ? 'paused' : 'active'
  if (paused) session.pauseIntervals = [{ startedAt: 2, endedAt: null }]
  session.endedAt = null
  const { restAfter, ...set } = session.planSnapshot.sets[0]
  data.setLogs = [{
    ...set, sessionId: session.id, actualReps: 3, actualSeconds: null, status: 'done',
    attempted: true, performedAt: 0, savedAt: 1, formConfirmed: true,
  }]
  return data
}

test.each([false, true])('open control results require confirmed positive reps but permit zero (paused=%s)', paused => {
  const data = openTest(paused)
  expect(validateBackup(data)).toEqual(data)
  data.setLogs[0].formConfirmed = false
  expect(() => validateBackup(data)).toThrow(BackupError)
  data.setLogs[0].actualReps = 0
  expect(validateBackup(data)).toEqual(data)
})

test('replacement rejects an invalid open attempt before opening a database transaction', async () => {
  const data = openTest()
  data.setLogs[0].formConfirmed = false
  const repository = new WorkoutRepository()
  const transaction = vi.spyOn(WorkoutDatabase.prototype, 'transaction')
  try {
    await expect(repository.replaceData(data, null)).rejects.toThrow(BackupError)
    expect(transaction).not.toHaveBeenCalled()
  } finally {
    transaction.mockRestore()
    repository.close()
  }
})

test.each(['pending', 'skipped'] as const)('rejects a %s control log at feedback', status => {
  const data = openTest()
  Object.assign(data.setLogs[0], { status, attempted: false, actualReps: null, performedAt: null, formConfirmed: false })
  expect(() => validateBackup(data)).toThrow(BackupError)
})

test('an open test without a result can reach feedback when pain stopped the attempt', () => {
  const data = openTest(true)
  const session = data.sessions[0]
  data.setLogs = []
  expect(() => validateBackup(data)).toThrow(BackupError)
  data.readinessChecks.push({
    id: crypto.randomUUID(), profileId: session.profileId, sessionId: session.id, checkedAt: 2,
    readiness: 'pain', painExerciseIds: [pullUpId], resolvedPainEventIds: [],
  })
  data.feedback.push({
    sessionId: session.id, pain: true, painExerciseIds: [pullUpId], earlyFinishReason: 'pain',
    mainBlockEffort: 'unknown', userNote: '',
  })
  expect(validateBackup(data)).toEqual(data)
})

test('a single control attempt has warmup and set phases but no rest', () => {
  const data = openTest()
  const session = data.sessions[0]
  session.currentSetId = session.planSnapshot.sets[0].id
  data.setLogs = []
  session.phase = 'warmup'
  expect(validateBackup(data)).toEqual(data)
  session.phase = 'set'
  expect(validateBackup(data)).toEqual(data)
  session.phase = 'rest'
  data.timers.push({ sessionId: session.id, restStartedAt: 1, restEndsAt: 2, extensionSeconds: 0 })
  expect(() => validateBackup(data)).toThrow(BackupError)
})

test('repairs an old decision after deleting the first of two control tests only on export', async () => {
  const data = openTest()
  const profile = data.profiles[0]
  const first = data.sessions[0]
  Object.assign(first, { status: 'completed', phase: 'summary', endedAt: 1 })
  data.setLogs[0].actualReps = 8
  const historical = testCalibration(data.setLogs[0], profile.goalReps)
  profile.currentCalibrationId = historical.id
  data.calibrations.push(historical)
  const afterBreak = 14 * 86_400_000
  const { decision } = recommendToday(profile, historical, summarizeReadiness([]), {
    changes: [], history: [{ session: first, sets: data.setLogs }],
  }, afterBreak)!
  expect(decision).toMatchObject({ action: 'decrease', reasonCode: 'break', basedOnSessionIds: [first.id] })
  const accepted = {
    ...decision, id: crypto.randomUUID(), profileId: profile.id, status: 'accepted' as const,
    acceptedAt: afterBreak, dismissedAt: null, currentSets: decision.nextSets!,
  }
  data.recommendations.push(accepted)
  expect(prepareExport(data).backup.plans[0].id).toBe(accepted.id)

  const id = crypto.randomUUID()
  const planSnapshot = testSnapshot(historical, id)
  const second = { ...first, id, planSnapshot, readinessCheckId: null, startedAt: afterBreak,
    endedAt: afterBreak + 1, localDate: '1970-01-15' }
  const attempt = { ...data.setLogs[0], id: planSnapshot.sets[0].id, sessionId: id,
    actualReps: 7, performedAt: afterBreak, savedAt: afterBreak }
  const current = testCalibration(attempt, profile.goalReps)
  data.calibrations.push(current)
  profile.currentCalibrationId = current.id
  data.sessions = [second]
  data.setLogs = [attempt]
  const before = structuredClone(data)
  const { backup, file } = prepareExport(data)
  expect(data).toEqual(before)
  expect(backup.recommendations).toEqual([{ ...accepted, status: 'invalidated' }])
  expect(backup.plans[0].id).toBe(current.id)
  expect(await readBackup(file)).toEqual(backup)
  for (const source of [first.id, crypto.randomUUID()]) {
    const bad = { ...backup, recommendations: [{ ...accepted, basedOnSessionIds: [source] }] }
    await expect(readBackup(new Blob([JSON.stringify(bad)]))).rejects.toThrow(BackupError)
  }
})

test('only a completely empty database round trips without a profile', async () => {
  const empty = buildBackup({
    profiles: [], calibrations: [], sessions: [], setLogs: [], readinessChecks: [],
    timers: [], feedback: [], recommendations: [], scheduleSlots: [], scheduleRevisions: [],
  })
  const { backup, file } = prepareExport(empty)
  expect(await readBackup(file)).toEqual(backup)
  expect(() => prepareExport({ ...empty, sessions: sample().sessions })).toThrow(BackupError)
})

test('checks the serialized snapshot and rejects an invalid restore before download', () => {
  const data = openTest()
  data.profiles[0].preferences.value = Number.NaN
  expect(() => prepareExport(data)).toThrow(BackupError)
  data.profiles[0].preferences.value = 0
  data.sessions[0].revision = Number.MAX_SAFE_INTEGER
  expect(() => prepareExport(data)).toThrow(BackupError)
  expect(exportWarning(data)).toContain('будут потеряны')
})

test.each([-1, 0, 1])('counts UTF-8 bytes after restoring an active test at the limit %+i', async delta => {
  const data = openTest()
  const preferences = data.profiles[0].preferences
  preferences.note = 'Тест 🏋'
  preferences.note += 'x'.repeat(maxBackupBytes + delta - new Blob([JSON.stringify(data)]).size)
  if (delta > 0) {
    expect(() => prepareExport(data)).toThrow('10 МиБ включительно')
    return
  }
  const { file } = prepareExport(data)
  expect(file.size).toBe(maxBackupBytes + delta)
  const imported = await readBackup(file)
  const paused = restoredBackup(imported, Date.parse(imported.exportedAt))
  expect(paused.sessions[0].status).toBe('paused')
  expect(paused.profiles[0].preferences.note).toBe(preferences.note)
  expect(() => prepareExport(paused)).toThrow('10 МиБ включительно')
  expect(exportWarning(paused)).toContain('10 МиБ включительно')
})

test('a pause and frozen timer that bring the serialized file exactly to the limit round trip', async () => {
  const now = Date.now()
  const data = restingWorkout(now)
  data.exportedAt = new Date(now).toISOString()
  data.profiles[0].preferences.note = 'Тест'
  const size = new Blob([JSON.stringify(restoredBackup(data, now))]).size
  data.profiles[0].preferences.note += 'x'.repeat(maxBackupBytes - size)
  const imported = await readBackup(new Blob([JSON.stringify(data)]))
  const paused = restoredBackup(imported, now)
  expect(paused.timers[0].frozenRemainingMs).toBe(120_000)
  const { file } = prepareExport(paused)
  expect(file.size).toBe(maxBackupBytes)
  const again = restoredBackup(await readBackup(file), now + 1000)
  expect(again.sessions).toEqual(paused.sessions)
  expect(again.timers).toEqual(paused.timers)
  expect(again.profiles[0].preferences.note).toBe(data.profiles[0].preferences.note)
})

test.each(['done', 'skipped', 'pending'] as const)('rejects future %s before starting replacement', async status => {
  const repository = new WorkoutRepository()
  const transaction = vi.spyOn(WorkoutDatabase.prototype, 'transaction')
  try {
    for (const template of ['main', 'quick', 'withExtras'] as const) {
      const active = openWorkout(template)
      for (const data of [active, restoredBackup(active, 100)]) {
        logAt(data, template === 'withExtras' ? 6 : 1, status)
        await expect(repository.replaceData(data, data.profiles[0].id)).rejects.toThrow(BackupError)
        expect(transaction).not.toHaveBeenCalled()
      }
    }
  } finally {
    transaction.mockRestore()
    repository.close()
  }
})

test('warmup, current set, rest and feedback require the corresponding prefix in plan order', () => {
  const data = openWorkout('quick')
  const session = data.sessions[0]
  session.phase = 'warmup'
  expect(validateBackup(data)).toEqual(data)
  session.currentSetId = session.planSnapshot.sets[1].id
  expect(() => validateBackup(data)).toThrow(BackupError)
  session.phase = 'set'
  expect(() => validateBackup(data)).toThrow(BackupError)
  logAt(data, 0, 'pending')
  expect(() => validateBackup(data)).toThrow(BackupError)
  data.setLogs = []
  logAt(data, 0)
  expect(validateBackup(data)).toEqual(data)
  session.phase = 'warmup'
  expect(() => validateBackup(data)).toThrow(BackupError)
  session.phase = 'set'
  logAt(data, 1, 'pending')
  expect(validateBackup(data)).toEqual(data)
  session.phase = 'feedback'
  session.currentSetId = null
  expect(() => validateBackup(data)).toThrow(BackupError)
  data.setLogs = []
  logAt(data, 1)
  expect(() => validateBackup(data)).toThrow(BackupError)
  logAt(data, 0)
  expect(validateBackup(data)).toEqual(data)
})

test('a rest needs a completed set with restAfter, including when paused or expired', () => {
  const active = restingWorkout(100)
  const paused = restoredBackup(active, Date.parse(active.exportedAt))
  expect(paused.timers[0].frozenRemainingMs).toBe(0)
  for (const data of [active, paused]) {
    const sets = data.sessions[0].planSnapshot.sets
    sets[0].restAfter = false
    expect(() => validateBackup(data)).toThrow(BackupError)
    sets[0].restAfter = true
    data.setLogs = []
    logAt(data, 0, 'skipped')
    expect(() => validateBackup(data)).toThrow(BackupError)
    data.setLogs = []
    data.sessions[0].currentSetId = sets[0].id
    expect(() => validateBackup(data)).toThrow(BackupError)
  }
})

test('pain can bypass sets during rest and an optional skip advances beyond the gap after resolution', async () => {
  const data = openWorkout('withExtras')
  const session = data.sessions[0]
  const { sets } = session.planSnapshot
  logAt(data, 0)
  session.phase = 'rest'
  session.currentSetId = sets[5].id
  data.timers = [{ sessionId: session.id, restStartedAt: 100, restEndsAt: 120100, extensionSeconds: 0 }]
  const pain = {
    id: crypto.randomUUID(), sessionId: session.id, checkedAt: 101, readiness: 'pain' as const,
    painExerciseIds: [pullUpId], resolvedPainEventIds: [],
  }
  data.feedback.push({
    sessionId: session.id, pain: true, painExerciseIds: [pullUpId], mainBlockEffort: 'unknown',
    earlyFinishReason: 'pain', userNote: '',
  })
  expect(() => validateBackup(data)).toThrow(BackupError)
  data.readinessChecks.push(pain)
  const paused = restoredBackup(data, 102)
  const exported = prepareExport(paused)
  expect(await readBackup(exported.file)).toEqual(exported.backup)
  data.readinessChecks.push({
    id: crypto.randomUUID(), checkedAt: 100, readiness: 'ready', painExerciseIds: [], resolvedPainEventIds: [pain.id],
  })
  data.timers = []
  session.phase = 'set'
  session.currentSetId = sets[6].id
  logAt(data, 5, 'skipped')
  expect(validateBackup(data)).toEqual(data)
  logAt(data, 3)
  expect(() => validateBackup(data)).toThrow(BackupError)
})

test.each([-1, 0])('explicit pain resolution survives export and restore at offset %i ms', async offset => {
  const data = sample()
  const pain = {
    id: crypto.randomUUID(), checkedAt: 100, readiness: 'pain' as const,
    painExerciseIds: [pullUpId], resolvedPainEventIds: [],
  }
  const resolution: Backup['readinessChecks'][number] = {
    id: crypto.randomUUID(), checkedAt: 100 + offset, readiness: 'ready' as const,
    painExerciseIds: [], resolvedPainEventIds: [pain.id],
  }
  const other = { ...pain, id: crypto.randomUUID() }
  data.readinessChecks = [resolution, other, pain]
  const before = structuredClone(data.readinessChecks)
  const restored = restoredBackup(await readBackup(prepareExport(data).file), 200)
  expect(restored.readinessChecks).toEqual(before)
  expect(summarizeReadiness(restored.readinessChecks).restrictions).toEqual([other])
  for (const id of ['missing', resolution.id]) {
    resolution.resolvedPainEventIds = [id]
    expect(() => validateBackup(data)).toThrow(BackupError)
  }
  resolution.resolvedPainEventIds = [pain.id]
  pain.painExerciseIds = []
  expect(() => validateBackup(data)).toThrow(BackupError)
})

test('a pause during warmup preserves the draft and only bypasses exercises confirmed in that workout', () => {
  const data = restoredBackup(openWorkout('withExtras'), 100)
  const session = data.sessions[0]
  session.phase = 'warmup'
  const event: Backup['readinessChecks'][number] = {
    id: crypto.randomUUID(), sessionId: session.id, checkedAt: 100, readiness: 'pain',
    painExerciseIds: [], draftPainExerciseIds: [pullUpId], resolvedPainEventIds: [],
  }
  data.readinessChecks.push(event)
  data.feedback.push({
    sessionId: session.id, pain: true, painExerciseIds: [], mainBlockEffort: 'unknown',
    earlyFinishReason: null, userNote: '',
  })
  expect(validateBackup(data)).toEqual(data)
  session.currentSetId = session.planSnapshot.sets[5].id
  expect(() => validateBackup(data)).toThrow(BackupError)
  data.readinessChecks = [{ ...event, draftPainExerciseIds: undefined, painExerciseIds: [pullUpId] }]
  data.feedback[0].painExerciseIds = [pullUpId]
  expect(validateBackup(data)).toEqual(data)
  session.currentSetId = session.planSnapshot.sets[0].id
  expect(() => validateBackup(data)).toThrow(BackupError)
  data.feedback = []
  data.readinessChecks = [{ ...event, sessionId: undefined, draftPainExerciseIds: undefined,
    painExerciseIds: [session.planSnapshot.sets[5].exerciseId] }]
  expect(() => validateBackup(data)).toThrow(BackupError)
})

function scheduledWorkout() {
  const data = openWorkout()
  const scheduleId = data.profiles[0].id
  const scheduleRevisionId = crypto.randomUUID()
  data.scheduleRevisions.push({
    id: scheduleRevisionId, scheduleId, weekdays: [1, 4], localTime: ['10:00', '12:00'],
    timezone: 'UTC', effectiveFrom: 0, revision: 1, through: '1970-01-05',
  })
  data.scheduleSlots.push({
    id: crypto.randomUUID(), scheduleId, scheduleRevisionId, timezone: 'UTC', plannedAt: 46_800_000,
    originalLocalDate: '1970-01-01', movedFrom: 43_200_000, movedFromTimezone: 'UTC',
    status: 'planned', linkedSessionId: null,
  })
  return data
}

async function rejectBeforeWrite(data: Backup) {
  const repository = new WorkoutRepository()
  const transaction = vi.spyOn(WorkoutDatabase.prototype, 'transaction')
  try {
    await expect(readBackup(new Blob([JSON.stringify(data)]))).rejects.toThrow(BackupError)
    expect(() => prepareExport(data)).toThrow(BackupError)
    await expect(repository.replaceData(data, data.profiles[0].id)).rejects.toThrow(BackupError)
    expect(transaction).not.toHaveBeenCalled()
  } finally {
    transaction.mockRestore()
    repository.close()
  }
}

test('checks every stored time zone without normalizing the input', async () => {
  const valid = scheduledWorkout()
  expect(await readBackup(prepareExport(valid).file)).toMatchObject({ scheduleSlots: valid.scheduleSlots })
  for (const zone of [' UTC ', 'UTC\n', '\u00a0Europe/Moscow', 'Unknown/Zone']) {
    for (const change of [
      (b: Backup) => { b.scheduleSlots[0].timezone = zone },
      (b: Backup) => { b.scheduleSlots[0].movedFromTimezone = zone },
      (b: Backup) => { b.sessions[0].timezoneAtStart = zone },
      (b: Backup) => { b.profiles[0].timezone = b.scheduleRevisions[0].timezone = zone },
      (b: Backup) => {
        b.scheduleRevisions.push({ ...b.scheduleRevisions[0], id: crypto.randomUUID(), revision: 2 })
        b.scheduleRevisions[0].timezone = zone
      },
    ]) {
      const bad = structuredClone(valid)
      change(bad)
      await rejectBeforeWrite(bad)
    }
  }
})

const timedExercise = {
  exerciseId: 'dead_hang_two_hands', movementStandardId: 'dead_hang_two_hands.v1',
  trackingUnit: 'seconds', targetReps: null, targetSeconds: 30,
}

test('rejects a timed substitution before, at and after the cursor, including matching logs', async () => {
  for (const position of [0, 5, 6, 9]) {
    const data = openWorkout('withExtras')
    const session = data.sessions[0]
    for (let i = 0; i < position; i++) logAt(data, i)
    session.currentSetId = session.planSnapshot.sets[position]?.id ?? null
    if (position === 9) session.phase = 'feedback'
    const paused = restoredBackup(await readBackup(prepareExport(data).file), 100)
    for (const copy of [data, paused]) {
      Object.assign(copy.sessions[0].planSnapshot.sets[5], timedExercise)
      if (position > 5) Object.assign(copy.setLogs[5], timedExercise, { actualReps: null, actualSeconds: 6 })
      await rejectBeforeWrite(copy)
    }
  }
})

test('only complete templates can resume, including future targets, rest and exercise order', async () => {
  const changes: Array<(plan: Backup['sessions'][number]['planSnapshot']) => void> = [
    p => { p.sets.pop() },
    p => { p.sets[8].targetReps = null },
    p => { p.sets[5].targetReps = 7 },
    p => { p.sets[6].ordinal = 70 },
    p => { p.sets[7].movementStandardId += '.old' },
    p => { p.sets[8].restAfter = true },
    p => { p.sets[2].restAfter = false },
    p => { p.sets.reverse() },
    p => { Object.assign(p.sets[5], p.sets[7], { id: p.sets[5].id, ordinal: 6 }) },
    p => { p.catalogVersion = 'unknown' },
    p => { p.algorithmVersion = 'unknown' },
    p => {
      p.mainSets[1] = p.sets[1].targetReps = 3
      p.prescriptionKey = JSON.stringify([pullUpId, p.algorithmVersion, p.calibration.id, p.mainSets, p.restSeconds])
    },
  ]
  for (const change of changes) {
    const data = openWorkout('withExtras')
    change(data.sessions[0].planSnapshot)
    await rejectBeforeWrite(data)
  }
  const quick = openWorkout('quick')
  quick.sessions[0].planSnapshot.sets.push(openWorkout('withExtras').sessions[0].planSnapshot.sets[5])
  await rejectBeforeWrite(quick)
  const control = openTest()
  control.sessions[0].planSnapshot.restSeconds = 120
  await rejectBeforeWrite(control)
  const active = openWorkout('withExtras')
  for (let i = 0; i < 6; i++) logAt(active, i)
  active.sessions[0].currentSetId = active.sessions[0].planSnapshot.sets[6].id
  active.setLogs[5].formConfirmed = true
  await rejectBeforeWrite(active)
  active.setLogs[5].formConfirmed = false
  active.setLogs[5].targetReps = 8
  await rejectBeforeWrite(active)
  active.setLogs[5].targetReps = 6
  active.setLogs.shift()
  logAt(active, 0, 'skipped')
  await rejectBeforeWrite(active)
})

test('manual seconds round trip even after changing exercise and set count, but cannot open in the repetitions form', async () => {
  for (const edit of [false, true]) {
    const data = sample()
    const { session, sets } = manualWorkout(data.profiles[0], data.calibrations[0], {
      exerciseId: timedExercise.exerciseId, values: [35], performedAt: 1, formConfirmed: false,
    }, 100, edit ? data.sessions[0] : undefined)
    data.sessions = [session]
    data.setLogs = sets
    const copy = restoredBackup(await readBackup(prepareExport(data).file), 101)
    expect(copy.sessions).toEqual([session])
    expect(copy.setLogs).toEqual(sets)
    expect(copy.setLogs[0]).toMatchObject({ actualSeconds: 35, actualReps: null })
    Object.assign(session, { status: 'active', phase: 'set', currentSetId: session.planSnapshot.sets[0].id, endedAt: null })
    data.setLogs = []
    await rejectBeforeWrite(data)
  }
})
