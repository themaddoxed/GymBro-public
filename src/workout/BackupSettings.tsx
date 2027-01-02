import { useEffect, useState } from 'react'
import { downloadBackup, exportWarning, prepareExport } from '../storage/backup'
import { BackupError, readBackup, restoredBackup, type Backup } from '../storage/validateBackup'
import { WorkoutConflictError, type WorkoutRepository } from '../storage/workoutRepository'

const lastExportKey = 'gymbro.lastExport'
const messages = {
  checking: 'Проверяем режим хранения…',
  available: 'Постоянное хранение не включено.',
  granted: 'Браузер подтвердил постоянное хранение.',
  denied: 'Браузер не разрешил постоянное хранение.',
  unavailable: 'Постоянное хранение недоступно в этом браузере.',
  failed: 'Не удалось подтвердить постоянное хранение.',
}

async function persistence(request: boolean): Promise<keyof typeof messages> {
  try {
    const storage: Partial<StorageManager> | undefined = navigator.storage
    if (request) {
      if (!storage?.persist) return 'unavailable'
      if (!await storage.persist()) return 'denied'
      return !storage.persisted || await storage.persisted() ? 'granted' : 'failed'
    }
    if (await storage?.persisted?.()) return 'granted'
    return storage?.persist ? 'available' : 'unavailable'
  } catch {
    return 'failed'
  }
}

function readLastExport() {
  try {
    const value = localStorage.getItem(lastExportKey)
    return value && Number.isFinite(Date.parse(value)) ? value : null
  } catch {
    return undefined
  }
}

export function BackupSettings({ repository }: { repository: WorkoutRepository }) {
  const [preview, setPreview] = useState<{
    backup: Backup | null
    profileId: string | null
    dates: string[]
    warning: string
    futureWarning: boolean
    emptyFile: boolean
  }>()
  const [problem, setProblem] = useState('')
  const [last, setLast] = useState(readLastExport)
  const [mode, setMode] = useState<keyof typeof messages>('checking')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  useEffect(() => {
    let current = true
    void persistence(false).then(result => { if (current) setMode(result) })
    function refresh(event: StorageEvent) {
      if (event.key === lastExportKey || event.key === null) setLast(readLastExport())
    }
    window.addEventListener('storage', refresh)
    return () => {
      current = false
      window.removeEventListener('storage', refresh)
    }
  }, [])

  async function prepare(file?: File) {
    setBusy(true)
    setProblem('')
    setMessage('')
    setPreview(undefined)
    try {
      const backup = file ? await readBackup(file) : null
      const current = await repository.readBackupData()
      const emptyFile = backup?.profiles.length === 0
      const sessions = backup && !emptyFile ? backup.sessions : current.sessions
      const dates = sessions.map(session => session.localDate).sort()
      const futureWarning = !!backup && !!exportWarning(restoredBackup(backup, Date.now()))
      setPreview({
        backup: emptyFile ? null : backup, profileId: current.profiles[0]?.id ?? null, dates,
        warning: exportWarning(current), futureWarning, emptyFile,
      })
    } catch (error) {
      setProblem(error instanceof BackupError ? error.message : 'Не удалось прочитать данные на устройстве.')
    } finally {
      setBusy(false)
    }
  }

  async function confirm() {
    if (!preview) return
    setBusy(true)
    setProblem('')
    try {
      await repository.replaceData(preview.backup, preview.profileId, preview.warning)
    } catch (error) {
      setProblem(error instanceof WorkoutConflictError || error instanceof BackupError ? error.message :
        'Не удалось записать изменения. Исходные данные сохранены. Проверьте свободное место и повторите попытку.')
      setBusy(false)
      return
    }
    if (!preview.backup) {
      try { localStorage.removeItem(lastExportKey) } catch { /* Optional display metadata only. */ }
    }
    // Discard all drafts, including any forms open outside storage settings.
    window.location.reload()
  }

  async function save() {
    setBusy(true)
    setMessage('')
    try {
      const prepared = prepareExport(await repository.readBackupData())
      downloadBackup(prepared)
      const { backup } = prepared
      setLast(backup.exportedAt)
      try {
        localStorage.setItem(lastExportKey, backup.exportedAt)
        setMessage('Проверьте, что файл сохранился в загрузках.')
      } catch {
        setMessage('Проверьте загрузки. Не удалось сохранить дату экспорта на устройстве.')
      }
    } catch (error) {
      setMessage('Не удалось создать копию. ' + (error instanceof BackupError
        ? error.message : 'Проверьте доступ к хранилищу и повторите попытку.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="workout-card" style={{ marginTop: '1rem' }} aria-label="Настройки хранения">
      <h2>Настройки хранения</h2>
      <p>История хранится на этом устройстве</p>
      <p>Последний экспорт: {last
        ? <time dateTime={last}>{new Date(last).toLocaleString('ru-RU')}</time>
        : last === null ? 'ещё не выполнялся' : 'дата недоступна'}</p>
      <p>При очистке данных сайта история исчезнет. Храните копию отдельно. В ней есть профиль и заметки.</p>
      {!preview ? <>
        <label>Восстановить из копии JSON
          <input type="file" accept=".json,application/json" style={{ maxWidth: '100%' }} disabled={busy}
            onChange={event => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void prepare(file)
            }} />
        </label>
        <button type="button" className="secondary" disabled={busy} onClick={() => prepare()}>Сбросить все данные</button>
      </> : <section aria-label="Подтверждение замены">
        <h3>{preview.backup ? 'Восстановить профиль из копии?' : 'Сбросить все данные?'}</h3>
        <p>Тренировок: {preview.dates.length}. {preview.dates.length ?
          preview.dates[0] + ' — ' + preview.dates.at(-1) : 'История пуста.'}</p>
        <p>{preview.backup ? 'Текущий профиль, расписание и история будут полностью заменены данными из файла.' :
          'Текущий профиль, расписание и история будут удалены с устройства.'} Отменить это действие нельзя.</p>
        {preview.emptyFile && <p role="alert">В копии нет профиля. Восстановление удалит все данные приложения с устройства.</p>}
        {preview.futureWarning && <p role="alert">После восстановления не получится создать новую копию в пределах 10 МиБ. Сохраните исходный файл.</p>}
        {preview.warning ? <p role="alert">{preview.warning}</p> :
          <p>Сначала скачайте копию текущих данных и проверьте файл в загрузках.</p>}
        <button type="button" disabled={busy} onClick={() => { setPreview(undefined); setProblem('') }}>Отмена</button>
        <button type="button" disabled={busy} onClick={confirm}>
          {preview.backup ? 'Подтвердить замену' : 'Подтвердить сброс'}
        </button>
      </section>}
      {problem && <p role="alert">{problem}</p>}
      <button type="button" className="secondary" disabled={busy} onClick={save}>Скачать копию JSON</button>
      {message && <p aria-live="polite">{message}</p>}
      <p aria-live="polite">{messages[mode]}</p>
      {mode !== 'granted' && mode !== 'unavailable' && (
        <button type="button" className="secondary" disabled={mode === 'checking'} onClick={async () => {
          setMode('checking')
          setMode(await persistence(true))
        }}>Запросить постоянное хранение</button>
      )}
    </section>
  )
}
