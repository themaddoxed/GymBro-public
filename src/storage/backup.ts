import manifest from '../../package.json' with { type: 'json' }
import { catalogVersion, getCatalog } from '../catalog'
import { currentPlan } from '../workout/recommendation'
import { algorithmVersion, buildInitialSnapshot, optionalBlock } from '../workout/stageA'
import type { WorkoutRepository } from './workoutRepository'

export async function exportBackup(repository: Pick<WorkoutRepository, 'readBackupData'>) {
  const data = await repository.readBackupData()
  return buildBackup(data)
}

export function buildBackup(data: Awaited<ReturnType<WorkoutRepository['readBackupData']>>) {
  // Older versions kept the optional workout link after deletion. Repair only the exported copy.
  const sessionIds = new Set(data.sessions.map(session => session.id))
  const readinessChecks: typeof data.readinessChecks = data.readinessChecks.map(check => {
    if (check.readiness !== 'pain' || !check.sessionId || sessionIds.has(check.sessionId)) return check
    const { sessionId, ...event } = check
    return event
  })
  // Keep the prescription even when no session has used the latest plan yet.
  const plans = data.profiles.flatMap(profile => {
    const calibration = data.calibrations.find(item => item.id === profile.currentCalibrationId)
    if (!calibration) throw new Error('Не найдена действующая калибровка')
    const changes = data.recommendations.filter(item => item.profileId === profile.id)
    const active = currentPlan(profile, calibration, { changes, history: [] })
    if (!active) return []
    const { prescriptionKey, mainSets, restSeconds } = buildInitialSnapshot(calibration, active.current, profile.id, 'main')
    return [{
      // Plans are derived. Use the record that established this revision as its stable identity.
      id: active.latest?.id ?? calibration.id,
      profileId: profile.id, calibrationId: calibration.id, algorithmVersion,
      prescriptionKey, mainSets, restSeconds, reasonCode: active.latest?.reasonCode ?? null,
      optionalBlocks: optionalBlock.map(({ exercise, count, reps }) => ({ exerciseId: exercise.id, count, reps })),
    }]
  })
  return {
    ...data,
    readinessChecks,
    schemaVersion: 1,
    appVersion: manifest.version,
    catalogVersion,
    algorithmVersion,
    exportedAt: new Date().toISOString(),
    catalog: getCatalog(catalogVersion),
    plans,
  }
}

export function downloadBackup(backup: Awaited<ReturnType<typeof exportBackup>>) {
  const file = new Blob([JSON.stringify(backup)], { type: 'application/json' })
  const link = document.createElement('a')
  link.download = `gymbro-${backup.exportedAt.replaceAll(':', '-')}.json`
  link.href = URL.createObjectURL(file)
  try {
    link.click()
  } finally {
    // Let the browser consume the download before releasing the Blob.
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
  }
}
