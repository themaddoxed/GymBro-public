import type { WorkoutRepository } from '../storage/workoutRepository'

export type Workout = NonNullable<Awaited<ReturnType<WorkoutRepository['readSession']>>>

export function getResult({ session, sets }: Workout) {
  const attempts = new Map(sets.filter((set) => set.status === 'done' && set.attempted)
    .map((set) => [set.id, set]))
  const rows = session.planSnapshot.sets.map(({ id, ordinal, targetReps, targetSeconds }) => {
    const attempt = attempts.get(id)
    const target = targetReps ?? targetSeconds
    const actual = targetReps === null ? attempt?.actualSeconds : attempt?.actualReps
    return {
      id,
      ordinal,
      reps: attempt?.actualReps ?? null,
      attempted: attempt !== undefined,
      targetMet: target === null || (actual != null && actual >= target),
    }
  })
  const confirmed = rows.filter(({ attempted }) => attempted).length
  const total = rows.reduce((sum, { reps }) => sum + (reps ?? 0), 0)
  return { rows, confirmed, total, allTargetsMet: rows.every(({ targetMet }) => targetMet) }
}

export function WorkoutResult({ workout }: { workout: Workout }) {
  const { rows, confirmed, total } = getResult(workout)
  return (
    <>
      <p>Подтверждённые подходы: {confirmed} из {rows.length}</p>
      <p>Всего повторений: {total}</p>
      <ol className="workout-result" role="list" aria-label="Результаты подходов">
        {rows.map(({ id, ordinal, reps }) => (
          <li key={id}><span>Подход {ordinal}</span><strong>{reps ?? 'Не выполнен'}</strong></li>
        ))}
      </ol>
    </>
  )
}
