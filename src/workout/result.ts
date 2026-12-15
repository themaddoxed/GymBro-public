import type { Session, SetLog } from '../storage/workoutRepository'
import { pullUpId } from './stageA'

export function getResult({ session, sets }: { session: Session; sets: SetLog[] }) {
  const saved = new Map(sets.map(set => [set.id, set]))
  const planned = session.mode === 'manual' && session.phase === 'summary'
    ? [...sets].sort((a, b) => a.ordinal - b.ordinal) : session.planSnapshot.sets
  const rows = planned.map(({ id, exerciseId, ordinal, trackingUnit, targetReps, targetSeconds }) => {
    const log = saved.get(id)
    const attempt = log?.status === 'done' && log.attempted ? log : undefined
    const skipped = log?.status === 'skipped'
    const target = targetReps ?? targetSeconds
    const actual = trackingUnit === 'seconds' ? attempt?.actualSeconds : attempt?.actualReps
    return {
      id,
      exerciseId,
      ordinal,
      seconds: attempt?.actualSeconds ?? null,
      reps: attempt?.actualReps ?? null,
      attempted: attempt !== undefined,
      skipped,
      targetMet: actual != null && (target === null || actual >= target),
    }
  })
  const confirmed = rows.filter(({ attempted }) => attempted).length
  const main = rows.filter(row => row.exerciseId === pullUpId)
  const total = main.reduce((sum, { reps }) => sum + (reps ?? 0), 0)
  const best = main.reduce<number | null>((value, { reps }) =>
    reps === null ? value : Math.max(value ?? 0, reps), null)
  const mainBlockCompleted = session.mode === 'standard' && main.length === 5 && main.every(row => row.targetMet)
  const status = confirmed === 0 ? 'abandoned' : rows.every(row => row.targetMet) ? 'completed' : 'partial'
  return { rows, confirmed, total, best, mainBlockCompleted, hasExtras: rows.length > main.length, status } as const
}
