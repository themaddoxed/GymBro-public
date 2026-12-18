import { useEffect, useState } from 'react'
import { downloadBackup, exportBackup } from '../storage/backup'
import type { WorkoutRepository } from '../storage/workoutRepository'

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

  async function save() {
    setBusy(true)
    setMessage('')
    try {
      const backup = await exportBackup(repository)
      downloadBackup(backup)
      setLast(backup.exportedAt)
      try {
        localStorage.setItem(lastExportKey, backup.exportedAt)
        setMessage('Проверьте, что файл сохранился в загрузках.')
      } catch {
        setMessage('Проверьте загрузки. Не удалось сохранить дату экспорта на устройстве.')
      }
    } catch {
      setMessage('Не удалось создать копию. Проверьте доступ к хранилищу и повторите попытку.')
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
