import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router'
import {
  WorkoutConflictError, WorkoutOwnershipError, WorkoutRepository, type Calibration, type Feedback, type Profile,
} from '../storage/workoutRepository'
import { PainRestrictions, PainSelection } from './ReadinessControls'
import { controlTestRestrictionMessage, isRestrictedExercise, summarizeReadiness, type ReadinessState } from './readiness'
import { resolveWarmup } from '../catalog'
import {
  buildInitialSnapshot, checkSchedule, createInitialProfile, equipmentOptions, exerciseInstructions, exerciseName,
  getProfilePlan, nextTrainingSlot, optionalBlock, pullUpId, readInitialSchedule, supportsPullUps, weekdayOptions, workoutLocalDate,
  type ScheduleSlot, type WorkoutTemplate,
} from './stageA'
import { recommendToday, type Program } from './recommendation'
import { recoveryDeadline } from './progression'
import { bestObservedSet, canTest, testSnapshot } from './controlTest'
import { getResult } from './result'
import { type Workout, WorkoutResult } from './WorkoutResult'
import { isTouchClick, RestStep, SetStep, useRestClock, type SkipTouch } from './WorkoutSteps'

const repeatWindowMs = 300
const repeatRadiusPx = 12
const readerRefreshMs = 500
const initialReadiness = summarizeReadiness([])

type TodayData = {
  repository: WorkoutRepository
  readiness: ReadinessState
  profile?: Profile
  calibration?: Calibration
  workout?: Workout
  writeToken?: string
}

async function loadToday(
  repository: WorkoutRepository,
  known: { profileId?: string; sessionId?: string } = {},
): Promise<TodayData> {
  if (known.profileId) return { repository, ...await repository.readToday(known.profileId, known.sessionId) }

  const profile = await repository.getProfile()
  if (!profile) return { repository, readiness: initialReadiness }

  const [calibration, snapshot] = await Promise.all([
    repository.getCalibration(profile.currentCalibrationId),
    repository.readToday(profile.id),
  ])
  return { repository, profile, calibration, ...snapshot }
}

async function openToday(repository: WorkoutRepository): Promise<TodayData> {
  await repository.open()
  const data = await loadToday(repository)
  if (!data.workout) return data
  const { id, profileId } = data.workout.session
  const writeToken = await repository.restoreWriteAccess(profileId, id).catch(() => undefined)
  return writeToken ? { ...data, ...await repository.readToday(profileId, id), writeToken } : data
}

