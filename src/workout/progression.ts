import type { Calibration, Feedback, PlanSnapshot, Session, SetLog } from '../storage/workoutRepository'
import { isRestrictedExercise, readinessExerciseId, type ReadinessState } from './readiness'
import { algorithmVersion, getInitialPlan, pullUpId } from './stageA'

const day = 86_400_000
const recovery = 2 * day
const windowMs = 14 * day

type Workout = {
  session: Pick<Session, 'id' | 'mode' | 'status' | 'planSnapshot' |
    'mainPlanOverridden' | 'mainRestOverridden' | 'extraMainWork'>
  sets: readonly SetLog[]
  feedback?: Pick<Feedback, 'mainBlockEffort' | 'earlyFinishReason' | 'pain' | 'painExerciseIds'>
}

// Supply the history and readiness of one profile, including attempts before a reset.
export type ProgressionInput = {
  calibration: Calibration
  goalReps: number
  plan: PlanSnapshot | null
  history: readonly Workout[]
  readiness: ReadinessState
  // Accepting or dismissing a change resets evidence, never the recovery clock.
  resetAt?: number
}

export type Decision = {
  action: 'keep' | 'increase' | 'decrease' | 'rest' | 'pause' | 'goal_complete' | 'manual'
  reasonCode: string
  reason: string
  nextSets: number[] | null
  restSeconds: number | null
  eligibleAfter: string | null
  basedOnSessionIds: string[]
  algorithmVersion: string
  calibrationId: string
  prescriptionKey: string | null
}

export function isPull(exerciseId: string) {
  return readinessExerciseId(exerciseId) === pullUpId ||
    ['scapular_pullup', 'negative_pullup', 'inverted_row_supported'].includes(exerciseId)
}

function pullAttempts(workout: Workout) {
  const attempts = workout.sets.filter(set => set.attempted && set.status === 'done' &&
    set.performedAt !== null && isPull(set.exerciseId))
  if (!attempts.length) return []
  const at = attempts.reduce((latest, set) => Math.max(latest, set.performedAt!), -Infinity)
  return [{ ...workout, at, attempts }]
}

type Block = ReturnType<typeof pullAttempts>[number]

function signal({ session, attempts, feedback }: Block, plan: PlanSnapshot) {
  const original = session.planSnapshot
  if (session.mode !== 'standard' || session.mainPlanOverridden ||
      (session.status !== 'completed' && session.status !== 'partial') ||
      !plan.prescriptionKey || original.prescriptionKey !== plan.prescriptionKey ||
      original.calibration.id !== plan.calibration.id || original.algorithmVersion !== plan.algorithmVersion ||
      original.restSeconds !== plan.restSeconds || original.mainSets.length !== 5 ||
      original.mainSets.some((n, i) => n !== plan.mainSets[i])) return

  const targets = original.sets.filter(set => readinessExerciseId(set.exerciseId) === pullUpId)
  if (targets.length !== 5 || targets.some((set, i) => set.targetReps !== plan.mainSets[i])) return
  const logged = targets.map(target => attempts.find(set => set.id === target.id &&
    readinessExerciseId(set.exerciseId) === pullUpId))
  if (!logged.some(Boolean)) return
  const incomplete = logged.some((set, i) => (set?.actualReps ?? 0) < plan.mainSets[i])
  const failed = feedback?.earlyFinishReason?.trim().toLowerCase() === 'не смог выполнить нагрузку'
  if (feedback?.mainBlockEffort === 'hard' || (incomplete && failed)) return 'hard'

  const pain = feedback?.pain && (!feedback.painExerciseIds.length ||
    feedback.painExerciseIds.some(id => readinessExerciseId(id) === pullUpId))
  if (feedback?.mainBlockEffort === 'easy' && !pain && !session.mainRestOverridden &&
      !session.extraMainWork && attempts.length === 5 &&
      logged.every((set, i) => set?.formConfirmed && set.actualReps === plan.mainSets[i])) return 'easy'
}

function reduced(sets: number[]) {
  const total = Math.max(5, Math.floor(sets.reduce((sum, n) => sum + n, 0) * 0.8))
  return sets.map((_, i) => Math.floor(total / 5) + Number(i < total % 5))
}

