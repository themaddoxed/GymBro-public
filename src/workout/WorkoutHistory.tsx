import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { HistoryEditor } from './HistoryEditor'
import { bestObservedSet } from './controlTest'
import { pullUpId } from './stageA'
import { WorkoutRepository, type Profile, type Session, type SetLog } from '../storage/workoutRepository'
import { outcomeLabel, sessionLabel } from './WorkoutResult'

export function WorkoutHistory() {
  const [history, setHistory] = useState<{
    profile?: Profile; workouts: { session: Session; sets: SetLog[] }[]
  }>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const repository = new WorkoutRepository()
    const subscription = repository.observeHistory().subscribe({
      next: setHistory,
      error: () => setFailed(true),
    })
    return () => {
      subscription.unsubscribe()
      repository.close()
    }
  }, [attempt])

  if (failed) return (
    <section className="workout-card">
      <p role="alert">Не удалось прочитать историю тренировок.</p>
      <button type="button" onClick={() => {
        setHistory(undefined)
        setFailed(false)
        setAttempt(value => value + 1)
      }}>Повторить</button>
    </section>
  )
  if (!history) return <p role="status">Загружаем историю…</p>
  const { profile, workouts } = history
  const best = bestObservedSet(workouts)
  const total = workouts.flatMap(workout => workout.sets).reduce((sum, set) =>
    set.exerciseId === pullUpId && set.attempted && set.status === 'done' ? sum + (set.actualReps ?? 0) : sum, 0)
  return (
    <section className="workout-card">
      {profile ? <HistoryEditor profileId={profile.id} /> : <Link to="/">Настроить профиль</Link>}
      {!workouts.length ? <p>История тренировок пока пуста.</p> : <>
        <p>Всего подтягиваний: {total}</p>
        <p>Рекорд за один подход с подтверждённой техникой: {best ?? '—'}</p>
        <h2>История тренировок</h2>
        <ol className="workout-result" role="list" aria-label="История тренировок">
          {workouts.map(({ session }) => (
            <li key={session.id}>
              <Link to={`/workouts/${session.id}`}>
                <span><strong>{outcomeLabel(session.status)}</strong><br />{sessionLabel(session)}</span>
              </Link>
            </li>
          ))}
        </ol>
      </>}
    </section>
  )
}
