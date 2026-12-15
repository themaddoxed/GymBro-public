import { useState } from 'react'
import { useNavigate } from 'react-router'
import { exercises } from '../catalog'
import { WorkoutConflictError, WorkoutRepository } from '../storage/workoutRepository'
import { exerciseName, pullUpId } from './stageA'
import { readinessExerciseId } from './readiness'
import type { Workout } from './WorkoutResult'

function localInput(at: number) {
  return new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

type Props = { profileId: string } & (
  | { workout: Workout; onEdited: () => void }
  | { workout?: undefined; onEdited?: undefined }
)
type Change = Parameters<WorkoutRepository['changeHistory']>[0]

export function HistoryEditor({ profileId, workout, onEdited }: Props) {
  const navigate = useNavigate()
  const session = workout?.session
  const manual = !session || session.mode === 'manual'
  const logs = workout?.sets.filter(set => set.attempted && set.status === 'done')
    .sort((a, b) => a.ordinal - b.ordinal) ?? []
  const [editing, setEditing] = useState(false)
  const [exercise, setExercise] = useState(logs[0]?.exerciseId ?? pullUpId)
  const [date, setDate] = useState(() => localInput(session?.startedAt ?? Date.now()).slice(0, 10))
  const [clock, setClock] = useState(() => localInput(session?.startedAt ?? Date.now()).slice(11))
  const time = date + 'T' + clock
  const [values, setValues] = useState(() => session ? logs.map(log => String(log.actualReps ?? log.actualSeconds)) : [''])
  const [confirmed, setConfirmed] = useState(() => logs.map(log => log.formConfirmed))
  const [pending, setPending] = useState<Change>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const reference = session && { id: session.id, revision: session.revision }
  const selected = exercises.find(item => readinessExerciseId(item.id) === exercise)
  const seconds = selected?.trackingUnit === 'seconds'

  async function save(change: Change) {
    setBusy(true)
    setError('')
    const repository = new WorkoutRepository()
    try {
      const id = await repository.changeHistory(change)
      if (!id) navigate('/progress', { replace: true })
      else if (onEdited) onEdited()
      else navigate('/workouts/' + id)
    } catch (reason) {
      setError(reason instanceof WorkoutConflictError || reason instanceof RangeError ?
        reason.message : 'Не удалось сохранить историю. Проверьте локальное хранилище.')
      setPending(undefined)
      setBusy(false)
    } finally { repository.close() }
  }

  function begin() {
    const input = localInput(session?.startedAt ?? Date.now())
    setDate(input.slice(0, 10))
    setClock(input.slice(11))
    setEditing(true)
  }

  function cancel() {
    setExercise(logs[0]?.exerciseId ?? pullUpId)
    setValues(session ? logs.map(log => String(log.actualReps ?? log.actualSeconds)) : [''])
    setConfirmed(logs.map(log => log.formConfirmed))
    setError('')
    setEditing(false)
  }

  function review() {
    setError('')
    if (values.some(value => !value.trim() || !Number.isSafeInteger(Number(value)) || Number(value) < 0)) {
      setError('Введите целые числа от нуля')
      return
    }
    if (manual) {
      const performedAt = session && localInput(session.startedAt) === time ? session.startedAt : new Date(time).getTime()
      if (!Number.isFinite(performedAt) || performedAt > Date.now() || localInput(performedAt) !== time) {
        setError('Проверьте фактическое время выполнения')
        return
      }
      const entry = { exerciseId: exercise, values: values.map(Number), performedAt, formConfirmed: !!confirmed[0] }
      setPending(reference ? { action: 'manual', ...reference, entry } : { action: 'add', profileId, entry })
    } else if (reference) {
      const changes = logs.map((log, index) => ({ id: log.id, actual: Number(values[index]), formConfirmed: confirmed[index] }))
        .filter((item, index) => item.actual !== (logs[index].actualReps ?? logs[index].actualSeconds) ||
          item.formConfirmed !== logs[index].formConfirmed)
      if (!changes.length) return setError('Измените результат подхода')
      setPending({ action: 'correct', ...reference, changes })
    }
  }

  return <>
    {error && <p role="alert">{error}</p>}
    {pending ? <>
      {pending.action === 'delete' ? <p>Удалить тренировку и все её подходы? Восстановить их будет нельзя.</p> :
        <p>Проверьте результат перед сохранением. {manual
          ? selected?.nameRu + ' · ' + time.replace('T', ' ') + ' · ' + values.join(' / ') + (seconds ? ' с' : ' повт.')
          : pending.action === 'correct' && pending.changes.map(edit => {
            const log = logs.find(item => item.id === edit.id)!
            return exerciseName(log.exerciseId) + ', подход ' + log.ordinal + ': ' +
              (log.actualReps ?? log.actualSeconds) + ' → ' + edit.actual + (log.trackingUnit === 'seconds' ? ' с' : ' повт.') +
              (log.exerciseId === pullUpId ? (edit.formConfirmed ? ', техника подтверждена' : ', без подтверждения техники') : '')
          }).join('. ')}</p>}
      {manual && exercise === pullUpId && pending.action !== 'delete' &&
        <p>{confirmed[0] ? 'Техника подтверждена.' : 'Без подтверждения техники результат не попадёт в рекорды.'}</p>}
      {session?.mode === 'test' && <p>Ориентир и план будут пересчитаны. Начатые тренировки сохранят свой план.</p>}
      <button type="button" className="secondary" disabled={busy} onClick={() => setPending(undefined)}>Отмена</button>
      <button type="button" disabled={busy} onClick={() => save(pending)}>
        {pending.action === 'delete' ? 'Подтвердить удаление' : 'Подтвердить сохранение'}
      </button>
    </> : editing ? <form className="workout-form" onSubmit={event => { event.preventDefault(); review() }}>
      {manual && <>
        <label htmlFor="journal-exercise">Упражнение</label>
        <select id="journal-exercise" value={exercise} style={{ minHeight: 44, minWidth: 0, font: 'inherit' }}
          onChange={event => { setExercise(event.target.value); setValues(['']); setConfirmed([]) }}>
          {exercises.map(item => <option key={item.id} value={readinessExerciseId(item.id)}>{exerciseName(readinessExerciseId(item.id))}</option>)}
        </select>
        <label htmlFor="journal-date">Дата выполнения</label>
        <input id="journal-date" type="date" value={date} required onChange={event => setDate(event.target.value)} />
        <label htmlFor="journal-time">Время выполнения ({Intl.DateTimeFormat().resolvedOptions().timeZone})</label>
        <input id="journal-time" type="time" value={clock} required onChange={event => setClock(event.target.value)} />
        <p>Ручная запись учитывается в объёме и отдыхе. За неё начисляется 0 XP.</p>
      </>}
      {values.map((value, i) => <div key={i} className="workout-form">
        <label htmlFor={'journal-set-' + i}>
          {manual ? i === 0 && selected?.nameRu + ' · ' : exerciseName(logs[i].exerciseId) + ' · '}Подход {manual ? i + 1 : logs[i].ordinal},
          {(manual ? seconds : logs[i].trackingUnit === 'seconds') ? ' секунды' : ' повторения'}
        </label>
        <input id={'journal-set-' + i} type="number" inputMode="numeric" min="0" step="1" required value={value}
          onChange={event => setValues(values.map((old, index) => i === index ? event.target.value : old))} />
        {(!manual && logs[i].exerciseId === pullUpId || manual && exercise === pullUpId && i === values.length - 1) &&
          <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}><input type="checkbox" style={{ flex: "0 0 24px" }} checked={!!confirmed[manual ? 0 : i]}
            required={session?.mode === 'test' && Number(value) > 0}
            onChange={event => {
              const next = [...confirmed]
              next[manual ? 0 : i] = event.target.checked
              setConfirmed(next)
            }} /> Подтверждаю технику подтягиваний{manual && ' во всех подходах'}</label>}
      </div>)}
      {manual && <>
        <button type="button" className="secondary" onClick={() => setValues([...values, ''])}>Добавить подход</button>
        {values.length > 1 && <button type="button" className="secondary" onClick={() => setValues(values.slice(0, -1))}>
          Убрать последний подход
        </button>}
      </>}
      <button type="submit">Проверить запись</button>
      <button type="button" className="secondary" onClick={cancel}>Отмена</button>
    </form> : <>
      {(manual || logs.length > 0) && <button type="button" onClick={begin}>
        {session ? 'Исправить запись' : 'Добавить выполненное вручную'}
      </button>}
      {reference && <button type="button" className="secondary" onClick={() => setPending({ ...reference, action: 'delete' })}>
        Удалить тренировку
      </button>}
    </>}
  </>
}
