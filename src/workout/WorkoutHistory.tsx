import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { HistoryEditor } from './HistoryEditor'
import { WeeklyProgress } from './Calendar'
import { controlResults } from './history'
import { supportsPullUps } from './stageA'
import { campaign } from './campaign'
import { WorkoutRepository, type Profile, type Session, type SetLog } from '../storage/workoutRepository'
import { outcomeLabel, sessionLabel } from './WorkoutResult'

export function WorkoutHistory() {
  const [history, setHistory] = useState<{
    repository: WorkoutRepository
    plan?: { sets: number[]; restSeconds: number }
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
  const { profile, workouts, plan } = history
  const results = controlResults(workouts).reverse()
  const scale = results.reduce((max, result) => Math.max(max, result.actualReps), 1)
  const zones = new Map(workouts.map(({ session }) => [session.id, session.timezoneAtStart]))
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
        <h2>Подтягивания</h2>
        <p>Всего подтягиваний: {total}</p>
        <p>Рекорд за один подход с подтверждённой техникой: {best ?? '—'}</p>
        {plan && supportsPullUps(profile) ? <>
          <p>Текущий план — <strong>{plan.sets.join(' · ')}</strong></p>
          <p>Отдых между подходами — {plan.restSeconds} с. Готовность к тренировке проверяется на экране «Сегодня».</p>
        </> : <p>Сейчас нет автоматического плана.</p>}
        <WeeklyProgress repository={history.repository} profile={profile} workouts={workouts} />
        <h2>Контрольные тесты</h2>
        <p>Исходная оценка — {profile.initialBaseline}</p>
        {!results.length ? <p>Результатов тестов пока нет.</p> :
          <ol className="workout-result" role="list" aria-label="Динамика тестов">
            {results.map(({ sessionId, performedAt, actualReps }) => (
              <li key={sessionId}>
                <Link to={`/workouts/${sessionId}`} className="test-result">
                  <span>{new Date(performedAt).toLocaleDateString('ru-RU', {
                    timeZone: zones.get(sessionId),
                  })} — <strong>{actualReps}</strong></span>
                  <span aria-hidden="true" style={{ width: (100 * actualReps / scale) + '%' }} />
                </Link>
              </li>
            ))}
          </ol>}
        <h2>Уровень {level} · {totalXp} XP</h2>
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
