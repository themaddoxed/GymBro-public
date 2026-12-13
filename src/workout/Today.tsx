import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router'
import { WorkoutConflictError, WorkoutRepository, type Calibration, type Profile, type ReadinessCheck } from '../storage/workoutRepository'
import { resolveWarmup } from '../catalog'
import { PainRestrictions, PainSelection } from './ReadinessControls'
import { controlTestRestrictionMessage, isRestrictedExercise, type ReadinessState } from './readiness'
import {
  buildInitialSnapshot, checkSchedule, createInitialProfile, equipmentOptions, exerciseInstructions, exerciseName,
  getProfilePlan, optionalBlock, pullUpId, readInitialSchedule, supportsPullUps, weekdayOptions, workoutLocalDate,
  type ScheduleSlot, type WorkoutTemplate,
} from './stageA'
import { getResult, type Workout, WorkoutResult } from './WorkoutResult'
import { isTouchClick, RestStep, SetStep, type SkipTouch } from './WorkoutSteps'

const skipRepeatWindowMs = 300
const skipRepeatRadiusPx = 12

type TodayData = {
  repository: WorkoutRepository
  readiness: ReadinessState
  profile?: Profile
  calibration?: Calibration
  workout?: Workout
}

async function loadToday(
  repository: WorkoutRepository,
  known: { profileId?: string; sessionId?: string } = {},
): Promise<TodayData> {
  const { sessionId, profileId } = known
  if (sessionId || profileId) {
    const [readiness, workout] = await Promise.all([
      repository.readReadiness(),
      sessionId ? repository.readSession(sessionId) : repository.readOpenSession(profileId!),
    ])
    return { repository, readiness, workout }
  }

  const [profile, readiness] = await Promise.all([repository.getProfile(), repository.readReadiness()])
  if (!profile) return { repository, readiness }

  const [calibration, workout] = await Promise.all([
    repository.getCalibration(profile.currentCalibrationId),
    repository.readOpenSession(profile.id),
  ])
  return { repository, readiness, profile, calibration, workout }
}

export function Today() {
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<'loading' | 'failed'>('loading')
  const [data, setData] = useState<TodayData>()

  useEffect(() => {
    const repository = new WorkoutRepository()
    let current = true
    repository.open().then(() => loadToday(repository)).then(
      (result) => { if (current) setData(result) },
      () => { if (current) setStatus('failed') },
    )
    return () => {
      current = false
      repository.close()
    }
  }, [attempt])

  if (data) return <TodayFlow {...data} />
  if (status === 'failed') {
    return (
      <section className="workout-card">
        <p role="alert">Не удалось открыть локальное хранилище. Проверьте доступ к данным сайта в настройках браузера и повторите попытку.</p>
        <button type="button" onClick={() => {
          setStatus('loading')
          setAttempt((previous) => previous + 1)
        }}>Повторить</button>
      </section>
    )
  }
  return <p className="empty-message" role="status">Проверяем локальное хранилище…</p>
}

