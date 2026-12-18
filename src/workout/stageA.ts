import { exercises, pilotCatalogVersion } from '../catalog'
import type { Calibration, PlanSnapshot, Profile } from '../storage/workoutRepository'

const pullUpBar = 'pull-up-bar'
export const pullUpId = 'pull-up'
export const movementStandardId = 'pull-up-standard'
export const algorithmVersion = 'stage-a-1'
const minuteMs = 60_000
const dayMs = 24 * 60 * minuteMs
const weekMs = 7 * dayMs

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

function scheduleOffsets(schedule: readonly ScheduleSlot[]) {
  if (schedule.length !== 2 && schedule.length !== 3) throw new RangeError('Выберите два или три занятия в неделю')
  const offsets = schedule.map(({ weekday, time }) => {
    if (!weekdayOptions.some(({ value }) => value === weekday)) throw new RangeError('Укажите день недели')
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new RangeError('Укажите время в формате ЧЧ:ММ')
    const [hour, minute] = time.split(':').map(Number)
    return (weekday - 1) * dayMs + (hour * 60 + minute) * minuteMs
  })
  if (new Set(offsets).size !== schedule.length) {
    throw new RangeError('Для каждого занятия укажите своё сочетание дня и времени')
  }
  return offsets
}

export function scheduleFormatter(timezone: string) {
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone.trim(), calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    if (!/^[+-]/.test(formatter.resolvedOptions().timeZone)) return formatter
  } catch {
    // Unknown time zone identifier.
  }
  throw new RangeError('Укажите действительный часовой пояс, например Europe/Moscow или UTC')
}

// Use a UTC timestamp as a sortable representation of local date and time fields.
export function localClock(formatter: Intl.DateTimeFormat, instant: number) {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]))
  const { year, month, day, hour, minute, second } = parts
  return Date.UTC(year, month - 1, day, hour, minute, second)
}

export function toInstant(formatter: Intl.DateTimeFormat, clock: number) {
  const candidates = [-dayMs, dayMs].map((shift) => {
    const sample = clock + shift
    const offset = localClock(formatter, sample) - sample
    return clock - offset
  }).sort((a, b) => a - b)
  // For a repeated time use the earlier instant. For a skipped time move forward by the gap.
  return candidates.find((candidate) => localClock(formatter, candidate) === clock) ?? candidates[1]
}

export function nextTrainingSlot(profile: Profile, now: number, eligibleAfter: number | null) {
  const schedule = readInitialSchedule(profile)
  if (!schedule.length) return
  const formatter = scheduleFormatter(profile.timezone)
  const day = new Date(localClock(formatter, Math.max(now, eligibleAfter ?? now)))
  const midnight = day.setUTCHours(0, 0, 0, 0)
  const monday = midnight - ((day.getUTCDay() + 6) % 7) * dayMs
  const clocks = scheduleOffsets(schedule).map(offset => monday + offset)
  const plannedAt = toInstant(formatter, Math.min(...clocks.map(clock => clock < midnight ? clock + weekMs : clock)))
  return { plannedAt, suggestedAt: Math.max(plannedAt, eligibleAfter ?? plannedAt) }
}

export function checkSchedule(schedule: readonly ScheduleSlot[], timezone: string, now: number) {
  const formatter = scheduleFormatter(timezone)
  const offsets = scheduleOffsets(schedule)
  const today = new Date(localClock(formatter, now))
  const midnight = today.setUTCHours(0, 0, 0, 0)
  const monday = midnight - ((today.getUTCDay() + 6) % 7) * dayMs
  // Look ahead through one complete weekly cycle of future slots, including the closing interval.
  const upcoming = [0, weekMs, 2 * weekMs].flatMap((week) =>
    offsets.map((offset) => toInstant(formatter, monday + week + offset)),
  ).filter((instant) => instant >= now).sort((a, b) => a - b).slice(0, schedule.length + 1)
  return upcoming.some((instant, index) => index > 0 && instant - upcoming[index - 1] < 2 * dayMs)
}

export function createInitialProfile(input: InitialProfileInput, now: number) {
  const name = input.name.trim()
  if (!name) throw new RangeError('Укажите имя профиля')
  const timezone = input.timezone.trim()
  const initialPlan = getInitialPlan(input.maxReps, input.goalReps)
  const scheduleConflict = checkSchedule(input.schedule, timezone, now)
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
  const stored = profile.preferences.currentSchedule ?? profile.preferences.initialSchedule
  if (typeof stored !== 'string') return []
  try {
    const schedule: ScheduleSlot[] = JSON.parse(stored)
    scheduleOffsets(schedule)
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
  const base = getInitialPlan(calibration.maxReps, profile.goalReps)
  return base.kind === 'plan' && calibration.startingSets ? { ...base, sets: calibration.startingSets } : base
}

type InitialPlan = Extract<ReturnType<typeof getInitialPlan>, { kind: 'plan' }>

export type WorkoutTemplate = 'main' | 'withExtras' | 'quick'

export const optionalBlock = [
  { id: 'pushup_floor', count: 2, reps: 6 },
  { id: 'squat_bodyweight', count: 2, reps: 8 },
].map(({ id, count, reps }) => {
  const exercise = exercises.find(item => item.id === id && item.assignment === 'optional')
  if (!exercise) throw new Error(`Упражнение не найдено в дополнительном блоке: ${id}`)
  return { exercise, count, reps }
})

export function exerciseName(id: string) {
  return id === pullUpId ? 'Подтягивания' : exercises.find(item => item.id === id)?.nameRu ?? id
}

export function exerciseInstructions(id: string) {
  // Stage A stores the campaign pull-up under its original internal ID.
  const catalogId = id === pullUpId ? 'pullup_strict_pronated' : id
  return exercises.find(item => item.id === catalogId)?.instructionsRu
}

export function buildInitialSnapshot(
  calibration: Calibration, plan: InitialPlan, sessionId: string, template: WorkoutTemplate,
): PlanSnapshot {
  const mainSets = template === 'quick' ? plan.sets.slice(0, 2) : [...plan.sets]
  const targets = mainSets.map(targetReps => ({ exerciseId: pullUpId, movementStandardId, targetReps }))
  if (template === 'withExtras') {
    for (const { exercise, count, reps } of optionalBlock) {
      for (let i = 0; i < count; i++) {
        targets.push({ exerciseId: exercise.id, movementStandardId: exercise.movementStandardId, targetReps: reps })
      }
    }
  }
  return {
    catalogVersion: pilotCatalogVersion,
    algorithmVersion,
    prescriptionKey: JSON.stringify([pullUpId, algorithmVersion, calibration.id, mainSets, plan.restSeconds]),
    calibration: { ...calibration },
    mainSets,
    restSeconds: plan.restSeconds,
    sets: targets.map((target, index) => ({
      ...target,
      id: `${sessionId}:${index + 1}`,
      ordinal: index + 1,
      trackingUnit: 'reps',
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
