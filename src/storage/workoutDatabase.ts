import Dexie, { type EntityTable } from 'dexie'
import type { ScheduleRevision, ScheduleSlot } from '../workout/schedule'
import type { PlanChange } from '../workout/recommendation'

export const workoutDatabaseVersion = 4

export type Profile = {
  id: string
  name: string
  timezone: string
  equipment: string[]
  capabilities: string[]
  goalReps: number
  initialBaseline: number
  currentCalibrationId: string
  preferences: Record<string, string | number | boolean>
}

export type Calibration = {
  id: string
  source: 'initial' | 'test'
  maxReps: number
  movementStandardId: string
  recordedAt: number
  sourceSessionId: string | null
  startingSets?: number[]
}

export type ReadinessCheck = {
  id: string
  checkedAt: number
  readiness: 'ready' | 'tired' | 'pain'
  painExerciseIds: string[]
  resolvedPainEventIds: string[]
  draftPainExerciseIds?: string[]
  sessionId?: string
  profileId?: string
}

export type PlannedSet = {
  id: string
  exerciseId: string
  movementStandardId: string
  ordinal: number
  restAfter: boolean
} & (
  | { trackingUnit: 'reps'; targetReps: number | null; targetSeconds: null }
  | { trackingUnit: 'seconds'; targetReps: null; targetSeconds: number | null }
)

export type PlanSnapshot = {
  catalogVersion: string
  algorithmVersion: string
  prescriptionKey: string | null
  calibration: Calibration
  mainSets: number[]
  restSeconds: number
  sets: PlannedSet[]
}

export type TerminalStatus = 'completed' | 'partial' | 'abandoned'

export type SessionStart = {
  id: string
  profileId: string
  planSnapshot: PlanSnapshot
  mode: 'standard' | 'quick' | 'test' | 'manual'
  slotId: string | null
  readinessCheckId: string | null
  startedAt: number
  localDate: string
  timezoneAtStart: string
}

export type Session = SessionStart & {
  status: 'active' | 'paused' | TerminalStatus
  phase: 'warmup' | 'set' | 'rest' | 'feedback' | 'summary'
  currentSetId: string | null
  revision: number
  endedAt: number | null
  pauseIntervals: { startedAt: number; endedAt: number | null }[]
  mainPlanOverridden: boolean
  mainRestOverridden: boolean
  extraMainWork: boolean
}

export type SetLog = Omit<PlannedSet, 'restAfter'> & {
  sessionId: string
  actualReps: number | null
  actualSeconds: number | null
  status: 'pending' | 'done' | 'skipped'
  attempted: boolean
  performedAt: number | null
  savedAt: number
  formConfirmed: boolean
}

export type RestChange = 'extend' | 'skip' | 'restart'
export const restExtensionSeconds = 30

export type TimerState = {
  sessionId: string
  restStartedAt: number
  restEndsAt: number
  extensionSeconds: number
  frozenRemainingMs?: number
}

export type Feedback = {
  sessionId: string
  mainBlockEffort: 'easy' | 'normal' | 'hard' | 'unknown'
  pain: boolean
  painExerciseIds: string[]
  earlyFinishReason: string | null
  userNote: string
}

export type SetConfirmation = {
  sessionId: string
  setId: string
  expectedRevision: number
  actual: number | null
  formConfirmed: boolean
  performedAt?: number
}

// Missing secondary keys are omitted from IndexedDB indexes.
export type StoredSession = Session & { openProfileId?: string }
type WorkoutOwner = { profileId: string; token: string }

export class WorkoutDatabase extends Dexie {
  scheduleRevisions!: EntityTable<ScheduleRevision, 'id'>
  scheduleSlots!: EntityTable<ScheduleSlot, 'id'>
  profiles!: EntityTable<Profile, 'id'>
  calibrations!: EntityTable<Calibration, 'id'>
  readinessChecks!: EntityTable<ReadinessCheck, 'id'>
  sessions!: EntityTable<StoredSession, 'id'>
  setLogs!: EntityTable<SetLog, 'id'>
  timers!: EntityTable<TimerState, 'sessionId'>
  feedback!: EntityTable<Feedback, 'sessionId'>
  recommendations!: EntityTable<PlanChange, 'id'>
  workoutOwners!: EntityTable<WorkoutOwner, 'profileId'>

  constructor(name: string) {
    super(name)
    this.version(1).stores({
      profiles: 'id',
      calibrations: 'id',
      readinessChecks: 'id',
      sessions: 'id, profileId, &openProfileId, &slotId',
      setLogs: 'id, sessionId, &[sessionId+exerciseId+ordinal]',
      timers: 'sessionId',
      feedback: 'sessionId',
    })
    this.version(2).stores({ workoutOwners: 'profileId' })
    this.version(3).stores({ recommendations: 'id, profileId' })
    this.version(workoutDatabaseVersion).stores({
      scheduleRevisions: 'id, scheduleId, &[scheduleId+revision]',
      scheduleSlots: 'id, scheduleId, &linkedSessionId',
    })
  }
}
