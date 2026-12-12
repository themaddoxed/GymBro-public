import { pilotCatalogVersion } from '../catalog'
import type { Calibration, PlanSnapshot, Profile } from '../storage/workoutRepository'

const pullUpBar = 'pull-up-bar'
const exerciseId = 'pull-up'
const movementStandardId = 'pull-up-standard'
const algorithmVersion = 'stage-a-1'
const minutesPerDay = 24 * 60
const minutesPerWeek = 7 * minutesPerDay

export const equipmentOptions = [
  { value: pullUpBar, name: 'Турник', label: 'Турник рассчитан на нагрузку в висе', capability: 'Перекладина допускает вертикальную нагрузку в висе' },
  { value: 'separate-parallel-bars', name: 'Отдельные брусья', label: 'Отдельные брусья устойчивы при вертикальном упоре', capability: 'Обе стойки устойчивы при вертикальном упоре' },
] as const

export const weekdayOptions = [
  { value: 1, label: 'Пн' }, { value: 2, label: 'Вт' }, { value: 3, label: 'Ср' },
  { value: 4, label: 'Чт' }, { value: 5, label: 'Пт' }, { value: 6, label: 'Сб' }, { value: 7, label: 'Вс' },
] as const

export type ScheduleSlot = { weekday: number; time: string }

export type InitialProfileInput = {
  name: string
  timezone: string
  maxReps: number
  goalReps: number
  equipment: readonly string[]
  capabilities: readonly string[]
  schedule: readonly ScheduleSlot[]
}

export function getInitialPlan(maxReps: number, goalReps: number) {
  if (!Number.isSafeInteger(maxReps) || maxReps < 0) throw new RangeError('Максимум должен быть целым числом от нуля')
  if (!Number.isSafeInteger(goalReps) || goalReps < 1) throw new RangeError('Цель должна быть положительным целым числом')
  if (maxReps >= goalReps) return { kind: 'goal_complete', sets: null } as const
  if (maxReps < 2 || maxReps > 9) return { kind: 'manual', sets: null } as const
  return {
    kind: 'plan',
    sets: Array.from({ length: 5 }, () => Math.floor(maxReps / 2)),
    restSeconds: 120,
  } as const
}

export function checkSchedule(schedule: readonly ScheduleSlot[]) {
  if (schedule.length !== 2 && schedule.length !== 3) throw new RangeError('Выберите два или три занятия в неделю')
  const minutes = schedule.map(({ weekday, time }) => {
    if (!weekdayOptions.some(({ value }) => value === weekday)) throw new RangeError('Укажите день недели')
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new RangeError('Укажите время в формате ЧЧ:ММ')
    const [hour, minute] = time.split(':').map(Number)
    return (weekday - 1) * minutesPerDay + hour * 60 + minute
  }).sort((a, b) => a - b)
  if (new Set(schedule.map(({ weekday }) => weekday)).size !== schedule.length) {
    throw new RangeError('Выберите разные дни недели для занятий')
  }
  return minutes.some((start, index) => {
    const next = index === minutes.length - 1 ? minutes[0] + minutesPerWeek : minutes[index + 1]
    return next - start < 2 * minutesPerDay
  })
}

export function createInitialProfile(input: InitialProfileInput, now: number) {
  const name = input.name.trim()
  if (!name) throw new RangeError('Укажите имя профиля')
  const timezone = input.timezone.trim()
  try {
    new Intl.DateTimeFormat('ru', { timeZone: timezone })
  } catch {
    throw new RangeError('Укажите действительный часовой пояс, например Europe/Moscow')
  }
  const initialPlan = getInitialPlan(input.maxReps, input.goalReps)
  const scheduleConflict = checkSchedule(input.schedule)
  const equipment = [...new Set(input.equipment)]
  const capabilities = [...new Set(input.capabilities)]
  if (equipment.some(item => !equipmentOptions.some(option => option.value === item))) {
    throw new RangeError('В списке есть неизвестное оборудование')
  }
  if (capabilities.some(item => !equipmentOptions.some(option => equipment.includes(option.value) && option.capability === item))) {
    throw new RangeError('Укажите оборудование для каждой подтверждённой возможности')
  }
  const calibration: Calibration = {
    id: crypto.randomUUID(),
    source: 'initial',
    maxReps: input.maxReps,
    movementStandardId,
    recordedAt: now,
    sourceSessionId: null,
  }
  const profile: Profile = {
    id: crypto.randomUUID(),
    name,
    timezone,
    equipment,
    capabilities,
    goalReps: input.goalReps,
    initialBaseline: calibration.maxReps,
    currentCalibrationId: calibration.id,
    preferences: { initialSchedule: JSON.stringify(input.schedule) },
  }
  return { profile, calibration, initialPlan, scheduleConflict }
}

export function readInitialSchedule(profile: Profile): ScheduleSlot[] {
  const stored = profile.preferences.initialSchedule
  if (typeof stored !== 'string') return []
  try {
    const schedule: ScheduleSlot[] = JSON.parse(stored)
    checkSchedule(schedule)
    return schedule
  } catch {
    return []
  }
}

export function supportsPullUps(profile: Profile): boolean {
  if (!profile.equipment.includes(pullUpBar)) return false
  // The first pilot recorded the bar itself as confirmation before capabilities were editable.
  return profile.preferences.initialSchedule === undefined || profile.capabilities.includes(equipmentOptions[0].capability)
}

export function getProfilePlan(profile: Profile, calibration: Calibration | undefined) {
  if (calibration?.movementStandardId !== movementStandardId) return undefined
  return getInitialPlan(calibration.maxReps, profile.goalReps)
}

type InitialPlan = Extract<ReturnType<typeof getInitialPlan>, { kind: 'plan' }>

export function buildInitialSnapshot(calibration: Calibration, plan: InitialPlan, sessionId: string): PlanSnapshot {
  const mainSets = [...plan.sets]
  return {
    catalogVersion: pilotCatalogVersion,
    algorithmVersion,
    prescriptionKey: JSON.stringify([exerciseId, algorithmVersion, calibration.id, mainSets, plan.restSeconds]),
    calibration: { ...calibration },
    mainSets,
    restSeconds: plan.restSeconds,
    sets: mainSets.map((targetReps, index) => ({
      id: `${sessionId}:${index + 1}`,
      exerciseId,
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
