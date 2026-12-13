import { useEffect, useState } from 'react'

export function RestStep({ deadline, ordinal, busy, onStart }: {
  deadline: number
  ordinal: number
  busy: boolean
  onStart: () => void
}) {
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    const updateTime = () => setNow(Date.now())
    const interval = window.setInterval(updateTime, 250)
    document.addEventListener('visibilitychange', updateTime)
    return () => {
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', updateTime)
    }
  }, [])

  const remaining = Math.max(0, Math.ceil((deadline - now) / 1000))
  const seconds = String(remaining % 60).padStart(2, '0')
  return (
    <>
      <h2>Отдых</h2>
      <p>Следующий подход: {ordinal}</p>
      <p role="timer" aria-label="Осталось отдыхать" className="workout-timer">{Math.floor(remaining / 60)}:{seconds}</p>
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

export function SetStep({ ordinal, count, target, exerciseLabelId, instructions, busy, onConfirm, onSkip }: {
  ordinal: number
  count: number
  target: number | null
  exerciseLabelId?: string
  instructions?: string
  busy: boolean
  onConfirm: (reps: number) => void
  onSkip?: (touch?: SkipTouch) => void
}) {
  const [value, setValue] = useState('')
  const reps = Number(value)
  const valid = value.trim() !== '' && Number.isSafeInteger(reps) && reps >= 0

  return (
    <>
      <h2>Подход {ordinal} из {count}</h2>
      <p id="set-target">Повторений по плану: {target}</p>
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
        if (valid) onConfirm(reps)
      }}>
        <label htmlFor="actual-reps">Выполнено повторений</label>
        <input id="actual-reps" type="number" inputMode="numeric" min="0" step="1" required
          aria-describedby={exerciseLabelId ? `${exerciseLabelId} set-target` : 'set-target'}
          value={value} disabled={busy} onChange={(event) => setValue(event.target.value)} />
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
