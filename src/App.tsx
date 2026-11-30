import { useEffect, useState } from 'react'
import { NavLink, Navigate, Route, Routes } from 'react-router'
import { ExerciseCatalog } from './ExerciseCatalog'
import { WorkoutRepository } from './storage/workoutRepository'

const sections = [
  { path: '/', title: 'Сегодня', content: <TodayStorage emptyMessage="План тренировки пока недоступен." /> },
  { path: '/progress', title: 'Прогресс', content: <p className="empty-message">История тренировок пока пуста.</p> },
  { path: '/exercises', title: 'Упражнения', content: <ExerciseCatalog /> },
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
          {sections.map(({ path, title, content }) => (
            <Route
              key={path}
              path={path}
              element={
                <>
                  <h1>{title}</h1>
                  {content}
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
