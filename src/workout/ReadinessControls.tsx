import { useState } from 'react'
import type { ReadinessCheck } from '../storage/workoutRepository'
import { painExerciseOptions, readinessExerciseId } from './readiness'
import { exerciseName } from './stageA'

export function PainSelection({ draft, busy, onSelect, onConfirm }: {
  draft: ReadinessCheck
  busy: boolean
  onSelect: (exerciseId: string, selected: boolean) => void
  onConfirm: (exerciseIds: string[]) => void
}) {
  const selected = draft.draftPainExerciseIds ?? []
  return (
    <>
      <h2>Какие упражнения затронуты?</h2>
      <p>До подтверждения списка нагрузка приостановлена.</p>
      <fieldset className="workout-form" disabled={busy} style={{ minInlineSize: 0 }}>
        <legend>Затронутые упражнения</legend>
        {painExerciseOptions.map(({ id, name }) => (
          <label key={id} style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minHeight: 44 }}>
            <input type="checkbox" checked={selected.includes(id)}
              onChange={(event) => onSelect(id, event.target.checked)} />
            <span>{name}</span>
          </label>
        ))}
      </fieldset>
      <button type="button" disabled={busy || selected.length === 0}
        onClick={() => onConfirm(selected)}>Подтвердить упражнения</button>
    </>
  )
}

export function PainRestrictions({ restrictions, busy, onResolve }: {
  restrictions: ReadinessCheck[]
  busy: boolean
  onResolve: (id: string) => Promise<void>
}) {
  const [confirmingId, setConfirmingId] = useState<string>()
  if (restrictions.length === 0) return null

  return (
    <section className="workout-form" aria-label="Ограничения из-за боли">
      <h3 style={{ margin: 0 }}>Ограничения из-за боли</h3>
      <ul className="workout-form" aria-label="Активные отметки боли" style={{ margin: 0, paddingInlineStart: '1.25rem' }}>
        {restrictions.map(({ id, checkedAt, painExerciseIds }) => {
          const names = [...new Set(painExerciseIds.map(readinessExerciseId))].map(exerciseName).join(', ')
          return (
            <li key={id}>
              <div className="workout-form">
                <p>{names}</p>
                <p>{new Date(checkedAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</p>
                {confirmingId === id ? (
                  <>
                    <p>Подтвердите отсутствие боли для всех упражнений в этой отметке.</p>
                    <button type="button" disabled={busy} onClick={() => void onResolve(id)}>
                      Подтвердить отсутствие боли
                    </button>
                    <button type="button" className="secondary" disabled={busy}
                      onClick={() => setConfirmingId(undefined)}>Отмена</button>
                  </>
                ) : (
                  <button type="button" className="secondary" disabled={busy}
                    onClick={() => setConfirmingId(id)}>Снять отметку</button>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