function TodayFlow({ repository, ...initial }: TodayData) {
  const [profile, setProfile] = useState(initial.profile)
  const [calibration, setCalibration] = useState(initial.calibration)
  const [workout, setWorkout] = useState(initial.workout)
  const [readiness, setReadiness] = useState(initial.readiness)
  const [settingUp, setSettingUp] = useState(false)
  const [template, setTemplate] = useState<WorkoutTemplate>()
  const [finishingEarly, setFinishingEarly] = useState(false)
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<{ message: string; conflict: boolean }>()
  const [resumeRequest, requestResume] = useState(0)
  const writing = useRef(false)
  const recentSkip = useRef<(SkipTouch & { until: number }) | undefined>(undefined)
  const writeSequence = useRef(0)
  const readResumeRequest = useRef(0)
  const navigate = useNavigate()
  const profileId = profile?.id
  const sessionId = workout?.session.id
  const sessionRevision = workout?.session.revision
  const draft = readiness.draft

  useEffect(() => {
    // The setup form can leave the plan above the viewport on mobile.
    if (profileId) window.scrollTo(0, 0)
  }, [profileId, template, draft?.id])

  useEffect(() => {
    function blockRepeatedSkip(event: MouseEvent) {
      const previous = recentSkip.current
      if (!previous || !isTouchClick(event) || performance.now() >= previous.until) return
      const { clientX, clientY } = event
      const { left, top, right, bottom } = previous.area
      const insideOldButton = clientX >= left && clientX < right && clientY >= top && clientY < bottom
      const nearOriginalTouch = Math.hypot(clientX - previous.clientX, clientY - previous.clientY) <= skipRepeatRadiusPx
      if (!insideOldButton && !nearOriginalTouch) return

      // The next screen can place a different control where the skip button was.
      event.preventDefault()
      event.stopPropagation()
    }

    window.addEventListener('click', blockRepeatedSkip, true)
    return () => window.removeEventListener('click', blockRepeatedSkip, true)
  }, [])

  useEffect(() => {
    const requestSnapshot = () => requestResume((previous) => previous + 1)
    const requestVisibleSnapshot = () => {
      if (document.visibilityState === 'visible') requestSnapshot()
    }
    // A regular readiness check can invalidate the query without changing pain state.
    let previousReadiness = JSON.stringify(initial.readiness)
    const subscription = repository.observeReadiness().subscribe({
      next: (state) => {
        const updatedReadiness = JSON.stringify(state)
        if (previousReadiness === updatedReadiness) return
        previousReadiness = updatedReadiness
        requestSnapshot()
      },
      error: () => {
        // Focus and visibility changes can still refresh the snapshot.
      },
    })
    document.addEventListener('visibilitychange', requestVisibleSnapshot)
    window.addEventListener('focus', requestVisibleSnapshot)
    return () => {
      subscription.unsubscribe()
      document.removeEventListener('visibilitychange', requestVisibleSnapshot)
      window.removeEventListener('focus', requestVisibleSnapshot)
    }
  }, [repository, initial.readiness])

  useEffect(() => {
    if (busy || writing.current || resumeRequest === readResumeRequest.current) return
    let current = true
    const writeAtStart = writeSequence.current
    void loadToday(repository, { profileId, sessionId }).then((updated) => {
      if (!current) return
      // A local operation may have started before React committed the busy state.
      if (writeSequence.current !== writeAtStart) {
        requestResume((previous) => previous + 1)
        return
      }
      readResumeRequest.current = resumeRequest
      setReadiness(updated.readiness)
      if (updated.profile) {
        setProfile(updated.profile)
        setCalibration(updated.calibration)
        setSettingUp(false)
        setIssue(undefined)
      }
      const result = updated.workout
      if (!result || (sessionRevision !== undefined && result.session.revision <= sessionRevision)) return

      setIssue(undefined)
      setTemplate(undefined)
      setFinishingEarly(false)
      if (result.session.phase === 'summary') {
        void navigate(`/workouts/${encodeURIComponent(result.session.id)}`, { replace: true })
      } else {
        setWorkout(result)
      }
    }, () => {
      // Keep the last snapshot and allow retry on the next activation.
      if (current) readResumeRequest.current = resumeRequest
    })
    return () => { current = false }
  }, [busy, navigate, profileId, repository, resumeRequest, sessionId, sessionRevision])

  async function run(operation: () => Promise<void>, failure = 'Не удалось сохранить. Повторите попытку.') {
    if (writing.current) return
    writing.current = true
    writeSequence.current += 1
    setBusy(true)
    setIssue(undefined)
    try {
      await operation()
    } catch (error) {
      const conflict = error instanceof WorkoutConflictError
      setIssue({ message: conflict ? `${failure} ${error.message}.` : failure, conflict })
    } finally {
      writing.current = false
      setBusy(false)
    }
  }

  function showSummary(sessionId: string) {
    void navigate(`/workouts/${encodeURIComponent(sessionId)}`, { replace: true })
  }

  async function refreshWorkout(sessionId: string) {
    const data = await loadToday(repository, { sessionId })
    const result = data.workout
    if (!result) throw new WorkoutConflictError('Тренировка не найдена')
    setReadiness(data.readiness)
    if (result.session.phase === 'summary') showSummary(result.session.id)
    else setWorkout(result)
  }

  async function refreshState() {
    if (sessionId) return refreshWorkout(sessionId)
    const data = await loadToday(repository)
    setProfile(data.profile)
    setCalibration(data.calibration)
    setReadiness(data.readiness)
    setWorkout(data.workout)
  }

  function setup({ profile, calibration }: ReturnType<typeof createInitialProfile>) {
    return run(async () => {
      const existing = await repository.getProfile()
      if (existing) {
        await refreshState()
        return
      }
      await repository.saveProfile(profile, calibration)
      setProfile(profile)
      setCalibration(calibration)
    })
  }

  function confirmReadiness(choice: 'ready' | 'tired') {
    if (!template || !profile || !calibration || !supportsPullUps(profile)) return
    const plan = getProfilePlan(profile, calibration)
    if (plan?.kind !== 'plan') return
    return run(async () => {
      const open = await repository.getOpenSession(profile.id)
      if (open) {
        await refreshWorkout(open.id)
      } else {
        const now = Date.now()
        const readinessCheckId = crypto.randomUUID()
        const id = crypto.randomUUID()
        const session = await repository.startSession({
          id, profileId: profile.id, mode: 'standard', slotId: null, readinessCheckId, startedAt: now,
          timezoneAtStart: profile.timezone, localDate: workoutLocalDate(now, profile.timezone),
          planSnapshot: buildInitialSnapshot(calibration, plan, id, template),
        }, { id: readinessCheckId, checkedAt: now, readiness: choice, painExerciseIds: [], resolvedPainEventIds: [] })
        setWorkout({ session, sets: [], timer: undefined, feedback: undefined })
      }
      setTemplate(undefined)
    })
  }

  function markPain() {
    if (!profileId) return
    return run(async () => {
      const source = workout && { sessionId: workout.session.id, expectedRevision: workout.session.revision }
      await repository.beginPainDraft(profileId, Date.now(), source)
      await refreshState()
      setTemplate(undefined)
    })
  }

  function painSelection(check: ReadinessCheck) {
    return (
      <PainSelection key={check.id} draft={check} busy={busy} onSelect={(id, selected) => run(async () => {
        await repository.selectPainExercise(check.id, id, selected)
        setReadiness(await repository.readReadiness())
      })} onConfirm={(ids) => run(async () => {
        if (!profileId) return
        await repository.confirmPainDraft(profileId, check.id, ids, Date.now())
        await refreshState()
        setTemplate(undefined)
      })} />
    )
  }

  function painRestrictions() {
    return <PainRestrictions restrictions={readiness.restrictions} busy={busy} onResolve={(id) => run(async () => {
      await repository.resolvePainEvent(id, Date.now())
      await refreshState()
    })} />
  }

  function finishEarlyButton() {
    return <button type="button" className="secondary" disabled={busy}
      onClick={() => { setFinishingEarly(true); setIssue(undefined) }}>Завершить досрочно</button>
  }

  function painButton() {
    return <button type="button" className="secondary" disabled={busy} onClick={markPain}>Есть боль</button>
  }

  function workoutContent(current: Workout) {
    const { session, timer } = current
    const { id, revision, phase, planSnapshot } = session
    const { confirmed, allTargetsMet, hasExtras, total } = getResult(current)
    const controlTestRestriction = controlTestRestrictionMessage(session.mode, readiness)

    if (phase === 'summary') return <button type="button" onClick={() => showSummary(id)}>Открыть сохранённый результат</button>

    if (finishingEarly || (phase === 'feedback' && !draft && (session.status !== 'paused' || current.feedback?.pain))) {
      const status = confirmed === 0 ? 'abandoned' : allTargetsMet ? 'completed' : 'partial'
      const heading = confirmed === planSnapshot.sets.length ? 'Все подходы подтверждены' : 'Подходы завершены'
      const backLabel = controlTestRestriction ? 'Вернуться к ограничениям' : 'Продолжить тренировку'
      return (
        <>
          <h2>{phase === 'feedback' ? heading : 'Досрочное завершение'}</h2>
          <p>Итог ещё не сохранён.</p>
          <WorkoutResult workout={current} />
          <button type="button" disabled={busy} onClick={() => run(async () => {
            const result = await repository.finalizeSession({
              sessionId: id, expectedRevision: revision, status, endedAt: Date.now(),
              ...(draft && { feedback: {
                mainBlockEffort: current.feedback?.mainBlockEffort ?? 'unknown',
                pain: true, painExerciseIds: current.feedback?.painExerciseIds ?? [],
                earlyFinishReason: 'pain', userNote: current.feedback?.userNote ?? '',
              } }),
            })
            showSummary(result.id)
          })}>Сохранить итог</button>
          {finishingEarly && <button type="button" className="secondary" disabled={busy}
            onClick={() => { setFinishingEarly(false); setIssue(undefined) }}>
            {draft ? 'Вернуться к выбору упражнений' : backLabel}
          </button>}
          {phase === 'feedback' && !finishingEarly && painButton()}
        </>
      )
    }

    if (draft) return <>{painSelection(draft)}{finishEarlyButton()}</>

    const set = planSnapshot.sets.find(({ id }) => id === session.currentSetId)
    const blocked = set && isRestrictedExercise(set.exerciseId, readiness.blockedExerciseIds)
    const restrictionMessage = controlTestRestriction ??
      (blocked ? 'Текущий подход заблокирован из-за активной отметки боли' : undefined)
    if (session.status === 'paused' || restrictionMessage) return (
      <>
        <h2>Тренировка на паузе</h2>
        {restrictionMessage ? <p>{restrictionMessage}.</p> : (
          <button type="button" disabled={busy} onClick={() => run(async () => {
            await repository.setPaused(id, revision, false, Date.now())
            await refreshWorkout(id)
          })}>Продолжить тренировку</button>
        )}
        {finishEarlyButton()}
        {painButton()}
        {painRestrictions()}
      </>
    )

    const warmup = resolveWarmup(planSnapshot.catalogVersion)
    if (!warmup) return <p role="alert">Версия каталога этой тренировки недоступна.</p>

    const enterSet = () => run(async () => {
      await repository.enterSet(id, revision, Date.now())
      await refreshWorkout(id)
    })
    const pauseButton = <button type="button" className="secondary" disabled={busy} onClick={() => run(async () => {
      await repository.setPaused(id, revision, true, Date.now())
      await refreshWorkout(id)
    })}>Пауза тренировки</button>

    if (phase === 'warmup') return (
      <>
        <h2>{warmup.nameRu}</h2>
        <p>{warmup.instructionsRu}</p>
        <p>Всего повторений: {total}</p>
        <button type="button" disabled={busy} onClick={enterSet}>Разминка выполнена</button>
        {pauseButton}
        {painButton()}
      </>
    )

    if (!set || (phase === 'rest' && !timer)) return <p role="alert">Не удалось восстановить текущий подход.</p>

    const record = (actual: number | null, skipTouch?: SkipTouch) => {
      return run(async () => {
        await repository.recordSet({ sessionId: id, setId: set.id, expectedRevision: revision, actual, formConfirmed: false }, Date.now())
        await refreshWorkout(id)
        recentSkip.current = skipTouch && { ...skipTouch, until: performance.now() + skipRepeatWindowMs }
      })
    }

    return (
      <>
        {hasExtras && <ExerciseLabel exerciseId={set.exerciseId} />}
        {phase === 'rest' && timer ? (
          <RestStep key={set.id} deadline={timer.restEndsAt} ordinal={set.ordinal} busy={busy} onStart={enterSet} />
        ) : (
          <SetStep key={set.id} ordinal={set.ordinal} count={planSnapshot.sets.length} target={set.targetReps} busy={busy}
            exerciseLabelId={hasExtras ? 'current-exercise' : undefined}
            instructions={exerciseInstructions(set.exerciseId)}
            onConfirm={record} onSkip={set.exerciseId === pullUpId ? undefined : (touch) => record(null, touch)} />
        )}
        <p>{hasExtras ? 'Всего подтягиваний' : 'Всего повторений'}: {total}</p>
        {finishEarlyButton()}
        {pauseButton}
        {painButton()}
      </>
    )
  }

  function todayContent() {
    if (!profile && !settingUp) return (
      <>
        <p>План тренировки пока недоступен.</p>
        <button type="button" onClick={() => setSettingUp(true)}>Настроить профиль</button>
      </>
    )
    if (!profile) return <ProfileSetup busy={busy} onSave={setup} />
    if (draft) return painSelection(draft)

    const plan = getProfilePlan(profile, calibration)
    const hasEquipment = supportsPullUps(profile)
    const mainBlocked = isRestrictedExercise(pullUpId, readiness.blockedExerciseIds)
    const extrasBlocked = optionalBlock.some(({ exercise }) => isRestrictedExercise(exercise.id, readiness.blockedExerciseIds))
    if (plan?.kind !== 'plan' || !hasEquipment) return (
      <>
        <h2>{plan?.kind === 'goal_complete' ? 'Цель достигнута' : 'Журнал тренировок'}</h2>
        {plan?.kind === 'plan' && !hasEquipment &&
          <p>Для старта нужен турник с подтверждённой нагрузкой в висе.</p>}
        {!plan && <p>План тренировки пока недоступен.</p>}
        <Link to="/progress">Открыть журнал</Link>
        {painRestrictions()}
        {readiness.restrictions.length > 0 && painButton()}
        <ProfileDetails profile={profile} calibration={calibration} />
      </>
    )
    if (mainBlocked) return (
      <>
        <h2>План тренировки приостановлен</h2>
        <p>В плане есть упражнения с активным ограничением из-за боли.</p>
        {painRestrictions()}
        {painButton()}
        <ProfileDetails profile={profile} calibration={calibration} />
      </>
    )
    if (template && !(template === 'withExtras' && extrasBlocked)) return (
      <>
        <h2>Как вы себя чувствуете?</h2>
        {template === 'withExtras' ? (
          <>
            <OptionalBlock />
            <p>Подтвердите, что вам подходят эти упражнения и нагрузка.</p>
          </>
        ) : <p>Без дополнительных упражнений</p>}
        <button type="button" disabled={busy} onClick={() => confirmReadiness('ready')}>Готов</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => confirmReadiness('tired')}>Устал</button>
        {painButton()}
        <button type="button" className="secondary" disabled={busy}
          onClick={() => { setTemplate(undefined); setIssue(undefined) }}>Назад</button>
      </>
    )
    return (
      <>
        <h2>Подтягивания</h2>
        <p>Для тренировки нужен турник.</p>
        <p>{plan.sets.length} подходов по {plan.sets[0]} {plan.sets[0] === 1 ? 'повторению' : 'повторения'}</p>
        <p>Отдых между подходами: {plan.restSeconds} секунд</p>
        <strong id="main-plan">Без дополнительных упражнений</strong>
        <p>Длительность — {(plan.sets.length - 1) * plan.restSeconds / 60} мин отдыха плюс время на разминку и подходы.</p>
        <button type="button" aria-describedby="main-plan" disabled={busy} onClick={() => setTemplate('main')}>Начать</button>
        {extrasBlocked ? <p>План с дополнениями приостановлен из-за активного ограничения.</p> : (
          <>
            <strong>15–25 минут с дополнениями</strong>
            <OptionalBlock />
            <button type="button" className="secondary" disabled={busy}
              onClick={() => setTemplate('withExtras')}>Начать с дополнениями</button>
          </>
        )}
        {painRestrictions()}
        <ProfileDetails profile={profile} calibration={calibration} />
      </>
    )
  }

  return (
    <section className="workout-card">
      {workout ? workoutContent(workout) : todayContent()}
      {issue && <p role="alert">{issue.message}</p>}
      {issue?.conflict && (
        <button type="button" className="secondary" disabled={busy}
          onClick={() => run(refreshState, 'Не удалось обновить состояние тренировки.')}>Обновить состояние</button>
      )}
    </section>
  )
}

