import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { WorkoutRepository, type Session } from '../storage/workoutRepository'
import { outcomeLabel, sessionLabel } from './WorkoutResult'

export function WorkoutHistory() {
  const [sessions, setSessions] = useState<Session[]>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const repository = new WorkoutRepository()
    const subscription = repository.observeHistory().subscribe({
      next: setSessions,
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
        setSessions(undefined)
        setFailed(false)
        setAttempt(value => value + 1)
      }}>Повторить</button>
    </section>
  )
  if (!sessions) return <p role="status">Загружаем историю…</p>
  if (!sessions.length) return <p className="empty-message">История тренировок пока пуста.</p>
  return (
    <section className="workout-card">
      <h2>История тренировок</h2>
      <ol className="workout-result" role="list" aria-label="История тренировок">
        {sessions.map(session => (
          <li key={session.id}>
            <Link to={`/workouts/${session.id}`}>
              <span><strong>{outcomeLabel(session.status)}</strong><br />{sessionLabel(session)}</span>
            </Link>
          </li>
        ))}
      </ol>
    </section>
  )
}
