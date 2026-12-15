import type { WorkoutRepository } from '../storage/workoutRepository'
import { getResult } from './result'
import { exerciseName } from './stageA'

export type Workout = NonNullable<Awaited<ReturnType<WorkoutRepository['readSession']>>>

const modes = { standard: 'Обычная', quick: 'Короткая', manual: 'Ручная запись', test: 'Контрольный тест' }

export function sessionLabel(session: Workout['session']) {
  const time = new Intl.DateTimeFormat('ru', {
    timeZone: session.timezoneAtStart, hour: '2-digit', minute: '2-digit',
  }).format(session.startedAt)
  return `${session.localDate} · ${time} (${session.timezoneAtStart}) · ${modes[session.mode]}`
}

export function outcomeLabel(status: Workout['session']['status']) {
  return status === 'abandoned' ? 'Тренировка отменена' :
    status === 'completed' ? 'Тренировка завершена' : 'Неполная тренировка'
}

export function WorkoutResult({ workout }: { workout: Workout }) {
  const { session, feedback } = workout
  const duration = session.endedAt === null ? null : Math.max(0, Math.floor((session.endedAt - session.startedAt) / 1000))
  const reason = feedback?.earlyFinishReason
  const { rows, confirmed, total, hasExtras, best, mainBlockCompleted } = getResult(workout)
  return (
    <>
      {duration !== null && <>
        <p>{sessionLabel(session)}</p>
        <p>Длительность с паузами: {Math.floor(duration / 60)} мин {duration % 60} с</p>
        {reason && <p>Причина досрочного завершения: {feedback?.pain && reason === 'pain' ? 'боль' : reason}</p>}
        {best !== null && <p>Лучший подход на турнике: {best}</p>}
        {mainBlockCompleted && <p>Основной блок выполнен</p>}
      </>}
      <p>Подтверждённые подходы: {confirmed} из {rows.length}</p>
      <p>{hasExtras ? 'Всего подтягиваний' : 'Всего повторений'}: {total}</p>
      <ol className="workout-result" role="list" aria-label="Результаты подходов">
        {rows.map(({ id, exerciseId, ordinal, reps, seconds, skipped }) => (
          <li key={id}>
            <span>Подход {ordinal}{hasExtras && ` · ${exerciseName(exerciseId)}`}</span>
            <strong>{seconds !== null ? `${seconds} с` : reps ?? (skipped ? 'Пропущен' : 'Не выполнен')}</strong>
          </li>
        ))}
      </ol>
    </>
  )
}
