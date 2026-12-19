import manifest from '../../package.json' with { type: 'json' }
import { catalogVersion, getCatalog } from '../catalog'
import { BackupError, buildPlans, checkSize, restoredBackup, validateBackup, type Backup } from './validateBackup'
import { algorithmVersion } from '../workout/stageA'
import type { WorkoutRepository } from './workoutRepository'

export async function exportBackup(repository: Pick<WorkoutRepository, 'readBackupData'>) {
  const data = await repository.readBackupData()
  return prepareExport(data).backup
}

export function buildBackup(data: Awaited<ReturnType<WorkoutRepository['readBackupData']>>) {
  // Older versions kept the optional workout link after deletion. Repair only the exported copy.
  const sessionIds = new Set(data.sessions.map(session => session.id))
  const readinessChecks: typeof data.readinessChecks = data.readinessChecks.map(check => {
    if (check.readiness !== 'pain' || !check.sessionId || sessionIds.has(check.sessionId)) return check
    const { sessionId, ...event } = check
    return event
  })
  // Old clients invalidated only the current calibration when deleting a test.
  const recommendations: typeof data.recommendations = data.recommendations.map(change => {
    if (change.status === 'invalidated' || change.basedOnSessionIds.every(id => sessionIds.has(id))) return change
    const profile = data.profiles.find(item => item.id === change.profileId)
    if (!profile || profile.currentCalibrationId === change.calibrationId) return change
    return { ...change, status: 'invalidated' }
  })
  const plans = buildPlans({ ...data, recommendations })
  return {
    ...data,
    readinessChecks,
    recommendations,
    schemaVersion: 1,
    appVersion: manifest.version,
    catalogVersion,
    algorithmVersion,
    exportedAt: new Date().toISOString(),
    catalog: getCatalog(catalogVersion),
    plans,
  }
}

export function prepareExport(data: Parameters<typeof buildBackup>[0]) {
  const text = JSON.stringify(buildBackup(data))
  const file = new Blob([text], { type: 'application/json' })
  checkSize(file)
  const backup = validateBackup(JSON.parse(text))
  restoredBackup(backup, Date.now())
  return { backup, file }
}

export function exportWarning(data: Parameters<typeof buildBackup>[0]) {
  try {
    prepareExport(data)
    return ''
  } catch (error) {
    return 'Нельзя создать восстанавливаемую копию текущих данных. ' +
      (error instanceof BackupError ? error.message : 'Проверьте данные на устройстве.') +
      ' Если продолжить, текущие данные будут потеряны.'
  }
}

export function downloadBackup({ backup, file }: { backup: Backup; file: Blob }) {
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
