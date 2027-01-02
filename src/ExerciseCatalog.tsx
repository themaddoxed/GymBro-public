import { ExerciseIllustration } from './ExerciseIllustration'
import { catalogVersion, getCatalog } from './catalog'

export function ExerciseCatalog() {
  const catalog = getCatalog(catalogVersion)
  if (!catalog) return <p role="alert">Версия каталога недоступна.</p>

  return (
    <div className="catalog">
      {catalog.exercises.map((exercise) => (
        <details key={exercise.id}>
          <summary>{exercise.nameRu}</summary>
          <ExerciseIllustration id={exercise.id} />
          <p>{exercise.instructionsRu}</p>
          <p>Оборудование — {exercise.requiredEquipment.join(', ') || 'не требуется'}.</p>
          {exercise.requiredCapabilities.length > 0 && (
            <ul>
              {exercise.requiredCapabilities.map((requirement) => <li key={requirement}>{requirement}</li>)}
            </ul>
          )}
          <p>Учёт — {exercise.trackingUnit === 'seconds' ? 'секунды' : 'повторения'}.</p>
          <p>{exercise.restrictionRu}</p>
          <p>Текст GymBro, версия {exercise.contentVersion}.</p>
          {exercise.source.reference && (
            <p>
              Справочная запись — Free Exercise DB,{' '}
              <a href={`${exercise.source.reference.repository}/blob/${exercise.source.reference.revision}/exercises/${exercise.source.reference.upstreamId}.json`}>
                {exercise.source.reference.upstreamId}
              </a>.
            </p>
          )}
        </details>
      ))}
      <details>
        <summary>{catalog.warmup.nameRu}</summary>
        <p>{catalog.warmup.instructionsRu}</p>
        <p>Оборудование не требуется. Разминка не добавляет силовых повторений.</p>
        <p>Текст GymBro, версия {catalog.warmup.contentVersion}.</p>
        <p>
          <a href={catalog.warmup.source.href}>
            Эталон карточки для спецификации {catalog.warmup.source.specificationVersion}
          </a>.
        </p>
      </details>
    </div>
  )
}
