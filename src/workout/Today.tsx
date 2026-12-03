import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { WorkoutConflictError, WorkoutRepository, type Calibration, type Profile } from '../storage/workoutRepository'
import { resolveWarmup } from '../catalog'
import { approvedPlan, buildApprovedSnapshot, createApprovedProfile, supportsApprovedPlan, workoutLocalDate } from './stageA'
import { getResult, type Workout, WorkoutResult } from './WorkoutResult'
import { RestStep, SetStep } from './WorkoutSteps'

type TodayData = {
  repository: WorkoutRepository
  profile?: Profile
  calibration?: Calibration
  workout?: Workout
}

async function loadToday(
  repository: WorkoutRepository,
  known: { profileId?: string; sessionId?: string } = {},
): Promise<TodayData> {
  if (known.sessionId) return { repository, workout: await repository.readSession(known.sessionId) }
  if (known.profileId) return { repository, workout: await repository.readOpenSession(known.profileId) }

  const profile = await repository.getProfile()
  if (!profile) return { repository }

  const [calibration, workout] = await Promise.all([
    repository.getCalibration(profile.currentCalibrationId),
    repository.readOpenSession(profile.id),
  ])
  return { repository, profile, calibration, workout }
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
  const [settingUp, setSettingUp] = useState(false)
  const [checkingReadiness, setCheckingReadiness] = useState(false)
  const [finishingEarly, setFinishingEarly] = useState(false)
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<{ message: string; conflict: boolean }>()
  const [resumeRequest, requestResume] = useState(0)
  const writing = useRef(false)
  const writeSequence = useRef(0)
  const readResumeRequest = useRef(0)
  const navigate = useNavigate()
  const profileId = profile?.id
  const sessionId = workout?.session.id
  const sessionRevision = workout?.session.revision

  useEffect(() => {
    const requestVisibleSnapshot = () => {
      if (document.visibilityState === 'visible') requestResume((previous) => previous + 1)
    }
    document.addEventListener('visibilitychange', requestVisibleSnapshot)
    window.addEventListener('focus', requestVisibleSnapshot)
    return () => {
      document.removeEventListener('visibilitychange', requestVisibleSnapshot)
      window.removeEventListener('focus', requestVisibleSnapshot)
    }
  }, [])

  useEffect(() => {
    if (busy || writing.current || resumeRequest === readResumeRequest.current) return
    let current = true
    const writeAtStart = writeSequence.current
    void loadToday(repository, { profileId, sessionId }).then(({ profile, calibration, workout: result }) => {
      if (!current) return
      // A local operation may have started before React committed the busy state.
      if (writeSequence.current !== writeAtStart) {
        requestResume((previous) => previous + 1)
        return
      }
      readResumeRequest.current = resumeRequest
      if (profile) {
        setProfile(profile)
        setCalibration(calibration)
        setSettingUp(false)
        setIssue(undefined)
      }
      if (!result || (sessionRevision !== undefined && result.session.revision <= sessionRevision)) return

      setIssue(undefined)
      setCheckingReadiness(false)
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
    const result = await repository.readSession(sessionId)
    if (!result) throw new WorkoutConflictError('Тренировка не найдена')
    if (result.session.phase === 'summary') showSummary(result.session.id)
    else setWorkout(result)
  }

  function setup() {
    return run(async () => {
      const existing = await repository.getProfile()
      if (existing) {
        const data = await loadToday(repository)
        setProfile(data.profile)
        setCalibration(data.calibration)
        setWorkout(data.workout)
        return
      }
      const { profile, calibration } = createApprovedProfile(Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone)
      await repository.saveProfile(profile, calibration)
      setProfile(profile)
      setCalibration(calibration)
    })
  }

  function confirmReadiness() {
    if (!profile || !supportsApprovedPlan(profile, calibration)) return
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
          planSnapshot: buildApprovedSnapshot(calibration, id),
        }, { id: readinessCheckId, checkedAt: now, readiness: 'ready', painExerciseIds: [], resolvedPainEventIds: [] })
        setWorkout({ session, sets: [], timer: undefined, feedback: undefined })
      }
      setCheckingReadiness(false)
    })
  }

  function workoutContent(current: Workout) {
    const { session, timer } = current
    const { id, revision, phase, planSnapshot } = session
    const warmup = resolveWarmup(planSnapshot.catalogVersion)
    if (!warmup) return <p role="alert">Версия каталога этой тренировки недоступна.</p>

    if (session.status === 'paused') return (
      <>
        <h2>Тренировка на паузе</h2>
        <button type="button" disabled={busy} onClick={() => run(async () => {
          await repository.setPaused(id, revision, false, Date.now())
          await refreshWorkout(id)
        })}>Продолжить тренировку</button>
      </>
    )

    const enterSet = () => run(async () => {
      await repository.enterSet(id, revision, Date.now())
      await refreshWorkout(id)
    })

    if (phase === 'warmup') return (
      <>
        <h2>{warmup.nameRu}</h2>
        <p>{warmup.instructionsRu}</p>
        <p>Всего повторений: {getResult(current).total}</p>
        <button type="button" disabled={busy} onClick={enterSet}>Разминка выполнена</button>
      </>
    )

    if (phase === 'summary') return <button type="button" onClick={() => showSummary(id)}>Открыть сохранённый результат</button>

    if (phase === 'feedback' || finishingEarly) {
      const { confirmed, allTargetsMet } = getResult(current)
      const status = confirmed === 0 ? 'abandoned' : allTargetsMet ? 'completed' : 'partial'
      return (
        <>
          <h2>{phase === 'feedback' ? 'Все подходы подтверждены' : 'Досрочное завершение'}</h2>
          <p>Итог ещё не сохранён.</p>
          <WorkoutResult workout={current} />
          <button type="button" disabled={busy} onClick={() => run(async () => {
            const result = await repository.finalizeSession({
              sessionId: id, expectedRevision: revision, status, endedAt: Date.now(),
            })
            showSummary(result.id)
          })}>Сохранить итог</button>
          {finishingEarly && <button type="button" className="secondary" disabled={busy}
            onClick={() => { setFinishingEarly(false); setIssue(undefined) }}>Продолжить тренировку</button>}
        </>
      )
    }

    const set = planSnapshot.sets.find(({ id }) => id === session.currentSetId)
    if (!set || (phase === 'rest' && !timer)) return <p role="alert">Не удалось восстановить текущий подход.</p>

    return (
      <>
        {phase === 'rest' && timer ? (
          <RestStep key={set.id} deadline={timer.restEndsAt} ordinal={set.ordinal} busy={busy} onStart={enterSet} />
        ) : (
          <SetStep key={set.id} ordinal={set.ordinal} count={planSnapshot.sets.length} target={set.targetReps} busy={busy}
            onConfirm={(actual) => run(async () => {
              await repository.recordSet({ sessionId: id, setId: set.id, expectedRevision: revision, actual, formConfirmed: false }, Date.now())
              await refreshWorkout(id)
            })} />
        )}
        <p>Всего повторений: {getResult(current).total}</p>
        <button type="button" className="secondary" disabled={busy}
          onClick={() => { setFinishingEarly(true); setIssue(undefined) }}>Завершить досрочно</button>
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
    if (!profile) return (
      <>
        <h2>Настройка тренировки</h2>
        <p>Текущий максимум: {approvedPlan.maxReps}. Цель: {approvedPlan.goalReps}. Оборудование: турник.</p>
        <button type="button" disabled={busy} onClick={setup}>Сохранить профиль</button>
      </>
    )
    if (!supportsApprovedPlan(profile, calibration)) return <p>План тренировки пока недоступен.</p>
    if (checkingReadiness) return (
      <>
        <h2>Как вы себя чувствуете?</h2>
        <p>Нажмите «Готов», если чувствуете себя хорошо и у вас ничего не болит.</p>
        <button type="button" disabled={busy} onClick={confirmReadiness}>Готов</button>
        <button type="button" className="secondary" disabled={busy}
          onClick={() => { setCheckingReadiness(false); setIssue(undefined) }}>Назад</button>
      </>
    )
    return (
      <>
        <h2>Подтягивания</h2>
        <p>{approvedPlan.setCount} подходов по {approvedPlan.repsPerSet} повторению</p>
        <p>Отдых между подходами: {approvedPlan.restSeconds} секунд</p>
        <button type="button" onClick={() => setCheckingReadiness(true)}>Начать</button>
      </>
    )
  }

  return (
    <section className="workout-card">
      {workout ? workoutContent(workout) : todayContent()}
      {issue && <p role="alert">{issue.message}</p>}
      {issue?.conflict && workout && (
        <button type="button" className="secondary" disabled={busy}
          onClick={() => run(() => refreshWorkout(workout.session.id), 'Не удалось обновить состояние тренировки.')}>Обновить состояние</button>
      )}
    </section>
  )
}
