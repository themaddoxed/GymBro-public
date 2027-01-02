import { useEffect } from 'react'
import { WorkoutRepository } from './storage/workoutRepository'
import { NavLink, Navigate, Route, Routes } from 'react-router'
import { ExerciseCatalog } from './ExerciseCatalog'
import { SavedWorkout } from './workout/SavedWorkout'
import { WorkoutHistory } from './workout/WorkoutHistory'
import { Today } from './workout/Today'

const sections = [
  { path: '/', title: 'Сегодня', content: <Today /> },
  { path: '/progress', title: 'Прогресс', content: <WorkoutHistory /> },
  { path: '/exercises', title: 'Упражнения', content: <ExerciseCatalog /> },
]

export function App() {
  useEffect(() => {
    const repository = new WorkoutRepository()
    const stop = repository.watchReplacement(() => window.location.reload())
    return () => {
      stop()
      repository.close()
    }
  }, [])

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
