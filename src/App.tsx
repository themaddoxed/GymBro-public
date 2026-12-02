import { NavLink, Navigate, Route, Routes } from 'react-router'
import { SavedWorkout } from './workout/SavedWorkout'
import { Today } from './workout/Today'

const sections = [
  { path: '/', title: 'Сегодня', emptyMessage: 'План тренировки пока недоступен.' },
  { path: '/progress', title: 'Прогресс', emptyMessage: 'История тренировок пока пуста.' },
  { path: '/exercises', title: 'Упражнения', emptyMessage: 'Каталог упражнений пока недоступен.' },
]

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
                    <Today />
                  ) : (
                    <p className="empty-message">{emptyMessage}</p>
                  )}
                </>
              }
            />
          ))}
          <Route path="/workouts/:sessionId" element={<SavedWorkout />} />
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
