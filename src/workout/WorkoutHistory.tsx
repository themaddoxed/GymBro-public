import { useEffect, useState } from 'react'
import { WeeklyProgress } from './Calendar'
import { Link } from 'react-router'
import { WorkoutRepository, type Session } from '../storage/workoutRepository'
import { outcomeLabel, sessionLabel } from './WorkoutResult'

export function WorkoutHistory() {
  const [sessions, setSessions] = useState<Session[]>()
  const [calendar, setCalendar] = useState<{ repository: WorkoutRepository; profileId: string }>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const repository = new WorkoutRepository()
    let active = true
    void repository.getProfile().then(profile => {
      if (profile && active) setCalendar({ repository, profileId: profile.id })
    }, () => { if (active) setFailed(true) })
    const subscription = repository.observeHistory().subscribe({
      next: setSessions,
      error: () => setFailed(true),
    })
    return () => {
      active = false
      subscription.unsubscribe()
      repository.close()
    }
  }, [attempt])

  if (failed) return (
    <section className="workout-card">
      <p role="alert">Не удалось прочитать историю тренировок.</p>
      <button type="button" onClick={() => {
        setCalendar(undefined)
        setSessions(undefined)
        setFailed(false)
        setAttempt(value => value + 1)
      }}>Повторить</button>
    </section>
  )
  if (!sessions) return <p role="status">Загружаем историю…</p>
  return <>
    {calendar && <WeeklyProgress {...calendar} />}
    {!sessions.length ? <p className="empty-message">История тренировок пока пуста.</p> :
    <section className="workout-card">
      <h2>История тренировок</h2>
      <ol className="workout-result" role="list" aria-label="История тренировок">
        {sessions.map(session => (
          <li key={session.id}>
            <Link to={`/workouts/${session.id}`}>
              <span><strong>{outcomeLabel(session.status)}</strong><br />{sessionLabel(session)}
                {!session.slotId && session.status !== 'abandoned' && ' · Вне расписания'}</span>
            </Link>
          </li>
        ))}
      </ol>
    </section>}
  </>
}
