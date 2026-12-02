import type { Calibration, PlanSnapshot, Profile } from '../storage/workoutRepository'

export const approvedPlan = {
  maxReps: 3,
  goalReps: 10,
  equipment: 'pull-up-bar',
  setCount: 5,
  repsPerSet: 1,
  restSeconds: 120,
} as const

const movementStandardId = 'pull-up-standard'
const catalogVersion = 'gymbro-warmup-1'
const warmupTitle = 'Разминка плеч и кистей перед подтягиваниями'

// Published catalog versions retain their original cards. Source: docs/domain-and-warmup.md.
const warmupCatalogs: Readonly<Record<string, {
  readonly approvedTitle: string
  readonly cards: readonly Readonly<{ title: string; instruction: string }>[]
}>> = Object.freeze({
  [catalogVersion]: Object.freeze({
    approvedTitle: warmupTitle,
    cards: Object.freeze([Object.freeze({
      title: warmupTitle,
      instruction: 'Встаньте прямо и опустите руки. Сделайте пять плавных кругов плечами вперёд и пять назад. Затем согните руки в локтях и сделайте по пять плавных кругов кистями в каждую сторону.',
    })]),
  }),
})

export function resolveWarmup(version: string) {
  if (!Object.hasOwn(warmupCatalogs, version)) return undefined
  const { approvedTitle, cards } = warmupCatalogs[version]
  return cards.find(({ title }) => title === approvedTitle)
}

export function supportsApprovedPlan(profile: Profile, calibration: Calibration | undefined): calibration is Calibration {
  return calibration?.maxReps === approvedPlan.maxReps && calibration.movementStandardId === movementStandardId &&
    profile.goalReps === approvedPlan.goalReps && profile.equipment.includes(approvedPlan.equipment)
}

export function createApprovedProfile(now: number, timezone: string): { profile: Profile; calibration: Calibration } {
  const calibration: Calibration = {
    id: crypto.randomUUID(),
    source: 'initial',
    maxReps: approvedPlan.maxReps,
    movementStandardId,
    recordedAt: now,
    sourceSessionId: null,
  }
  const profile: Profile = {
    id: crypto.randomUUID(),
    name: 'Локальный профиль',
    timezone,
    equipment: [approvedPlan.equipment],
    capabilities: [],
    goalReps: approvedPlan.goalReps,
    initialBaseline: calibration.maxReps,
    currentCalibrationId: calibration.id,
    preferences: {},
  }
  return { profile, calibration }
}

export function buildApprovedSnapshot(calibration: Calibration, sessionId: string): PlanSnapshot {
  const mainSets = Array.from({ length: approvedPlan.setCount }, () => approvedPlan.repsPerSet)
  return {
    catalogVersion,
    algorithmVersion: 'stage-a-1',
    prescriptionKey: 'pull-up-5x1',
    calibration: { ...calibration },
    mainSets,
    restSeconds: approvedPlan.restSeconds,
    sets: mainSets.map((targetReps, index) => ({
      id: `${sessionId}:${index + 1}`,
      exerciseId: 'pull-up',
      movementStandardId,
      ordinal: index + 1,
      trackingUnit: 'reps',
      targetReps,
      targetSeconds: null,
      restAfter: index < mainSets.length - 1,
    })),
  }
}

export function workoutLocalDate(now: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now)
  const { year, month, day } = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return `${year}-${month}-${day}`
}
