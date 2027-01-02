import { downloadCalendar } from './calendarExport'
import { weeklyMetrics } from './campaign'
import { useEffect, useState } from 'react'
import type { Profile, SetLog, WorkoutRepository } from '../storage/workoutRepository'
import type { ReservationQuestion, ScheduleEdit } from '../storage/scheduleStore'
import { availableSlot, hasSlotAttempt, slotStart, weekSummary, type ScheduleRevision, type ScheduleSlot as Occurrence } from './schedule'
import { checkSchedule, readInitialSchedule, weekdayOptions, workoutLocalDate, type ScheduleSlot } from './stageA'

export const suggestedSchedule: ScheduleSlot[] = [1, 3, 5].map((weekday) => ({ weekday, time: '19:00' }))
export const scheduleWarning = 'В ближайшем цикле расписания между занятиями меньше 48 часов. Можно сохранить расписание или изменить дни и время.'

export function hasScheduleConflict(schedule: readonly ScheduleSlot[], timezone: string) {
  try {
    return checkSchedule(schedule, timezone, Date.now())
  } catch {
    // Report unfinished or invalid slots when the user confirms the form.
    return false
  }
}

export const scheduleSelectStyle = { font: 'inherit', minHeight: 44, minInlineSize: 0 }

export function ScheduleFields({ schedule, setSchedule, scheduleCount, setScheduleCount, timezone }: {
  schedule: ScheduleSlot[]
  setSchedule: React.Dispatch<React.SetStateAction<ScheduleSlot[]>>
  scheduleCount: number
  setScheduleCount: (count: number) => void
  timezone: string
}) {
  const visibleSchedule = schedule.slice(0, scheduleCount)
  const scheduleConflict = hasScheduleConflict(visibleSchedule, timezone)
  function updateSlot(index: number, patch: Partial<ScheduleSlot>) {
    setSchedule((previous) => previous.map((slot, position) => position === index ? { ...slot, ...patch } : slot))
  }

  return (
    <fieldset className="workout-form" style={{ minInlineSize: 0 }}>
      <legend>Расписание</legend>
      <label htmlFor="profile-schedule-count">Занятий в неделю</label>
      <select id="profile-schedule-count" value={scheduleCount} onChange={(event) => setScheduleCount(Number(event.target.value))}
        style={scheduleSelectStyle}>
        {[2, 3].map((count) => <option key={count} value={count}>{count}</option>)}
      </select>
      <p id="profile-time-format">Формат времени ЧЧ:ММ.</p>
      {visibleSchedule.map(({ weekday, time }, index) => (
        <div className="workout-form" key={index}>
          <label htmlFor={`profile-day-${index}`}>День занятия {index + 1}</label>
          <select id={`profile-day-${index}`} value={weekday} style={scheduleSelectStyle}
            onChange={(event) => updateSlot(index, { weekday: Number(event.target.value) })}>
            {weekdayOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>
          <label htmlFor={`profile-time-${index}`}>Время занятия {index + 1}</label>
          <input id={`profile-time-${index}`} value={time} aria-describedby="profile-time-format" required
            onChange={(event) => updateSlot(index, { time: event.target.value })} />
        </div>
      ))}
      {scheduleConflict && <p role="status">{scheduleWarning}</p>}
    </fieldset>
  )
}

const labels = {
  planned: 'По плану', missed: 'Пропущено', completed: 'Выполнено', partial: 'Частично', cancelled: 'Отменено',
}

function format(at: number, timezone: string) {
  return new Date(Math.ceil(at / 60_000) * 60_000).toLocaleString('ru-RU', {
    timeZone: timezone, dateStyle: 'short', timeStyle: 'short',
  })
}

type Calendar = {
  current: ScheduleRevision; versions: ScheduleRevision[]; slots: Occurrence[]; openSets: SetLog[]; eligibleAfter: number | null
  questions: ReservationQuestion[]
  pendingIds: ReadonlySet<string>
}

function useCalendar(repository: WorkoutRepository, profileId: string, now: number) {
  const [calendar, setCalendar] = useState<Calendar>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const subscription = repository.observeSchedule(profileId).subscribe({
      next({ current, versions, slots, openSets, eligibleAfter, questions, pendingIds }) {
        if (current) setCalendar({ current, versions, slots, openSets, eligibleAfter, questions, pendingIds })
      },
      error: () => setFailed(true),
    })
    return () => subscription.unsubscribe()
  }, [repository, profileId])

  const date = calendar && workoutLocalDate(now, calendar.current.timezone)
  const expired = calendar?.slots.some(slot => slot.status === 'planned' && !calendar.pendingIds.has(slot.id) &&
    slotStart(slot, calendar.eligibleAfter) < now && !hasSlotAttempt(slot, calendar.openSets))
  useEffect(() => {
    void repository.refreshSchedule(profileId, Date.now()).catch(() => setFailed(true))
  }, [repository, profileId, date, expired])
  return { calendar, failed }
}

