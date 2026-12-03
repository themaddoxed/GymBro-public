import { pilotCatalogVersion } from '../catalog'
import type { Calibration, PlanSnapshot, Profile } from '../storage/workoutRepository'

const pullUpBar = 'pull-up-bar'
const movementStandardId = 'pull-up-standard'
const algorithmVersion = 'stage-a-1'

export const equipmentOptions = [
  { value: pullUpBar, name: 'Турник', label: 'Турник рассчитан на нагрузку в висе', capability: 'Перекладина допускает вертикальную нагрузку в висе' },
  { value: 'separate-parallel-bars', name: 'Отдельные брусья', label: 'Отдельные брусья устойчивы при вертикальном упоре', capability: 'Обе стойки устойчивы при вертикальном упоре' },
] as const

export const weekdayOptions = [
  { value: 1, label: 'Пн' }, { value: 2, label: 'Ср' }, { value: 3, label: 'Пт' },
] as const
