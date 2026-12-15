import { useState, type FormEvent } from 'react'
import type { Calibration, Profile } from '../storage/workoutRepository'
import { createInitialProfile, equipmentOptions, readInitialSchedule, weekdayOptions } from './stageA'
import { ScheduleFields, hasScheduleConflict, scheduleWarning, suggestedSchedule } from './Calendar'

export function ProfileSetup({ busy, onSave }: {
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
        <ScheduleFields schedule={schedule} setSchedule={setSchedule} timezone={timezone}
          scheduleCount={scheduleCount} setScheduleCount={setScheduleCount} />
        {validationMessage && <p role="alert">{validationMessage}</p>}
        <button type="submit" disabled={busy}>Сохранить профиль</button>
      </form>
    </>
  )
}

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

export function ProfileDetails({ profile, calibration }: { profile: Profile; calibration: Calibration | undefined }) {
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