function Week({ calendar, now, onSelect, workouts }: {
  calendar: Pick<Calendar, 'slots' | 'eligibleAfter' | 'openSets'> & {
    current: { timezone: string }; pendingIds?: ReadonlySet<string>
  }
  workouts?: Parameters<typeof weeklyMetrics>[1]
  now: number
  onSelect?: (slot: Occurrence) => void
}) {
  const [offset, setOffset] = useState(0)
  const today = workoutLocalDate(now, calendar.current.timezone)
  const summary = weekSummary(
    calendar.slots, today, now, offset, calendar.eligibleAfter, calendar.openSets, calendar.pendingIds,
  )
  const { from, week, hasLaterMove, passed, started } = summary
  const metrics = workouts && weeklyMetrics(summary, workouts)
  return <>
    <h3 style={{ margin: 0 }}>Неделя с {from}</h3>
    <p>{passed ? `Начато по расписанию — ${started} из ${passed}` : 'Пока нет прошедших тренировок'}</p>
    {metrics && <>
      {passed > 0 && <p>Полное выполнение — {metrics.full} из {passed}</p>}
      <p>Завершено коротких — {metrics.quick}</p>
      <p>Вне расписания — {metrics.unscheduled}</p>
      <p>Подтягивания за неделю — {metrics.volume}</p>
    </>}
    {week.map(slot => <div key={slot.id} className="workout-form">
      <p>{format(slot.plannedAt, slot.timezone)} · {slot.timezone} · {labels[slot.status]}
        {slot.movedFrom !== null && ` · перенесено с ${format(slot.movedFrom, slot.movedFromTimezone ?? slot.timezone)}`}
        {slot.movedFrom !== null && slot.movedFromTimezone && slot.movedFromTimezone !== slot.timezone && ` · ${slot.movedFromTimezone}`}</p>
      {onSelect && slot.status === 'planned' && slot.plannedAt > now && !slot.linkedSessionId &&
        <button type="button" className="secondary" onClick={() => onSelect(slot)}>
          Изменить занятие {format(slot.plannedAt, slot.timezone)}
        </button>}
    </div>)}
    <button type="button" className="secondary" onClick={() => setOffset(offset - 1)}>Предыдущая неделя</button>
    <button type="button" className="secondary" disabled={offset >= 7 && !hasLaterMove}
      onClick={() => setOffset(offset + 1)}>Следующая неделя</button>
  </>
}

export function WeeklyProgress({ repository, profile, workouts }: {
  repository: WorkoutRepository
  profile: Profile
  workouts: Parameters<typeof weeklyMetrics>[1]
}) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const refresh = () => setNow(Date.now())
    const interval = window.setInterval(refresh, 30_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  const { calendar, failed } = useCalendar(repository, profile.id, now)
  if (failed) return <p role="alert">Не удалось загрузить расписание.</p>
  if (!calendar && readInitialSchedule(profile).length) return null
  return <section className="workout-card">
    <h2>Регулярность</h2>
    <Week calendar={calendar ?? { current: profile, slots: [], eligibleAfter: null, openSets: [] }}
      now={now} workouts={workouts} />
  </section>
}