function ExerciseLabel({ exerciseId }: { exerciseId: string }) {
  // Reveal the new task before paint without resetting scroll while the user enters reps.
  useLayoutEffect(() => {
    window.scrollTo(0, 0)
  }, [exerciseId])

  return <strong id="current-exercise">{exerciseName(exerciseId)}</strong>
}

function OptionalBlock() {
  return (
    <div>
      {optionalBlock.map(({ exercise, count, reps }) => (
        <p key={exercise.id}>{exercise.nameRu}&nbsp;{count}×{reps}</p>
      ))}
    </div>
  )
}

const suggestedSchedule: ScheduleSlot[] = [1, 3, 5].map((weekday) => ({ weekday, time: '19:00' }))
const scheduleWarning = 'В ближайшем цикле расписания между занятиями меньше 48 часов. Можно сохранить расписание или изменить дни и время.'

function hasScheduleConflict(schedule: readonly ScheduleSlot[], timezone: string) {
  try {
    return checkSchedule(schedule, timezone, Date.now())
  } catch {
    // Report unfinished or invalid slots when the user confirms the form.
    return false
  }
}

function ProfileSetup({ busy, onSave }: {
  busy: boolean
  onSave: (records: ReturnType<typeof createInitialProfile>) => void
}) {
  const [schedule, setSchedule] = useState(suggestedSchedule)
  const [scheduleCount, setScheduleCount] = useState(3)
  const [timezone, setTimezone] = useState('Europe/Moscow')
  const [equipment, setEquipment] = useState<string[]>(equipmentOptions.map(({ value }) => value))
  const [capabilities, setCapabilities] = useState<string[]>([equipmentOptions[0].capability])
  const [validationMessage, setValidationMessage] = useState('')
  const visibleSchedule = schedule.slice(0, scheduleCount)
  const scheduleConflict = hasScheduleConflict(visibleSchedule, timezone)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const numberField = (name: string) => {
      const value = String(fields.get(name) ?? '').trim()
      return value ? Number(value) : NaN
    }
    let records: ReturnType<typeof createInitialProfile>
    try {
      records = createInitialProfile({
        name: String(fields.get('name') ?? ''),
        timezone,
        maxReps: numberField('maxReps'),
        goalReps: numberField('goalReps'),
        equipment,
        capabilities,
        schedule: visibleSchedule,
      }, Date.now())
    } catch (error) {
      setValidationMessage(error instanceof RangeError ? error.message : 'Проверьте значения профиля.')
      return
    }
    setValidationMessage('')
    onSave(records)
  }

  function updateSlot(index: number, patch: Partial<ScheduleSlot>) {
    setSchedule((previous) => previous.map((slot, position) => position === index ? { ...slot, ...patch } : slot))
  }

  return (
    <>
      <h2>Настройка тренировки</h2>
      <form className="workout-form" noValidate onSubmit={submit} onChange={() => setValidationMessage('')}>
        <label htmlFor="profile-name">Имя</label>
        <input id="profile-name" name="name" defaultValue="Локальный профиль" required />
        <label htmlFor="profile-max">Текущий максимум, со слов пользователя</label>
        <input id="profile-max" name="maxReps" type="number" min="0" step="1" defaultValue="3" required />
        <label htmlFor="profile-goal">Цель по подтягиваниям</label>
        <input id="profile-goal" name="goalReps" type="number" min="1" step="1" defaultValue="10" required />
        <label htmlFor="profile-timezone">Часовой пояс</label>
        <input id="profile-timezone" value={timezone} onChange={(event) => setTimezone(event.target.value)} required />
        <fieldset className="workout-form" style={{ minInlineSize: 0 }}>
          <legend>Оборудование и возможности</legend>
          {equipmentOptions.map(({ value, name, label, capability }) => (
            <div key={value} className="workout-form">
              <SetupCheckbox checked={equipment.includes(value)} onChange={(checked) => {
                setEquipment((previous) => checked ? [...previous, value] : previous.filter((item) => item !== value))
                if (!checked) setCapabilities((previous) => previous.filter((item) => item !== capability))
              }}>{name}</SetupCheckbox>
              <SetupCheckbox checked={capabilities.includes(capability)} disabled={!equipment.includes(value)}
                onChange={(checked) => setCapabilities((previous) =>
                  checked ? [...previous, capability] : previous.filter((item) => item !== capability))}>
                {label}
              </SetupCheckbox>
            </div>
          ))}
        </fieldset>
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
        {validationMessage && <p role="alert">{validationMessage}</p>}
        <button type="submit" disabled={busy}>Сохранить профиль</button>
      </form>
    </>
  )
}

