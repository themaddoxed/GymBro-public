import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { HistoryEditor } from './HistoryEditor'
import { WeeklyProgress } from './Calendar'
import { campaign } from './campaign'
import { WorkoutRepository, type Profile, type Session, type SetLog } from '../storage/workoutRepository'
import { outcomeLabel, sessionLabel } from './WorkoutResult'

export function WorkoutHistory() {
  const [history, setHistory] = useState<{
    repository: WorkoutRepository
    profile?: Profile; workouts: { session: Session; sets: SetLog[] }[]
  }>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const repository = new WorkoutRepository()
    const subscription = repository.observeHistory().subscribe({
      next: data => setHistory({ ...data, repository }),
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
  const { best, total, totalXp, level, achievements } = campaign(workouts)
  const milestones = [
    ['Первая сохранённая тренировка', achievements.first],
    ['Пять завершённых тренировок', achievements.fiveWorkouts],
    ['5 строгих подтягиваний за подход', achievements.fiveReps],
    ['10 строгих подтягиваний за подход', achievements.tenReps],
  ] as const
  return (
    <section className="workout-card">
      {profile ? <HistoryEditor profileId={profile.id} /> : <Link to="/">Настроить профиль</Link>}
      {profile && <>
        <WeeklyProgress repository={history.repository} profileId={profile.id} />
        <h2>Уровень {level} · {totalXp} XP</h2>
        <p>Всего подтягиваний: {total}</p>
        <p>Рекорд за один подход с подтверждённой техникой: {best ?? '—'}</p>
        <h2>Достижения</h2>
        <ul className="workout-result" role="list" aria-label="Достижения">
          {milestones.map(([title, unlocked]) => (
            <li key={title}>
              <span>{title}<br /><strong style={{ color: unlocked ? 'var(--accent)' : undefined }}>
                {unlocked ? 'Получено' : 'Пока закрыто'}
              </strong></span>
            </li>
          ))}
        </ul>
      </>}
      {!workouts.length ? <p>История тренировок пока пуста.</p> : <>
        <h2>История тренировок</h2>
        <ol className="workout-result" role="list" aria-label="История тренировок">
          {workouts.map(({ session }) => (
            <li key={session.id}>
              <Link to={`/workouts/${session.id}`}>
                <span><strong>{outcomeLabel(session.status)}</strong><br />{sessionLabel(session)}
                  {!session.slotId && session.status !== 'abandoned' && ' · Вне расписания'}</span>
              </Link>
            </li>
          ))}
        </ol>
      </>}
    </section>
  )
}
