import type { Calibration, Profile } from '../storage/workoutRepository'
import { recommendNextPlan, type Decision, type ProgressionInput } from './progression'
import { algorithmVersion, buildInitialSnapshot, getProfilePlan } from './stageA'
import type { ReadinessState } from './readiness'

export type PlanChange = Decision & {
  id: string
  profileId: string
  status: 'accepted' | 'dismissed' | 'invalidated'
  acceptedAt: number | null
  dismissedAt: number | null
  currentSets: number[]
}

export type Program = {
  history: ProgressionInput['history']
  changes: PlanChange[]
}

export function currentPlan(profile: Profile, calibration: Calibration, program: Program) {
  const initial = getProfilePlan(profile, calibration)
  if (initial?.kind !== 'plan') return
  const latest = program.changes.filter(change =>
    change.status !== 'invalidated' && change.calibrationId === calibration.id && change.algorithmVersion === algorithmVersion)
    .sort((a, b) => (b.acceptedAt ?? b.dismissedAt!) - (a.acceptedAt ?? a.dismissedAt!))[0]
  const current = latest ? { ...initial, sets: latest.currentSets } : initial
  return { current, latest }
}

export function recommendToday(
  profile: Profile, calibration: Calibration, readiness: ReadinessState, program: Program, now: number,
) {
  const active = currentPlan(profile, calibration, program)
  if (!active) return
  const { current, latest } = active
  const plan = buildInitialSnapshot(calibration, current, 'preview', 'main')
  const decision = recommendNextPlan({
    history: program.history, calibration, goalReps: profile.goalReps, readiness, plan,
    resetAt: latest?.acceptedAt ?? latest?.dismissedAt ?? undefined,
  }, now)
  return { current, decision }
}