const scheduleSelectStyle = { font: 'inherit', minHeight: 44, minInlineSize: 0 }

function SetupCheckbox({ checked, onChange, disabled, children }: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  children: string
}) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
      <input type="checkbox" checked={checked} disabled={disabled}
        onChange={(event) => onChange(event.target.checked)} />
      <span>{children}</span>
    </label>
  )
}

function ProfileDetails({ profile, calibration }: { profile: Profile; calibration: Calibration | undefined }) {
  const schedule = readInitialSchedule(profile)
  const equipment = equipmentOptions.filter(({ value }) => profile.equipment.includes(value))
  return (
    <>
      <h3 style={{ margin: 0 }}>Профиль {profile.name}</h3>
      {calibration && (
        <p>{calibration.maxReps} из {profile.goalReps}. Источник результата — {calibration.source === 'initial'
          ? 'со слов пользователя' : 'контрольный тест'}.</p>
      )}
      <p>Часовой пояс: {profile.timezone}</p>
      <p>Оборудование: {equipment.map(({ name }) => name).join(', ') || 'не указано'}</p>
      <p>Подтверждённые возможности: {equipment
        .filter(({ capability }) => profile.capabilities.includes(capability))
        .map(({ capability }) => capability).join(', ') || 'не указаны'}</p>
      {schedule.length > 0 && (
        <>
          <p>Занятий в неделю: {schedule.length}. {schedule.map(({ weekday, time }) =>
            `${weekdayOptions.find(({ value }) => value === weekday)?.label} ${time}`).join(', ')}</p>
          {hasScheduleConflict(schedule, profile.timezone) && <p role="status">{scheduleWarning}</p>}
        </>
      )}
    </>
  )
}