function CalendarExport({ repository, profileId }: { repository: WorkoutRepository; profileId: string }) {
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  async function save() {
    setBusy(true)
    setMessage('')
    try {
      const now = Date.now()
      const schedule = await repository.refreshSchedule(profileId, now)
      if (!schedule) throw new Error()
      const downloaded = downloadCalendar(schedule.slots, schedule.current.timezone, now)
      setMessage(downloaded ? 'Добавь события в календарь и проверь его уведомления' :
        'В ближайшие 8 недель нет занятий для экспорта.')
    } catch {
      setMessage('Не удалось подготовить календарь. Попробуйте ещё раз.')
    } finally {
      setBusy(false)
    }
  }
  return <details>
    <summary style={{ minHeight: 44 }}>Экспорт в календарь</summary>
    <div className="workout-form">
      <p>В файле занятия на 8 недель по 25 минут с запросом напоминания за 10 минут.
        Скачивание само по себе не включает уведомления.</p>
      <p>Импортируйте файл в отдельный календарь GymBro. Для Google Календаря используйте компьютер.
        После импорта изменения расписания не синхронизируются. Перед повторным импортом
        очистите этот календарь, чтобы избежать дублей.</p>
      <button type="button" className="secondary" disabled={busy} onClick={save}>Скачать .ics</button>
      {message && <p role="status">{message}</p>}
    </div>
  </details>
}

function ReservationReview({ question, revisionId, repository, profileId, now }: {
  question: ReservationQuestion
  revisionId: string
  repository: WorkoutRepository
  profileId: string
  now: number
}) {
  const [deferred, setDeferred] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const when = `${format(question.plannedAt, question.timezone)} · ${question.timezone}`
  async function resolve(action: 'keep' | 'restore') {
    if (busy) return
    setBusy(true)
    setMessage('')
    try {
      await repository.updateSchedule(profileId, revisionId, { kind: 'resolve', question, action }, Date.now())
    } catch (error) {
      setMessage(error instanceof RangeError ? error.message : 'Не удалось сохранить выбор. Проверьте расписание.')
    } finally {
      setBusy(false)
    }
  }
  if (deferred) return <button type="button" className="secondary" onClick={() => setDeferred(false)}>
    Вернуться к проверке занятия {when}
  </button>
  return <fieldset className="workout-form">
    <legend>Проверьте старое расписание</legend>
    <strong>{when}</strong>
    <p>После смены часового пояса в расписании могло потеряться занятие. Срок восстановления за тот день не сохранился.</p>
    <p>Если это время занимало предыдущее занятие, оставьте расписание как есть.
      Если на это время было назначено отдельное занятие, восстановите его.</p>
    <p>{question.supersededAt !== undefined
      ? 'После восстановления занятие останется отменённым из-за следующего изменения расписания.'
      : question.plannedAt < now
        ? 'Прошедшее занятие без результата будет учитываться как пропущенное.'
        : 'Занятие появится в расписании.'}</p>
    <button type="button" disabled={busy} onClick={() => resolve('restore')}>Восстановить отдельное занятие</button>
    <button type="button" className="secondary" disabled={busy} onClick={() => resolve('keep')}>Оставить расписание как есть</button>
    <button type="button" className="secondary" disabled={busy} onClick={() => setDeferred(true)}>Решить позже</button>
    {message && <p role="alert">{message}</p>}
  </fieldset>
}

