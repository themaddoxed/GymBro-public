import { pilotCatalogVersion } from '../catalog'
import type { Calibration, PlanSnapshot, Profile } from '../storage/workoutRepository'

const pullUpBar = 'pull-up-bar'
const movementStandardId = 'pull-up-standard'
const minutesPerDay = 24 * 60
const minutesPerWeek = 7 * minutesPerDay

export const approvedPlan = {
  maxReps: 3,
  goalReps: 10,
  equipment: pullUpBar,
  setCount: 5,
  repsPerSet: 1,
  restSeconds: 120,
} as const

export const equipmentOptions = [
  { value: pullUpBar, name: 'Турник', label: 'Турник рассчитан на нагрузку в висе', capability: 'Перекладина допускает вертикальную нагрузку в висе' },
  { value: 'separate-parallel-bars', name: 'Отдельные брусья', label: 'Отдельные брусья устойчивы при вертикальном упоре', capability: 'Обе стойки устойчивы при вертикальном упоре' },
] as const

export const weekdayOptions = [
  { value: 1, label: 'Пн' }, { value: 2, label: 'Вт' }, { value: 3, label: 'Ср' },
  { value: 4, label: 'Чт' }, { value: 5, label: 'Пт' }, { value: 6, label: 'Сб' }, { value: 7, label: 'Вс' },
] as const

type ScheduleSlot = { weekday: number; time: string }

type InitialProfileInput = {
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
    sets: Array.from({ length: approvedPlan.setCount }, () => Math.floor(maxReps / 2)),
    restSeconds: approvedPlan.restSeconds,
  } as const
}

function checkSchedule(schedule: readonly ScheduleSlot[]) {
  if (schedule.length !== 2 && schedule.length !== 3) throw new RangeError('Выберите два или три занятия в неделю')
  const minutes = schedule.map(({ weekday, time }) => {
    if (!weekdayOptions.some(({ value }) => value === weekday) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      throw new RangeError('Укажите день недели и время занятия')
    }
    const [hour, minute] = time.split(':').map(Number)
    return (weekday - 1) * minutesPerDay + hour * 60 + minute
  }).sort((a, b) => a - b)
  if (new Set(minutes).size !== schedule.length) throw new RangeError('Занятия должны начинаться в разное время')
  return minutes.some((start, index) => {
    const next = index === minutes.length - 1 ? minutes[0] + minutesPerWeek : minutes[index + 1]
    return next - start < 2 * minutesPerDay
  })
}

export function createInitialProfile(input: InitialProfileInput, now: number) {
  const name = input.name.trim()
  if (!name) throw new RangeError('Укажите имя профиля')
  new Intl.DateTimeFormat('ru', { timeZone: input.timezone })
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
  const records = createProfileRecords({ ...input, name, equipment, capabilities }, now, { initialSchedule: JSON.stringify(input.schedule) })
  return { ...records, initialPlan, scheduleConflict }
}

function createProfileRecords(input: Omit<InitialProfileInput, 'schedule'>, now: number, preferences: Profile['preferences'] = {}) {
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
    name: input.name,
    timezone: input.timezone,
    equipment: [...input.equipment],
    capabilities: [...input.capabilities],
    goalReps: input.goalReps,
    initialBaseline: calibration.maxReps,
    currentCalibrationId: calibration.id,
    preferences,
  }
  return { profile, calibration }
}

export function createApprovedProfile(now: number, timezone: string) {
  return createProfileRecords({
    name: 'Локальный профиль', timezone, maxReps: approvedPlan.maxReps, goalReps: approvedPlan.goalReps,
    equipment: [approvedPlan.equipment], capabilities: [],
  }, now)
}

export function supportsApprovedPlan(profile: Profile, calibration: Calibration | undefined): calibration is Calibration {
  // The pilot screen still shows fixed targets. Keep its start gate aligned with the visible plan.
  return calibration?.maxReps === approvedPlan.maxReps && calibration.movementStandardId === movementStandardId &&
    profile.goalReps === approvedPlan.goalReps && profile.equipment.includes(approvedPlan.equipment)
}

export function buildApprovedSnapshot(calibration: Calibration, sessionId: string): PlanSnapshot {
  const mainSets = Array.from({ length: approvedPlan.setCount }, () => approvedPlan.repsPerSet)
  return {
    catalogVersion: pilotCatalogVersion,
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