export function recoveryDeadline(history: ProgressionInput['history']) {
  const latest = history.flatMap(pullAttempts).reduce((at, block) => Math.max(at, block.at), -Infinity)
  return latest === -Infinity ? null : latest + recovery
}

export function recommendNextPlan(input: ProgressionInput, now: number): Decision {
  const { calibration, goalReps, plan, readiness, resetAt = -Infinity } = input
  const initial = getInitialPlan(calibration.maxReps, goalReps)
  function decision(
    action: Decision['action'], reasonCode: string, reason: string,
    nextSets: number[] | null = null, basedOnSessionIds: string[] = [], eligibleAfter: string | null = null,
  ): Decision {
    return {
      action, reasonCode, reason, nextSets, basedOnSessionIds, eligibleAfter,
      prescriptionKey: plan?.prescriptionKey ?? null, calibrationId: calibration.id,
      algorithmVersion: algorithmVersion, restSeconds: plan?.restSeconds ?? null,
    }
  }

  if (initial.kind === 'goal_complete') return decision('goal_complete', 'goal_reached', 'Личная цель достигнута.')
  if (initial.kind === 'manual') return decision('manual', 'outside_range', 'Для этого максимума доступен ручной режим.')
  if (readiness.draft || isRestrictedExercise(pullUpId, readiness.blockedExerciseIds)) {
    return decision('pause', 'pain', 'Подтягивания приостановлены из-за отметки боли.')
  }

  const [last, previous] = input.history.flatMap(pullAttempts).sort((a, b) =>
    b.at - a.at || (a.session.id < b.session.id ? 1 : a.session.id > b.session.id ? -1 : 0))
  if (last && now < last.at + recovery) {
    return decision('rest', 'recovery', 'После последней попытки тяги нужно выдержать 48 часов.',
      null, [last.session.id], new Date(last.at + recovery).toISOString())
  }

  const cap = calibration.maxReps - 1
  if (!plan || plan.algorithmVersion !== algorithmVersion || plan.calibration.id !== calibration.id || plan.mainSets.length !== 5 ||
      plan.mainSets.some(n => !Number.isInteger(n) || n < 1 || n > cap)) {
    return decision('keep', 'no_plan', 'Для расчёта нужен действующий план.')
  }
  const sets = [...plan.mainSets]
  const minimum = sets.every(n => n === 1)
  // A decision before the break began cannot have handled this return.
  if (last && now - last.at >= windowMs && resetAt < last.at + windowMs) {
    return minimum
      ? decision('keep', 'break_minimum', 'После перерыва повторите минимальный план.', sets, [last.session.id])
      : decision('decrease', 'break', 'После перерыва в 14 дней или дольше начните с меньшего объёма.',
        reduced(sets), [last.session.id])
  }

  if (previous && previous.at > resetAt && previous.session.id !== last.session.id) {
    const ids = [previous.session.id, last.session.id]
    const first = signal(previous, plan)
    const second = signal(last, plan)
    if (first === 'easy' && second === 'easy' && now - previous.at <= windowMs && last.at - previous.at >= recovery) {
      const lowest = Math.min(...sets)
      if (lowest === cap) return decision('keep', 'cap', 'Достигнут предел повторений в каждом подходе.', sets, ids)
      sets[sets.indexOf(lowest)]++
      return decision('increase', 'two_easy', 'Две тренировки подряд дались легко. Добавьте одно повторение.', sets, ids)
    }
    if (first === 'hard' && second === 'hard' && last.at - previous.at <= windowMs) {
      return minimum
        ? decision('pause', 'minimum', 'Минимальная нагрузка дважды оказалась трудной. Приостановите программу и переоцените исходный уровень.', null, ids)
        : decision('decrease', 'two_hard', 'Две тренировки подряд оказались трудными. Снизьте объём.', reduced(sets), ids)
    }
  }
  return decision('keep', 'no_pair', 'Для изменения нагрузки нужны две подходящие тренировки подряд.', sets)
}