export function TrainingCalendar({ repository, profile, now, showRestHint }: {
  repository: WorkoutRepository
  profile: Profile
  showRestHint: boolean
  now: number
}) {
  const { calendar, failed } = useCalendar(repository, profile.id, now)
  const [selection, setSelection] = useState<{
    target: Occurrence | 'schedule'
    revision?: ScheduleRevision
    timezone: string
  }>()
  const [savedFrom, setSavedFrom] = useState<string | null>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  if (failed) return <p role="alert">Не удалось загрузить расписание.</p>
  if (!calendar && readInitialSchedule(profile).length) return null
  // A commit can finish before the calendar subscription delivers its new revision.
  if (savedFrom === (calendar?.current.id ?? null)) return null
  const next = calendar && availableSlot(calendar.slots, calendar.versions, now, calendar.eligibleAfter)
  function select(target?: Occurrence | 'schedule') {
    // Capture the fields and their optimistic lock together. The profile updates independently.
    const revision = calendar?.current
    setSelection(target ? { target, revision, timezone: revision?.timezone ?? profile.timezone } : undefined)
    setMessage('')
  }
  async function save(change: ScheduleEdit) {
    if (!selection || busy) return
    setBusy(true)
    try {
      const revisionId = selection.revision?.id ?? null
      await repository.updateSchedule(profile.id, revisionId, change, Date.now())
      if (change.kind === 'revise') setSavedFrom(revisionId)
      select()
    } catch (error) {
      setMessage(error instanceof RangeError ? error.message : 'Не удалось сохранить. Проверьте расписание.')
    } finally {
      setBusy(false)
    }
  }
  return <>
    {calendar && next && <p>Ближайшее занятие по расписанию — {format(next.slot.plannedAt, calendar.current.timezone)} ({calendar.current.timezone}).
      {showRestHint && next.suggestedAt > next.slot.plannedAt &&
        ` С учётом отдыха начните не раньше ${format(next.suggestedAt, calendar.current.timezone)}.`}</p>}
    {selection ? <>
      {selection.target === 'schedule' ?
        <EditSchedule revision={selection.revision} timezone={selection.timezone} busy={busy} save={save} /> :
        <EditSlot slot={selection.target} timezone={selection.timezone} busy={busy} save={save} />}
      {message && <p role="alert">{message}</p>}
      <button type="button" className="secondary" disabled={busy} onClick={() => select()}>Без изменений</button>
    </> : <>
      {next && next.slot.plannedAt > now &&
        <button type="button" className="secondary" onClick={() => select(next.slot)}>Перенести занятие</button>}
      {calendar && <details>
        <summary style={{ minHeight: 44 }}>Расписание по неделям</summary>
        <div className="workout-form"><Week calendar={calendar} now={now} onSelect={select} /></div>
      </details>}
      {calendar?.questions.map(question => <ReservationReview
        key={`${question.revisionId}-${question.plannedAt}`}
        question={question} revisionId={calendar.current.id} repository={repository} profileId={profile.id} now={now} />)}
      {calendar && <CalendarExport repository={repository} profileId={profile.id} />}
      <button type="button" className="secondary" onClick={() => select('schedule')}>
        {calendar ? 'Изменить расписание' : 'Настроить расписание'}
      </button>
    </>}
  </>
}

type Editor = { save: (edit: ScheduleEdit) => void; busy: boolean }

function EditSlot({ slot, timezone, busy, save }: Editor & { slot: Occurrence; timezone: string }) {
  const [date, setDate] = useState(workoutLocalDate(slot.plannedAt, timezone))
  const [time, setTime] = useState(new Date(slot.plannedAt).toLocaleTimeString('en-GB', {
    timeZone: timezone, hour: '2-digit', minute: '2-digit',
  }))
  return <>
    <p>Занятие {format(slot.plannedAt, timezone)} · {timezone}</p>
    <label htmlFor="move-date">Новая дата</label>
    <input id="move-date" type="date" value={date} onChange={event => setDate(event.target.value)} />
    <label htmlFor="move-time">Новое время</label>
    <input id="move-time" type="time" value={time} onChange={event => setTime(event.target.value)} />
    <button type="button" disabled={busy} onClick={() => save({ kind: 'move', slot, date, time })}>Сохранить перенос</button>
    <button type="button" disabled={busy} className="secondary"
      onClick={() => save({ kind: 'cancel', slot })}>Отменить это занятие</button>
  </>
}

function EditSchedule({ revision, timezone: initialTimezone, busy, save }: Editor & {
  revision?: ScheduleRevision
  timezone: string
}) {
  const times = revision?.weekdays.map((weekday, index) => ({ weekday, time: revision.localTime[index] })) ?? []
  const [schedule, setSchedule] = useState([...times, ...suggestedSchedule.slice(times.length)])
  const [scheduleCount, setScheduleCount] = useState(times.length || suggestedSchedule.length)
  const [timezone, setTimezone] = useState(initialTimezone)
  return <>
    <p>{times.length ? 'Новое расписание заменит будущие занятия, включая переносы. Прошедшие занятия сохранятся.'
      : 'Выберите дни и время занятий. Можно продолжать тренировки без расписания.'}</p>
    <label htmlFor="new-timezone">Часовой пояс</label>
    <input id="new-timezone" value={timezone} onChange={event => setTimezone(event.target.value)} />
    <ScheduleFields schedule={schedule} setSchedule={setSchedule} timezone={timezone}
      scheduleCount={scheduleCount} setScheduleCount={setScheduleCount} />
    <button type="button" disabled={busy}
      onClick={() => save({ kind: 'revise', times: schedule.slice(0, scheduleCount), timezone })}>Сохранить расписание</button>
  </>
}
