import { expect, test, vi } from 'vitest'
import { campaign } from '../workout/campaign'
import { summarizeReadiness } from '../workout/readiness'
import { recommendToday } from '../workout/recommendation'
import { testCalibration, testSnapshot } from '../workout/controlTest'
import { manualWorkout } from '../workout/history'
import { createInitialProfile, pullUpId } from '../workout/stageA'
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

test('validates an active timer and rejects two open sessions even with distinct set IDs', () => {
  const data = sample()
  const session = data.sessions[0]
  session.status = 'active'
  session.phase = 'rest'
  session.endedAt = null
  session.currentSetId = session.planSnapshot.sets[1].id
  data.setLogs = data.setLogs.slice(0, 1)
  data.timers = [{ sessionId: session.id, restStartedAt: 100, restEndsAt: 120100, extensionSeconds: 0 }]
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
  const data = sample()
  const session = data.sessions[0]
  Object.assign(session, { status: 'active', phase: 'rest', endedAt: null, currentSetId: session.planSnapshot.sets[1].id })
  data.setLogs = data.setLogs.slice(0, 1)
  const now = Date.parse(data.exportedAt)
  data.timers = [{ sessionId: session.id, restStartedAt: now, restEndsAt: now + 120_000, extensionSeconds: 0 }]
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
