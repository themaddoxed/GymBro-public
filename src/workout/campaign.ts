import type { Session, SetLog } from '../storage/workoutRepository'
import type { weekSummary } from './schedule'
import { bestObservedSet } from './controlTest'
import { readinessExerciseId } from './readiness'
import { pullUpId } from './stageA'

type Workout = { session: Session; sets: readonly SetLog[] }

function points({ session, sets }: Workout) {
  if (session.mode === 'manual' || !sets.some(set =>
    set.status === 'done' && set.attempted && (set.actualReps ?? 0) > 0)) return 0
  if (session.status === 'partial') return 20
  return session.mode === 'standard' ? 100 : 40
}

// Derive awards from a single profile snapshot. Never increment a stored balance.
export function campaign(history: readonly Workout[]) {
  const saved = new Map<string, Workout>()
  for (const workout of history) {
    const { id, phase, status } = workout.session
    if (phase === 'summary' && (status === 'completed' || status === 'partial')) saved.set(id, workout)
  }
  const workouts = [...saved.values()]
  const days = new Map<string, { xp: number; session: Session }>()
  let total = 0
  let completed = 0
  for (const workout of workouts) {
    const { session, sets } = workout
    if (session.status === 'completed') completed++
    for (const set of sets) {
      if (set.status === 'done' && set.attempted && readinessExerciseId(set.exerciseId) === pullUpId) {
        total += set.actualReps ?? 0
      }
    }
    const xp = points(workout)
    if (!xp) continue
    const winner = days.get(session.localDate)
    // Equal awards go to the first start, with a stable tie break for identical timestamps.
    if (!winner || xp > winner.xp || (xp === winner.xp &&
      (session.startedAt < winner.session.startedAt ||
       (session.startedAt === winner.session.startedAt && session.id < winner.session.id)))) {
      days.set(session.localDate, { xp, session })
    }
  }

  const awards = new Map<string, number>()
  let totalXp = 0
  for (const { session, xp } of days.values()) {
    awards.set(session.id, xp)
    totalXp += xp
  }
  const best = bestObservedSet(workouts)
  return {
    awards, totalXp, level: 1 + Math.floor(totalXp / 500), best, total,
    achievements: {
      first: saved.size > 0,
      fiveWorkouts: completed >= 5,
      fiveReps: (best ?? 0) >= 5,
      tenReps: (best ?? 0) >= 10,
    },
  }
}

// Slot ratios follow scheduled time. Actual work belongs to the session's local day.
export function weeklyMetrics({ from, until, passedSlots }: ReturnType<typeof weekSummary>, history: readonly Workout[]) {
  const saved = new Map(history.filter(({ session }) => session.phase === 'summary' &&
    (session.status === 'completed' || session.status === 'partial')).map(item => [item.session.id, item]))
  const full = passedSlots.filter(slot => {
    const session = slot.linkedSessionId && saved.get(slot.linkedSessionId)?.session
    return session && session.mode === 'standard' && session.status === 'completed' && session.slotId === slot.id
  }).length
  const week = [...saved.values()].filter(({ session }) => session.localDate >= from && session.localDate < until)
  const quick = week.filter(({ session }) => session.mode === 'quick' && session.status === 'completed').length
  const unscheduled = week.filter(({ session }) => !session.slotId).length
  return { full, quick, unscheduled, volume: campaign(week).total }
}
