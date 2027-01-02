import { useLayoutEffect, useState } from 'react'
import { restExtensionSeconds, type RestChange, type TimerState } from '../storage/workoutRepository'

// Keep the clock sample while a pause or the early-finish form hides the controls.
// A new document has no comparable monotonic sample. Trust the stored deadline.
export function useRestClock(timer: TimerState | undefined) {
  const [remaining, setRemaining] = useState(0)
  const [clockChanged, setClockChanged] = useState(false)
  const deadline = timer?.restEndsAt
  const frozen = timer?.frozenRemainingMs

  useLayoutEffect(() => {
    setClockChanged(false)
    if (deadline === undefined) return
    if (frozen !== undefined) {
      setRemaining(Math.ceil(frozen / 1000))
      return
    }
    let previous: { wall: number; monotonic: number; hidden: boolean } | undefined
    const updateTime = () => {
      const now = Date.now()
      const monotonic = performance.now()
      if (previous) {
        const elapsed = monotonic - previous.monotonic
        const jump = now - previous.wall - elapsed
        // A stopped clock while hidden cannot distinguish sleep from a forward jump.
        const suspended = previous.hidden && elapsed === 0 && jump > 0
        // Date.now() records whole milliseconds. Its two samples can lose a fraction
        // of a millisecond in either direction relative to performance.now().
        if (!suspended && Math.ceil(Math.abs(jump)) >= 60_000) setClockChanged(true)
      }
      previous = { wall: now, monotonic, hidden: document.visibilityState === 'hidden' }
      setRemaining(Math.max(0, Math.ceil((deadline - now) / 1000)))
    }
    updateTime()
    const interval = window.setInterval(updateTime, 250)
    document.addEventListener('visibilitychange', updateTime)
    window.addEventListener('focus', updateTime)
    window.addEventListener('pageshow', updateTime)
    return () => {
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', updateTime)
      window.removeEventListener('focus', updateTime)
      window.removeEventListener('pageshow', updateTime)
    }
  }, [deadline, frozen, timer?.sessionId, timer?.restStartedAt])

  return { remaining, clockChanged, acknowledge: () => setClockChanged(false) }
}

export function RestStep({ clock, ordinal, busy, onStart, onChange }: {
  clock: ReturnType<typeof useRestClock>
  ordinal: number
  busy: boolean
  onStart: () => void
  onChange?: (change: RestChange) => void
}) {
  const { remaining, clockChanged, acknowledge } = clock
  const seconds = String(remaining % 60).padStart(2, '0')
  return (
    <>
      <h2>Отдых</h2>
      <p>Следующий подход: {ordinal}</p>
      <p role="timer" aria-label="Осталось отдыхать" className="workout-timer">{Math.floor(remaining / 60)}:{seconds}</p>
      {clockChanged && (
        <>
          <p role="status">Системное время изменилось. Проверьте остаток отдыха или перезапустите таймер.</p>
          {onChange && (
            <>
              <button type="button" className="secondary" disabled={busy} onClick={acknowledge}>Оставить текущий отсчёт</button>
              <button type="button" className="secondary" disabled={busy} onClick={() => onChange('restart')}>Перезапустить таймер</button>
            </>
          )}
        </>
      )}
      {remaining > 0 && onChange && !clockChanged && (
        <>
          <button type="button" className="secondary" disabled={busy} onClick={() => onChange('extend')}>
            Продлить на {restExtensionSeconds} с
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={() => onChange('skip')}>Пропустить отдых</button>
        </>
      )}
      {remaining === 0 && <button type="button" disabled={busy} onClick={onStart}>Можно начинать</button>}
    </>
  )
}

export function isTouchClick(event: MouseEvent): boolean {
  return 'pointerType' in event && event.pointerType === 'touch'
}

export type SkipTouch = {
  clientX: number
  clientY: number
  area: Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>
}

export function SetStep({ ordinal, count, target, exerciseLabelId, instructions, busy, checkForm, controlTest, onConfirm, onSkip }: {
  ordinal: number
  count: number
  target: number | null
  exerciseLabelId?: string
  instructions?: string
  busy: boolean
  controlTest?: boolean
  checkForm: boolean
  onConfirm: (reps: number, formConfirmed: boolean) => void
  onSkip?: (touch?: SkipTouch) => void
}) {
  const [formConfirmed, setFormConfirmed] = useState(false)
  const [value, setValue] = useState('')
  const reps = Number(value)
  const valid = value.trim() !== '' && Number.isSafeInteger(reps) && reps >= 0 && (!controlTest || reps === 0 || formConfirmed)

  return (
    <>
      <h2>Подход {ordinal} из {count}</h2>
      <p id="set-target">{controlTest
        ? 'Контрольный тест. Запишите только чистые подтягивания. Если ни одно не получилось, укажите 0.'
        : <>Повторений по плану: {target}</>}</p>
      {instructions && (
        <details>
          <summary style={{ minHeight: 44, paddingBlock: '0.25em', boxSizing: 'border-box', cursor: 'pointer' }}>
            Техника выполнения
          </summary>
          <p>{instructions}</p>
        </details>
      )}
      <form className="workout-form" onSubmit={(event) => {
        event.preventDefault()
        if (valid) onConfirm(reps, checkForm && formConfirmed)
      }}>
        <label htmlFor="actual-reps">Выполнено повторений</label>
        <input id="actual-reps" type="number" inputMode="numeric" min="0" step="1" required
          aria-describedby={exerciseLabelId ? `${exerciseLabelId} set-target` : 'set-target'}
          value={value} disabled={busy} onChange={(event) => setValue(event.target.value)} />
        {checkForm && <label style={{ minHeight: 44 }}>
          <input type="checkbox" checked={formConfirmed} disabled={busy}
            onChange={event => setFormConfirmed(event.target.checked)} />
          Подтверждаю технику подтягиваний
        </label>}
        <button type="submit" disabled={busy || !valid}>Подтвердить подход</button>
      </form>
      {onSkip && <button type="button" className="secondary" disabled={busy}
        aria-describedby={exerciseLabelId}
        onClick={({ nativeEvent, clientX, clientY, currentTarget }) =>
          onSkip(isTouchClick(nativeEvent) ? { clientX, clientY, area: currentTarget.getBoundingClientRect() } : undefined)}>
        Пропустить подход
      </button>}
    </>
  )
}
