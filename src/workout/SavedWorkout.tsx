import { HistoryEditor } from './HistoryEditor'
import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router'
import { WorkoutRepository } from '../storage/workoutRepository'
import { outcomeLabel, type Workout, WorkoutResult } from './WorkoutResult'

export function SavedWorkout() {
  const { sessionId } = useParams()
  return <SavedWorkoutView key={sessionId} sessionId={sessionId!} />
}

function SavedWorkoutView({ sessionId }: { sessionId: string }) {
  const [workout, setWorkout] = useState<(Workout & { xp: number }) | undefined>()
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const repository = new WorkoutRepository()
    let current = true
    repository.open().then(() => repository.readSummary(sessionId)).then(
      (result) => {
        if (!current) return
        setWorkout(result)
        setStatus('ready')
      },
      () => { if (current) setStatus('failed') },
    )
    return () => {
      current = false
      repository.close()
    }
  }, [sessionId, attempt])

  return (
    <>
      <h1>Итог тренировки</h1>
      <section className="workout-card">
        {status === 'loading' && <p role="status">Проверяем локальное хранилище…</p>}
        {status === 'failed' && (
          <>
            <p role="alert">Не удалось прочитать результат из локального хранилища.</p>
            <button type="button" onClick={() => {
              setStatus('loading')
              setAttempt((previous) => previous + 1)
            }}>Повторить</button>
          </>
        )}
        {status === 'ready' && !workout && <p>Результат не найден в локальном хранилище.</p>}
        {status === 'ready' && workout && workout.session.phase !== 'summary' && (
          <p>Итог этой тренировки ещё не сохранён.</p>
        )}
        {status === 'ready' && workout?.session.phase === 'summary' && (
          <>
            <h2>{outcomeLabel(workout.session.status)}</h2>
            <p role="status">Результат сохранён на этом устройстве.</p>
            <WorkoutResult workout={workout} />
            <p>{workout.session.mode === 'manual' ? 'За ручную запись' : 'За тренировку'} начислено {workout.xp} XP.</p>
            <p>За день учитывается только самая высокая награда.</p>
            <HistoryEditor profileId={workout.session.profileId} workout={workout} onEdited={() => {
              setStatus('loading')
              setAttempt(value => value + 1)
            }} />
            <p className="workout-id">ID тренировки: <code>{workout.session.id}</code></p>
          </>
        )}
        <Link to="/">Вернуться на сегодня</Link>
      </section>
    </>
  )
}
