const upstream = {
  repository: 'https://github.com/yuhonas/free-exercise-db',
  revision: 'f00c92c7dcf1216a928a52c3706c7ce8e2f71ed5',
  declaredLicense: 'Unlicense',
  licenseCopy: 'docs/free-exercise-db-license.md',
} as const

const original = {
  publisher: 'GymBro',
  version: '1.0.0',
  license: 'Условия распространения GymBro',
} as const

function exerciseSource(upstreamId: string) {
  return { ...original, reference: { ...upstream, upstreamId } }
}

type Exercise = {
  id: string
  nameRu: string
  trackingUnit: 'reps' | 'seconds'
  movementStandardId: string
  requiredEquipment: readonly string[]
  requiredCapabilities: readonly string[]
  instructionsRu: string
  assignment: 'main' | 'optional' | 'reference'
  restrictionRu: string
  media: readonly []
  source: typeof original & { reference?: ReturnType<typeof exerciseSource>['reference'] }
  contentVersion: string
}

const textOnly = { media: [], contentVersion: '1.0.0' } as const

export const exercises: readonly Exercise[] = [
  {
    ...textOnly,
    id: 'pullup_strict_pronated',
    nameRu: 'Строгие подтягивания прямым хватом',
    trackingUnit: 'reps',
    movementStandardId: 'pullup_strict_pronated.v1',
    requiredEquipment: ['Турник'],
    requiredCapabilities: ['Перекладина допускает вертикальную нагрузку в висе'],
    instructionsRu: 'Возьмитесь за перекладину прямым хватом. Начните из контролируемого виса с выпрямленными локтями. Без раскачки и помощи ног поднимите подбородок выше перекладины и подконтрольно вернитесь в нижнее положение. Считайте только завершённые повторения.',
    assignment: 'main',
    restrictionRu: 'Основное упражнение кампании. Результат в другой вариации учитывается отдельно.',
    source: exerciseSource('Pullups'),
  },
  {
    ...textOnly,
    id: 'scapular_pullup',
    nameRu: 'Лопаточные подтягивания',
    trackingUnit: 'reps',
    movementStandardId: 'scapular_pullup.v1',
    requiredEquipment: ['Турник'],
    requiredCapabilities: ['Перекладина допускает вертикальную нагрузку в висе'],
    instructionsRu: 'Из виса на двух руках опустите лопатки, чтобы корпус немного поднялся. Сохраняйте локти выпрямленными и плавно вернитесь в исходное положение.',
    assignment: 'reference',
    restrictionRu: 'Справочное упражнение. В рабочий объём кампании не входит.',
    source: exerciseSource('Scapular_Pull-Up'),
  },
  {
    ...textOnly,
    contentVersion: '1.0.1',
    id: 'inverted_row_supported',
    nameRu: 'Горизонтальная тяга на устойчивой опоре',
    trackingUnit: 'reps',
    movementStandardId: 'inverted_row_supported.v1',
    requiredEquipment: ['Опора подходящей высоты с перекладиной или рукоятями для хвата'],
    requiredCapabilities: ['Подтверждена устойчивость опоры в направлении тяги'],
    instructionsRu: 'Возьмитесь за перекладину или рукояти проверенной опоры. Расположитесь под точкой хвата, упритесь стопами в пол и выпрямите руки. Удерживая корпус ровным, подтяните грудь к точке хвата и плавно опуститесь.',
    assignment: 'reference',
    restrictionRu: 'Только для справки. Подходит закреплённая перекладина или другая опора, пригодность которой подтверждена для нагрузки в направлении тяги. Отдельные напольные брусья без такого подтверждения использовать нельзя.',
    source: exerciseSource('Inverted_Row'),
  },
  {
    ...textOnly,
    id: 'parallel_bar_dip',
    nameRu: 'Отжимания на брусьях',
    trackingUnit: 'reps',
    movementStandardId: 'parallel_bar_dip.v1',
    requiredEquipment: ['Пара параллельных брусьев'],
    requiredCapabilities: ['Обе стойки устойчивы при вертикальном упоре'],
    instructionsRu: 'Начните в упоре с выпрямленными руками. Плавно согните локти до комфортной глубины, затем вернитесь в упор без рывка.',
    assignment: 'reference',
    restrictionRu: 'Справочное упражнение. В первую программу не входит.',
    source: exerciseSource('Parallel_Bar_Dip'),
  },
  {
    ...textOnly,
    id: 'pushup_floor',
    nameRu: 'Отжимания от пола',
    trackingUnit: 'reps',
    movementStandardId: 'pushup_floor.v1',
    requiredEquipment: [],
    requiredCapabilities: [],
    instructionsRu: 'Примите упор на ладонях и носках. Удерживая корпус ровным, согните локти, опустите грудь к полу и выпрямите руки.',
    assignment: 'optional',
    restrictionRu: 'Дополнительный блок. Подтвердите удобную вариацию и нагрузку или отключите блок.',
    source: exerciseSource('Pushups'),
  },
  {
    ...textOnly,
    id: 'squat_bodyweight',
    nameRu: 'Приседания с собственным весом',
    trackingUnit: 'reps',
    movementStandardId: 'squat_bodyweight.v1',
    requiredEquipment: [],
    requiredCapabilities: [],
    instructionsRu: 'Встаньте на устойчивую поверхность. Согните колени и отведите таз назад, опускаясь на комфортную глубину. Держите стопы на полу и вернитесь в положение стоя.',
    assignment: 'optional',
    restrictionRu: 'Дополнительный блок. Подтвердите удобную вариацию и нагрузку или отключите блок.',
    source: exerciseSource('Bodyweight_Squat'),
  },
  {
    ...textOnly,
    id: 'dead_hang_two_hands',
    nameRu: 'Обычный вис двумя руками',
    trackingUnit: 'seconds',
    movementStandardId: 'dead_hang_two_hands.v1',
    requiredEquipment: ['Турник'],
    requiredCapabilities: ['Перекладина допускает вертикальную нагрузку в висе'],
    instructionsRu: 'Возьмитесь за перекладину обеими руками и плавно перенесите вес на руки. Висите с выпрямленными локтями без раскачки. Завершая вис, спокойно поставьте ноги на опору.',
    assignment: 'reference',
    restrictionRu: 'Справочное упражнение. Записывайте длительность в секундах.',
    source: original,
  },
  {
    ...textOnly,
    id: 'negative_pullup',
    nameRu: 'Негативное подтягивание',
    trackingUnit: 'reps',
    movementStandardId: 'negative_pullup.v1',
    requiredEquipment: ['Турник', 'Устойчивая опора подходящей высоты'],
    requiredCapabilities: ['Перекладина допускает вертикальную нагрузку в висе', 'Верхняя позиция доступна с опоры без прыжка'],
    instructionsRu: 'С устойчивой опоры займите положение с подбородком выше перекладины и прямым хватом. Плавно перенесите вес на руки и подконтрольно опуститесь до выпрямления локтей. Верните ноги на опору.',
    assignment: 'reference',
    restrictionRu: 'Только для справки. Выполняйте при наличии устойчивой опоры, с которой можно безопасно занять верхнюю позицию.',
    source: original,
  },
]

export const catalogVersion = '1.0.0'

export const pilotCatalogVersion = 'gymbro-warmup-1'

// The pilot snapshot version must keep this approved card when the reference catalog changes.
const warmupV1 = Object.freeze({
  ...textOnly,
  id: 'pullup_shoulder_wrist_warmup',
  nameRu: 'Разминка плеч и кистей перед подтягиваниями',
  instructionsRu: 'Встаньте прямо и опустите руки. Сделайте пять плавных кругов плечами вперёд и пять назад. Затем согните руки в локтях и сделайте по пять плавных кругов кистями в каждую сторону.',
  requiredEquipment: [],
  requiredCapabilities: [],
  source: Object.freeze({
    ...original,
    specificationVersion: '0.1.3',
    href: 'https://github.com/themaddoxed/GymBro-public/blob/b1af02cd4b9c31abb9600411bee776e8e4131910/docs/domain-and-warmup.md#карточка-разминки',
  } as const),
} as const)

export function resolveWarmup(version: string) {
  if (version === pilotCatalogVersion) return warmupV1
  return undefined
}

export function getCatalog(version: string) {
  if (version === catalogVersion) return { exercises, warmup: warmupV1 }
  return undefined
}
