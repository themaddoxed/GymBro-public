import { useEffect, useState } from 'react'
import { NavLink, Navigate, Route, Routes } from 'react-router'
import { WorkoutRepository } from './storage/workoutRepository'

const sections = [
  { path: '/', title: 'Сегодня', emptyMessage: 'План тренировки пока недоступен.' },
  { path: '/progress', title: 'Прогресс', emptyMessage: 'История тренировок пока пуста.' },
  { path: '/exercises', title: 'Упражнения', emptyMessage: 'Каталог упражнений пока недоступен.' },
]

function TodayStorage({ emptyMessage }: { emptyMessage: string }) {
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<'checking' | 'ready' | 'failed'>('checking')

  useEffect(() => {
    const repository = new WorkoutRepository()
    let current = true
    repository.open().then(() => repository.getProfile()).then(
      () => { if (current) setStatus('ready') },
      () => { if (current) setStatus('failed') },
    )
    return () => {
      current = false
      repository.close()
    }
  }, [attempt])

  if (status === 'failed') {
    return (
      <div className="empty-message">
        <p role="alert">Не удалось открыть локальное хранилище. Проверьте доступ к данным сайта в настройках браузера и повторите попытку.</p>
        <button type="button" onClick={() => {
          setStatus('checking')
          setAttempt((previous) => previous + 1)
        }}>Повторить</button>
      </div>
    )
  }

  return (
    <p className="empty-message">
      {status === 'checking' ? 'Проверяем локальное хранилище…' : emptyMessage}
    </p>
  )
}

export function App() {
  return (
    <div className="shell">
      <header className="brand">GymBro</header>
      <main>
        <Routes>
          {sections.map(({ path, title, emptyMessage }) => (
            <Route
              key={path}
              path={path}
              element={
                <>
                  <h1>{title}</h1>
                  {path === '/' ? (
                    <TodayStorage emptyMessage={emptyMessage} />
                  ) : (
                    <p className="empty-message">{emptyMessage}</p>
                  )}
                </>
              }
            />
          ))}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      <nav className="tabs" aria-label="Основные разделы">
        {sections.map(({ path, title }) => (
          <NavLink key={path} to={path} end>
            {title}
          </NavLink>
        ))}
      </nav>
    </div>
  )
}
