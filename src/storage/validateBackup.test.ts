import { expect, test } from 'vitest'
import { campaign } from '../workout/campaign'
import { manualWorkout } from '../workout/history'
import { createInitialProfile, pullUpId } from '../workout/stageA'
import { buildBackup } from './backup'
import { BackupError, maxBackupBytes, readBackup, validateBackup, type Backup } from './validateBackup'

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