export function Today() {
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<'loading' | 'failed'>('loading')
  const [data, setData] = useState<TodayData>()

  useEffect(() => {
    const repository = new WorkoutRepository()
    let current = true
    openToday(repository).then(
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
  const restClock = useRestClock(workout?.timer)
  const [readiness, setReadiness] = useState(initial.readiness)
  const { draft, restrictions, blockedExerciseIds } = readiness
  const [writeToken, setWriteToken] = useState(initial.writeToken)
  const [writeAvailable, setWriteAvailable] = useState(false)
  const [settingUp, setSettingUp] = useState(false)
  const [choice, setChoice] = useState<{ template: WorkoutTemplate | 'test'; checkCount: number; tired: boolean }>()
  const [restSaved, setRestSaved] = useState(false)
  const [program, setProgram] = useState<Program>()
  const [effortDraft, setEffortDraft] = useState<{
    sessionId: string
    revision: number
    value: Feedback['mainBlockEffort']
  }>()
  const [reason, setReason] = useState('')
  const [finishingEarly, setFinishingEarly] = useState(false)
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<{ message: string; conflict: boolean }>()
  const [resumeRequest, requestResume] = useState(0)
  const choiceHeading = useRef<HTMLHeadingElement>(null)
  const writing = useRef(false)
  const recentPress = useRef<(SkipTouch & { until: number; touchOnly?: boolean }) | undefined>(undefined)
  const writeSequence = useRef(0)
  const readResumeRequest = useRef(0)
  const navigate = useNavigate()
  const profileId = profile?.id
  const sessionId = workout?.session.id
  const sessionRevision = workout?.session.revision
  const canWrite = Boolean(writeToken && profileId && repository.getWriteToken(profileId) === writeToken)
  const commandToken = canWrite ? writeToken ?? null : null
  const blocked = busy || !canWrite
  const painBusy = workout ? blocked : busy

  useEffect(() => {
    if (!profileId || sessionId) return
    const subscription = repository.observeProgram(profileId).subscribe({
      next({ profile, calibration, program }) {
        setProfile(profile)
        setCalibration(calibration)
        setProgram(program)
      },
      error() {
        setProgram(undefined)
        setIssue({ message: 'Не удалось прочитать историю. Откройте «Сегодня» ещё раз.', conflict: false })
      },
    })
    return () => subscription.unsubscribe()
  }, [repository, profileId, sessionId])

  const now = Date.now()
  const testAvailable = profile && calibration && program && !workout &&
    canTest(profile, calibration, readiness, program.history, now)
  const template = choice?.checkCount === readiness.checkCount && (choice.template !== 'test' || testAvailable)
    ? choice.template : undefined
  const recordReps = !workout && program ? bestObservedSet(program.history) : undefined
  const recommendation = profile && calibration && program && !workout
    ? recommendToday(profile, calibration, readiness, program, now) : undefined

  useLayoutEffect(() => {
    // A reused button (Back → Ready) must not receive the next Enter or Space.
    choiceHeading.current?.focus({ preventScroll: true })
  }, [choice])

  useEffect(() => {
    // The setup form can leave the plan above the viewport on mobile.
    if (profileId) window.scrollTo(0, 0)
  }, [profileId, template, choice?.tired, draft?.id])

  useEffect(() => {
    function blockRepeatedPress(event: MouseEvent) {
      const previous = recentPress.current
      if (!previous || performance.now() >= previous.until) return
      if (previous.touchOnly ? !isTouchClick(event) : event.detail === 0) return
      const { clientX, clientY } = event
      const { left, top, right, bottom } = previous.area
      const insideOldButton = clientX >= left && clientX < right && clientY >= top && clientY < bottom
      const nearOriginalTouch = Math.hypot(clientX - previous.clientX, clientY - previous.clientY) <= repeatRadiusPx
      if (!insideOldButton && !nearOriginalTouch) return

      // The next screen can place a different control where the previous button was.
      event.preventDefault()
      event.stopPropagation()
    }

    window.addEventListener('click', blockRepeatedPress, true)
    return () => window.removeEventListener('click', blockRepeatedPress, true)
  }, [])

  useEffect(() => {
    if (!profileId) return
    // Pain must interrupt even a hidden tab. Let concurrent Ready clicks
    // finish before the normal reader refresh replaces the form. Both
    // start and rest still check the answer count in their transaction.
    const observed = ({ draft, restrictions }: ReadinessState) => JSON.stringify({ draft, restrictions })
    let previous = observed(initial.readiness)
    const subscription = repository.observeReadiness(profileId).subscribe({
      next(state) {
        const updated = observed(state)
        if (previous === updated) return
        previous = updated
        requestResume((value) => value + 1)
      },
      error() {
        requestResume((value) => value + 1)
      },
    })
    return () => subscription.unsubscribe()
  }, [repository, profileId, initial.readiness])

  useEffect(() => {
    const requestVisibleSnapshot = () => {
      if (document.visibilityState === 'visible') requestResume((previous) => previous + 1)
    }
    // Poll readers so a crashed owner does not have to send a release message.
    // The owner retains its form and retry state until its own operation settles.
    const interval = canWrite ? undefined : window.setInterval(requestVisibleSnapshot, readerRefreshMs)
    if (!canWrite && sessionId) requestVisibleSnapshot()
    document.addEventListener('visibilitychange', requestVisibleSnapshot)
    window.addEventListener('focus', requestVisibleSnapshot)
    window.addEventListener('pageshow', requestVisibleSnapshot)
    return () => {
      if (interval !== undefined) window.clearInterval(interval)
      document.removeEventListener('visibilitychange', requestVisibleSnapshot)
      window.removeEventListener('focus', requestVisibleSnapshot)
      window.removeEventListener('pageshow', requestVisibleSnapshot)
    }
  }, [canWrite, sessionId])

  useEffect(() => {
    if (busy || writing.current || resumeRequest === readResumeRequest.current) return
    let current = true
    const writeAtStart = writeSequence.current
    const availability = profileId && !canWrite
      ? repository.isWriteAvailable(profileId).catch(() => false)
      : Promise.resolve(false)
    void Promise.all([loadToday(repository, { profileId, sessionId }), availability]).then(([data, available]) => {
      if (!current) return
      // A local operation may have started before React committed the busy state.
      if (writeSequence.current !== writeAtStart) {
        requestResume((previous) => previous + 1)
        return
      }
      readResumeRequest.current = resumeRequest
      setWriteAvailable(available)
      const { profile, calibration, workout: result } = data
      if (profile) {
        setProfile(profile)
        setCalibration(calibration)
        setSettingUp(false)
        setIssue(undefined)
      }
      setReadiness(data.readiness)
      if (data.readiness.draft) {
        setChoice(undefined)
        if (!result) {
          setWorkout(undefined)
          setWriteToken(undefined)
        }
      }
      if (!result || (result.session.id === sessionId && sessionRevision !== undefined &&
          result.session.revision <= sessionRevision)) return

      setIssue(undefined)
      setChoice(undefined)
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
  }, [busy, canWrite, navigate, profileId, repository, resumeRequest, sessionId, sessionRevision])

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

  function takeOver(current: Workout) {
    return run(async () => {
      const { id, profileId } = current.session
      const token = await repository.claimWriteAccess(profileId, id)
      await refreshWorkout(id)
      if (!token) {
        setWriteAvailable(false)
        return
      }
      setFinishingEarly(false)
      recentPress.current = undefined
      setWriteToken(token)
    }, 'Не удалось получить право записи.')
  }

  function setup({ profile, calibration }: ReturnType<typeof createInitialProfile>) {
    return run(async () => {
      const existing = await repository.getProfile()
      if (existing) {
        const data = await loadToday(repository)
        setProfile(data.profile)
        setCalibration(data.calibration)
        setWorkout(data.workout)
        setReadiness(data.readiness)
        return
      }
      await repository.saveProfile(profile, calibration)
      setProfile(profile)
      setCalibration(calibration)
    })
  }

  function showRestChoice(tired: boolean, event: React.MouseEvent<HTMLButtonElement>) {
    if (!choice) return
    // A repeat can hit Pain on the way in or Ready on the way back.
    const { detail, clientX, clientY, currentTarget } = event
    recentPress.current = detail > 0 ? {
      clientX, clientY, area: currentTarget.getBoundingClientRect(), until: performance.now() + repeatWindowMs,
    } : undefined
    if (!tired) setIssue(undefined)
    setChoice({ ...choice, tired })
  }

  function askReadiness(template: WorkoutTemplate | 'test') {
    recentPress.current = undefined
    setIssue(undefined)
    setRestSaved(false)
    setChoice({ template, checkCount: readiness.checkCount, tired: false })
  }

  function confirmRest() {
    if (!template || !choice?.tired || !profileId) return
    return run(async () => {
      await repository.saveRest(profileId, choice.checkCount, Date.now())
      setReadiness({ ...readiness, checkCount: choice.checkCount + 1 })
      setChoice(undefined)
      setRestSaved(true)
    })
  }

  function confirmReadiness() {
    if (!template || !choice || !profile || !calibration || !supportsPullUps(profile)) return
    const selected = choice.tired ? 'quick' : template
    const plan = recommendation?.decision.action === 'keep' ? recommendation.current : undefined
    if (selected !== 'test' && !plan) return
    return run(async () => {
      const open = await repository.getOpenSession(profile.id)
      if (open) {
        await refreshWorkout(open.id)
      } else {
        const now = Date.now()
        const readinessCheckId = crypto.randomUUID()
        const id = crypto.randomUUID()
        try {
          const session = await repository.startSession({
            id, profileId: profile.id, mode: selected === 'test' || selected === 'quick' ? selected : 'standard',
            slotId: null, readinessCheckId, startedAt: now,
            timezoneAtStart: profile.timezone, localDate: workoutLocalDate(now, profile.timezone),
            planSnapshot: selected === 'test' ? testSnapshot(calibration, id) :
              buildInitialSnapshot(calibration, plan!, id, selected),
          }, { id: readinessCheckId, checkedAt: now, readiness: choice.tired ? 'tired' : 'ready', painExerciseIds: [], resolvedPainEventIds: [] }, choice.checkCount)
          // The fatigue answer no longer shares a screen with the start controls.
          recentPress.current = undefined
          setWriteToken(repository.getWriteToken(profile.id))
          setWorkout({ session, sets: [], timer: undefined, feedback: undefined })
        } catch (error) {
          if (!(error instanceof WorkoutOwnershipError)) throw error
          const winner = await repository.getOpenSession(profile.id)
          if (!winner) throw error
          await refreshWorkout(winner.id)
        }
      }
      setChoice(undefined)
    })
  }

  function changePain(operation: (id: string) => Promise<void>) {
    return run(async () => {
      if (!profileId) return
      await operation(profileId)
      const snapshot = await repository.readToday(profileId)
      setReadiness(snapshot.readiness)
      setWorkout(snapshot.workout)
      setChoice(undefined)
      setFinishingEarly(false)
      if (!snapshot.workout) setWriteToken(undefined)
    })
  }

  function changePause(current: Workout, paused: boolean) {
    return run(async () => {
      const { id, revision } = current.session
      await repository.setPaused(id, revision, paused, Date.now(), commandToken)
      setFinishingEarly(false)
      await refreshWorkout(id)
    })
  }

  function workoutContent(current: Workout) {
    const { session, timer } = current
    const { id, revision, phase, planSnapshot } = session
    const warmup = resolveWarmup(planSnapshot.catalogVersion)
    if (!warmup) return <p role="alert">Версия каталога этой тренировки недоступна.</p>

    const ending = finishingEarly && canWrite
    if (draft && !ending) return painSelection()
    const controlRestriction = controlTestRestrictionMessage(session.mode, readiness)
    const stopped = phase === 'feedback' && current.feedback?.pain
    if (session.status === 'paused' && !ending && !stopped) {
      const next = planSnapshot.sets.find(({ id }) => id === session.currentSetId)
      return (
        <>
          <h2>Тренировка на паузе</h2>
          {controlRestriction ? <p>{controlRestriction}</p> : (
            <>
              {phase === 'rest' && timer && next && (
                <RestStep clock={restClock} ordinal={next.ordinal} busy onStart={() => {}} />
              )}
              <button type="button" disabled={blocked} onClick={() => changePause(current, false)}>
                Продолжить тренировку
              </button>
            </>
          )}
          {current.feedback?.pain && finishEarlyButton()}
        </>
      )
    }

    const enterSet = () => run(async () => {
      await repository.enterSet(id, revision, Date.now(), commandToken)
      await refreshWorkout(id)
    })

    const { confirmed, hasExtras, total } = getResult(current)
    if (!ending && phase === 'warmup') return (
      <>
        {session.mode === 'test' && <strong>Контрольный тест · один подход после разминки</strong>}
        <h2>{warmup.nameRu}</h2>
        <p>{warmup.instructionsRu}</p>
        <p>Всего повторений: {total}</p>
        <button type="button" disabled={blocked} onClick={enterSet}>Разминка выполнена</button>
        {session.mode === 'test' && finishEarlyButton()}
      </>
    )

    if (phase === 'summary') return <button type="button" onClick={() => showSummary(id)}>Открыть сохранённый результат</button>

    if (phase === 'feedback' || ending) {
      const effort = effortDraft?.sessionId === id && effortDraft.revision === revision ? effortDraft.value : undefined
      const heading = confirmed === planSnapshot.sets.length ? 'Все подходы подтверждены' : 'Подходы завершены'
      return (
        <>
          <h2>{phase === 'feedback' ? heading : 'Досрочное завершение'}</h2>
          <p>Итог ещё не сохранён.</p>
          <WorkoutResult workout={current} />
          {ending && !draft && !current.feedback?.earlyFinishReason && (
            <label className="workout-form">Причина досрочного завершения (необязательно)
              <input value={reason} maxLength={120} onChange={event => setReason(event.target.value)} />
            </label>
          )}
          {current.sets.some(set => set.exerciseId === pullUpId && set.attempted) &&
            <label className="workout-form">Как дались подтягивания?
              <select value={effort ?? ''} disabled={blocked} style={scheduleSelectStyle}
                onChange={event => setEffortDraft({
                  sessionId: id, revision, value: event.target.value as Feedback['mainBlockEffort'],
                })}>
                <option value="" disabled>Без оценки</option>
                <option value="easy">Легко</option>
                <option value="normal">Нормально</option>
                <option value="hard">Тяжело</option>
                <option value="unknown">Не уверен</option>
              </select>
              <span>«Легко» — во всех подходах сохранили технику и могли сделать ещё хотя бы два повторения.</span>
            </label>}
          {session.mode === 'test' && confirmed > 0 && !effort && <p>Оцените подход, чтобы сохранить контрольный результат.</p>}
          <button type="button" disabled={blocked || (session.mode === 'test' && confirmed > 0 && !effort)} onClick={() => run(async () => {
            const result = await repository.finalizeSession({
              sessionId: id, expectedRevision: revision, endedAt: Date.now(),
              feedback: draft || effort || (ending && reason.trim()) ? {
                pain: false, painExerciseIds: [], userNote: '',
                ...current.feedback,
                mainBlockEffort: effort ?? current.feedback?.mainBlockEffort ?? 'unknown',
                earlyFinishReason: draft ? 'pain' : (ending && reason.trim()) || current.feedback?.earlyFinishReason || null,
              } : undefined,
            }, commandToken)
            showSummary(result.id)
          })}>Сохранить итог</button>
          {finishingEarly && <button type="button" className="secondary" disabled={blocked}
            onClick={() => { setFinishingEarly(false); setEffortDraft(undefined); setIssue(undefined) }}>
            {draft ? 'Вернуться к выбору' : session.status === 'paused' ? 'Вернуться к паузе' : 'Продолжить тренировку'}
          </button>}
        </>
      )
    }

    const set = planSnapshot.sets.find(({ id }) => id === session.currentSetId)
    if (!set || (phase === 'rest' && !timer)) return <p role="alert">Не удалось восстановить текущий подход.</p>

    const record = (actual: number | null, formConfirmed: boolean, skipTouch?: SkipTouch) => {
      return run(async () => {
        await repository.recordSet({ sessionId: id, setId: set.id, expectedRevision: revision, actual, formConfirmed }, Date.now(), commandToken)
        await refreshWorkout(id)
        recentPress.current = skipTouch && { ...skipTouch, touchOnly: true, until: performance.now() + repeatWindowMs }
      })
    }

    return (
      <>
        {hasExtras && <ExerciseLabel exerciseId={set.exerciseId} />}
        {phase === 'rest' && timer ? (
          <RestStep key={set.id} clock={restClock} ordinal={set.ordinal} busy={blocked} onStart={enterSet}
            onChange={(change) => run(async () => {
              await repository.changeRest(id, revision, change, Date.now(), commandToken)
              await refreshWorkout(id)
              restClock.acknowledge()
            })} />
        ) : (
          <SetStep key={set.id} ordinal={set.ordinal} count={planSnapshot.sets.length} target={set.targetReps} busy={blocked}
            exerciseLabelId={hasExtras ? 'current-exercise' : undefined}
            instructions={exerciseInstructions(set.exerciseId)}
            controlTest={session.mode === 'test'}
            checkForm={set.exerciseId === pullUpId} onConfirm={record}
            onSkip={set.exerciseId === pullUpId ? undefined : (touch) => record(null, false, touch)} />
        )}
        <p>{hasExtras ? 'Всего подтягиваний' : 'Всего повторений'}: {total}</p>
        {finishEarlyButton()}
      </>
    )
  }

  function finishEarlyButton() {
    return <button type="button" className="secondary" disabled={blocked}
      onClick={() => { setReason(''); setFinishingEarly(true); setIssue(undefined) }}>Завершить досрочно</button>
  }

  function painSelection() {
    if (!draft) return null
    return (
      <>
        <PainSelection draft={draft} busy={painBusy}
          onSelect={(exercise, selected) => changePain((id) =>
            repository.selectPainExercise(id, draft.id, exercise, selected, commandToken))}
          onConfirm={(exercises) => changePain((id) =>
            repository.confirmPainDraft(id, draft.id, exercises, commandToken))} />
        {workout && finishEarlyButton()}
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
    const initialPlan = getProfilePlan(profile, calibration)
    if (draft) return painSelection()
    const planForStart = recommendation?.decision.action === 'keep' ? recommendation.current : undefined
    const quick = planForStart && <p>Короткая тренировка на 5–7 минут — разминка и два подхода ({planForStart.sets.slice(0, 2).join(' · ')}) с отдыхом {planForStart.restSeconds} секунд.</p>
    const extrasBlocked = optionalBlock.some(({ exercise }) => isRestrictedExercise(exercise.id, blockedExerciseIds))
    const selected = template === 'test' ? testAvailable : template && planForStart && supportsPullUps(profile) &&
      (template !== 'withExtras' || !extrasBlocked)
    const pending = recommendation?.decision
    const planComparison = recommendation && pending?.nextSets &&
      (pending.action === 'increase' || pending.action === 'decrease') && (
        <>
          <p>{pending.reason}</p>
          <p>Текущий план — {recommendation.current.sets.join(' · ')}</p>
          <p>Предлагаем — {pending.nextSets.join(' · ')}</p>
        </>
      )
    const choosePlan = (accept: boolean, nextTemplate?: WorkoutTemplate) => run(async () => {
      if (!pending) return
      await repository.decidePlan(profile.id, pending, accept ? 'accepted' : 'dismissed', Date.now())
      if (nextTemplate) askReadiness(nextTemplate)
    })
    if (selected && choice?.tired) return (
      <>
        <h2 ref={choiceHeading} tabIndex={-1}>Хотите отдохнуть?</h2>
        <p>При выборе отдыха сохраним отметку «Устал». Тренировка не начнётся.</p>
        <button type="button" disabled={busy} onClick={confirmRest}>Отдохнуть</button>
        {planComparison && restrictions.length === 0 && <>
          <p>Для короткой тренировки на 5–7 минут выберите план. После разминки выполните первые два подхода.</p>
          {planComparison}
          <button type="button" disabled={busy} onClick={() => choosePlan(true)}>Принять предложенный план</button>
          <button type="button" className="secondary" disabled={busy}
            onClick={() => choosePlan(false)}>Оставить прежний план</button>
        </>}
        {quick && restrictions.length === 0 && <>
          {quick}
          <button type="button" className="secondary" disabled={busy} onClick={confirmReadiness}>Начать короткую</button>
        </>}
        <button type="button" className="secondary" disabled={busy}
          onClick={(event) => showRestChoice(false, event)}>Назад</button>
      </>
    )
    if (selected && choice) return (
      <>
        <h2 ref={choiceHeading} tabIndex={-1}>Как вы себя чувствуете?</h2>
        {template === 'test' ? (
          <p>Контрольный тест заменит обычные подходы. После разминки выполните один подход до последнего чистого повторения. Не нужно пробовать до отказа.</p>
        ) : template === 'quick' ? quick : template === 'withExtras' ? (
          <>
            <OptionalBlock />
            <p>Подтвердите, что вам подходят эти упражнения и нагрузка.</p>
          </>
        ) : <p>Без дополнительных упражнений</p>}
        <p>Нажмите «Готов», если чувствуете себя хорошо и у вас ничего не болит.</p>
        <button type="button" disabled={busy} onClick={confirmReadiness}>Готов</button>
        <button type="button" className="secondary" disabled={busy}
          onClick={(event) => showRestChoice(true, event)}>Устал</button>
        <button type="button" className="secondary" disabled={busy}
          onClick={() => { setChoice(undefined); setIssue(undefined) }}>Назад</button>
      </>
    )
    const hasEquipment = supportsPullUps(profile)
    if (initialPlan?.kind !== 'plan' || !hasEquipment) return (
      <>
        <h2>{initialPlan?.kind === 'goal_complete' ? 'Цель достигнута' : 'Журнал тренировок'}</h2>
        {initialPlan?.kind === 'plan' && !hasEquipment &&
          <p>Для старта нужен турник с подтверждённой нагрузкой в висе.</p>}
        {!initialPlan && <p>План тренировки пока недоступен.</p>}
        <Link to="/progress">Открыть журнал</Link>
        <ProfileDetails profile={profile} calibration={calibration} />
      </>
    )
    if (isRestrictedExercise(pullUpId, blockedExerciseIds)) {
      return <p>Подтягивания временно недоступны из-за отметки боли.</p>
    }
    if (!recommendation || !program) return <p role="status">Проверяем историю тренировок…</p>
    const { current: plan, decision } = recommendation
    const slot = nextTrainingSlot(profile, now, recoveryDeadline(program.history))
    const format = (at: number) => new Date(Math.ceil(at / 60_000) * 60_000).toLocaleString('ru-RU', {
      timeZone: profile.timezone, dateStyle: 'short', timeStyle: 'short',
    })
    const schedule = slot && <p>Ближайшее занятие по расписанию — {format(slot.plannedAt)} ({profile.timezone}).
      {slot.suggestedAt > slot.plannedAt && ` С учётом отдыха начните не раньше ${format(slot.suggestedAt)}.`}</p>
    if (decision.action === 'rest' && decision.eligibleAfter) return (
      <>
        <h2>Подтягивания</h2>
        <strong>Время для восстановления</strong>
        {calibration?.source === 'test' && <ProfileDetails profile={profile} calibration={calibration} />}
        <p>{decision.reason} Можно начать с {format(Date.parse(decision.eligibleAfter))} ({profile.timezone}).</p>
        {schedule}
        <p>Сегодня можно отдохнуть или прогуляться.</p>
      </>
    )
    if (!decision.nextSets) return <p>{decision.reason}</p>
    if (decision.action === 'increase' || decision.action === 'decrease') {
      return (
        <>
          <h2>Изменить план подтягиваний?</h2>
          {planComparison}
          <p>Обычная тренировка без дополнений или короткая на 5–7 минут с первыми двумя подходами.
            Отдых — {plan.restSeconds} секунд. После выбора плана подтвердите самочувствие.</p>
          <button type="button" disabled={busy} onClick={() => choosePlan(true, 'main')}>Принять и начать</button>
          <button type="button" className="secondary" disabled={busy}
            onClick={() => choosePlan(true, 'quick')}>Принять и начать короткую</button>
          <button type="button" className="secondary" disabled={busy}
            onClick={() => choosePlan(false, 'main')}>Оставить прежний план</button>
          {schedule}
        </>
      )
    }
    return (
      <>
        <h2>Подтягивания</h2>
        <p>Для тренировки нужен турник.</p>
        {plan.sets.every(n => n === plan.sets[0])
          ? <p>{plan.sets.length} подходов по {plan.sets[0]} {plan.sets[0] === 1 ? 'повторению' : 'повторения'}</p>
          : <p>Повторения по подходам — {plan.sets.join(' · ')}</p>}
        <p>Отдых между подходами: {plan.restSeconds} секунд</p>
        <strong id="main-plan">Без дополнительных упражнений</strong>
        <p>Длительность — {(plan.sets.length - 1) * plan.restSeconds / 60} мин отдыха плюс время на разминку и подходы.</p>
        <button type="button" aria-describedby="main-plan" onClick={() => askReadiness('main')}>Начать</button>
        {!extrasBlocked && (
          <>
            <strong>15–25 минут с дополнениями</strong>
            <OptionalBlock />
            <button type="button" className="secondary" onClick={() => askReadiness('withExtras')}>Начать с дополнениями</button>
          </>
        )}
        {quick}
        <button type="button" className="secondary" onClick={() => askReadiness('quick')}>Короткая тренировка</button>
        <p>{decision.reason}</p>
        {schedule}
        <ProfileDetails profile={profile} calibration={calibration} />
      </>
    )
  }

  return (
    <section className="workout-card">
      {workout && !canWrite && workout.session.phase !== 'summary' && (
        <>
          <p aria-live="polite">{writeAvailable
            ? 'Режим просмотра. Здесь можно продолжить тренировку.'
            : 'Режим просмотра. Право записи пока недоступно.'}</p>
          <button type="button" disabled={busy || !writeAvailable} onClick={() => takeOver(workout)}>Продолжить здесь</button>
        </>
      )}
      {!workout && !draft && !template && restSaved && <p role="status">Отметка «Устал» сохранена. Вы выбрали отдых.</p>}
      {workout ? workoutContent(workout) : todayContent()}
      {!workout && !draft && !template && <>
        {testAvailable && <button type="button" className="secondary" disabled={busy}
          onClick={() => askReadiness('test')}>Пройти контрольный тест</button>}
        {recordReps !== undefined && <p>Рекорд в подтягиваниях за один подход — {recordReps}</p>}
      </>}
      {workout?.session.status === 'active' && (
        <button type="button" className="secondary" disabled={blocked} onClick={() => changePause(workout, true)}>Пауза</button>
      )}
      {profile && !draft && (
        <>
          <button type="button" className="secondary" disabled={busy}
            onClick={() => changePain((id) => repository.beginPainDraft(id, Date.now()))}>Есть боль</button>
          <PainRestrictions restrictions={restrictions} busy={painBusy}
            onResolve={(eventId) => changePain((id) =>
              repository.resolvePainEvent(id, eventId, Date.now(), commandToken))} />
        </>
      )}
      {issue && <p role="alert">{issue.message}</p>}
      {issue?.conflict && workout && (
        <button type="button" className="secondary" disabled={busy}
          onClick={() => run(() => refreshWorkout(workout.session.id), 'Не удалось обновить состояние тренировки.')}>Обновить состояние</button>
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