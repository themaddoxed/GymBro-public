import manifest from '../../package.json' with { type: 'json' }
import { catalogVersion, exercises, getCatalog, pilotCatalogVersion } from '../catalog'
import { isControlResult, testSnapshot } from '../workout/controlTest'
import { readinessExerciseId, summarizeReadiness } from '../workout/readiness'
import { getResult } from '../workout/result'
import {
  algorithmVersion, buildInitialSnapshot, getProfilePlan, optionalBlock, movementStandardId, pullUpId, readInitialSchedule, scheduleFormatter, workoutLocalDate,
} from '../workout/stageA'
import { currentPlan } from '../workout/recommendation'
import { changePause } from './workoutChecks'
import type { buildBackup } from './backup'
import type { WorkoutRepository } from './workoutRepository'
import type { Feedback, PlannedSet, ReadinessCheck, Session, SetLog } from './workoutDatabase'

export type Backup = ReturnType<typeof buildBackup>
export const maxBackupBytes = 10 * 1024 * 1024

export class BackupError extends Error {}

function check(valid: unknown): asserts valid {
  if (!valid) throw new BackupError('Неверная структура копии, повторяющиеся записи или нарушенные связи.')
}

type Rule = (value: unknown) => boolean
const string: Rule = value => typeof value === 'string'
const id: Rule = value => typeof value === 'string' && value.trim().length > 0
const flag: Rule = value => typeof value === 'boolean'
const instant: Rule = value => typeof value === 'number' && Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime())
const count: Rule = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const positive: Rule = value => count(value) && value !== 0
const date: Rule = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value)
// scheduleFormatter trims form input. Calendar and history use the stored string verbatim.
const zone: Rule = value => typeof value === 'string' && value === value.trim() && Boolean(scheduleFormatter(value))
const nullable = (rule: Rule): Rule => value => value === null || rule(value)
const optional = (rule: Rule): Rule => value => value === undefined || rule(value)
const list = (rule: Rule): Rule => value => Array.isArray(value) && value.every(rule)
const oneOf = (...values: unknown[]): Rule => value => values.includes(value)
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const shape = (fields: Record<string, Rule>): Rule => value => object(value) &&
  Object.keys(value).every(key => Object.hasOwn(fields, key)) &&
  Object.entries(fields).every(([key, rule]) => rule(value[key]))
const vector: Rule = value => Array.isArray(value) && value.length === 5 && value.every(positive)
const ids: Rule = value => Array.isArray(value) && value.every(id) && new Set(value).size === value.length
const exerciseIds: Rule = value => Array.isArray(value) && ids(value) &&
  value.every(item => exercises.some(exercise => readinessExerciseId(exercise.id) === readinessExerciseId(item)))

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => same(item, b[i]))
  return object(a) && object(b) && Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => Object.hasOwn(b, key) && same(a[key], b[key]))
}

const calibration = shape({
  id, source: oneOf('initial', 'test'), maxReps: count, movementStandardId: oneOf(movementStandardId),
  recordedAt: instant, sourceSessionId: nullable(id), startingSets: optional(vector),
})
const setFields = {
  id, exerciseId: id, movementStandardId: id, ordinal: positive, trackingUnit: oneOf('reps', 'seconds'),
  targetReps: nullable(count), targetSeconds: nullable(count),
}
const schema = shape({
  schemaVersion: oneOf(1), appVersion: id, algorithmVersion: oneOf(algorithmVersion), catalogVersion: oneOf(catalogVersion),
  exportedAt: value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
  catalog: value => same(value, getCatalog(catalogVersion)), plans: Array.isArray,
  profiles: list(shape({
    id, name: id, timezone: zone, equipment: ids, capabilities: ids, goalReps: positive, initialBaseline: count,
    currentCalibrationId: id, preferences: value => object(value) &&
      Object.values(value).every(item => string(item) || flag(item) || Number.isFinite(item)),
  })),
  calibrations: list(calibration),
  readinessChecks: list(shape({
    id, profileId: optional(id), sessionId: optional(id), checkedAt: instant, readiness: oneOf('ready', 'tired', 'pain'),
    painExerciseIds: exerciseIds, resolvedPainEventIds: ids, draftPainExerciseIds: optional(exerciseIds),
  })),
  sessions: list(shape({
    id, profileId: id, mode: oneOf('standard', 'quick', 'test', 'manual'),
    slotId: nullable(id), readinessCheckId: nullable(id), startedAt: instant, localDate: date, timezoneAtStart: zone,
    status: oneOf('active', 'paused', 'completed', 'partial', 'abandoned'),
    phase: oneOf('warmup', 'set', 'rest', 'feedback', 'summary'), currentSetId: nullable(id),
    revision: count, endedAt: nullable(instant), mainPlanOverridden: flag, mainRestOverridden: flag, extraMainWork: flag,
    pauseIntervals: list(shape({ startedAt: instant, endedAt: nullable(instant) })),
    planSnapshot: shape({
      catalogVersion: oneOf(pilotCatalogVersion), algorithmVersion: oneOf(algorithmVersion), prescriptionKey: nullable(id),
      calibration, mainSets: list(positive), restSeconds: count, sets: list(shape({ ...setFields, restAfter: flag })),
    }),
  })),
  setLogs: list(shape({
    ...setFields, sessionId: id, actualReps: nullable(count), actualSeconds: nullable(count),
    status: oneOf('pending', 'skipped', 'done'), attempted: flag, performedAt: nullable(instant), savedAt: instant, formConfirmed: flag,
  })),
  timers: list(shape({
    sessionId: id, restStartedAt: instant, restEndsAt: instant, extensionSeconds: count, frozenRemainingMs: optional(count),
  })),
  feedback: list(shape({
    sessionId: id, mainBlockEffort: oneOf('easy', 'normal', 'hard', 'unknown'), pain: flag,
    painExerciseIds: exerciseIds, earlyFinishReason: nullable(string), userNote: string,
  })),
  recommendations: list(shape({
    id, profileId: id, calibrationId: id, basedOnSessionIds: ids, algorithmVersion: oneOf(algorithmVersion),
    action: oneOf('increase', 'decrease'), reasonCode: id, reason: string, nextSets: vector, currentSets: vector,
    status: oneOf('accepted', 'dismissed', 'invalidated'), acceptedAt: nullable(instant), dismissedAt: nullable(instant),
    eligibleAfter: nullable(id), prescriptionKey: nullable(id), restSeconds: nullable(count),
  })),
  scheduleRevisions: list(shape({
    id, scheduleId: id, weekdays: list(oneOf(1, 2, 3, 4, 5, 6, 7)),
    localTime: list(value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)),
    timezone: zone, effectiveFrom: instant, revision: positive, through: nullable(date),
  })),
  scheduleSlots: list(shape({
    id, scheduleId: id, scheduleRevisionId: id, firstRevisionId: optional(id), retainedRevisionId: optional(id),
    retainedSessionId: optional(nullable(id)), releasedAt: optional(instant), retainedFor: optional(id), restoredFor: optional(id),
    covered: optional(flag), supersededAt: optional(instant), timezone: zone, plannedAt: instant, originalLocalDate: date,
    movedFrom: nullable(instant), movedFromTimezone: optional(zone),
    status: oneOf('planned', 'completed', 'partial', 'cancelled', 'missed'), linkedSessionId: nullable(id),
  })),
})

function unique<T>(items: T[], key: (item: T) => string) {
  const index = new Map(items.map(item => [key(item), item]))
  check(index.size === items.length)
  return index
}

function checkSet(set: PlannedSet | SetLog) {
  const exercise = exercises.find(item => readinessExerciseId(item.id) === set.exerciseId)
  check(exercise && exercise.trackingUnit === set.trackingUnit &&
    set.movementStandardId === (set.exerciseId === pullUpId ? movementStandardId : exercise.movementStandardId))
  check((set.trackingUnit === 'reps' ? set.targetSeconds : set.targetReps) === null)
}

export function buildPlans(data: Awaited<ReturnType<WorkoutRepository['readBackupData']>>) {
  // Keep the prescription even when no session has used the latest plan yet.
  return data.profiles.flatMap(profile => {
    const calibration = data.calibrations.find(item => item.id === profile.currentCalibrationId)
    if (!calibration) throw new Error('Не найдена действующая калибровка')
    const changes = data.recommendations.filter(item => item.profileId === profile.id)
    const active = currentPlan(profile, calibration, { changes, history: [] })
    if (!active) return []
    const { prescriptionKey, mainSets, restSeconds } = buildInitialSnapshot(calibration, active.current, profile.id, 'main')
    return [{
      // Plans are derived. Use the record that established this revision as its stable identity.
      id: active.latest?.id ?? calibration.id,
      profileId: profile.id, calibrationId: calibration.id, algorithmVersion,
      prescriptionKey, mainSets, restSeconds, reasonCode: active.latest?.reasonCode ?? null,
      optionalBlocks: optionalBlock.map(({ exercise, count, reps }) => ({ exerciseId: exercise.id, count, reps })),
    }]
  })
}

function checkOpenTemplate(session: Session, data: Backup) {
  const { mode, id, planSnapshot: plan } = session
  // Manual entries are saved directly as history. The live form only records repetitions.
  check(mode !== 'manual')
  if (mode === 'test') {
    check(same(plan, testSnapshot(plan.calibration, id)))
    return
  }

  // History edits can replace the calibration or invalidate a decision after start.
  // Use the frozen calibration and keep the original prescription available in that case.
  const initial = getProfilePlan(data.profiles[0], plan.calibration)
  check(initial?.kind === 'plan' && initial.sets.every(value => value < plan.calibration.maxReps))
  const template = mode === 'quick' ? 'quick' : plan.sets.length === initial.sets.length ? 'main' : 'withExtras'
  const matches = (sets: number[]) =>
    same(plan, buildInitialSnapshot(plan.calibration, { ...initial, sets }, id, template))
  check(matches(initial.sets) || data.recommendations.some(change =>
    change.calibrationId === plan.calibration.id && matches(change.currentSets)))
}

function checkOpenPosition(session: Session, logs: Map<string, SetLog>, report: Feedback | undefined,
  checks: ReadinessCheck[]) {
  const { phase, currentSetId, planSnapshot: { sets } } = session
  const position = phase === 'feedback' ? sets.length : sets.findIndex(set => set.id === currentSetId)
  check(position >= 0)
  const readiness = summarizeReadiness(checks)
  if (readiness.draft) check(readiness.draft.sessionId === session.id && session.status === 'paused')
  // A pre-existing restriction would have prevented this plan from starting.
  const exercisesInPlan = new Set(sets.map(set => set.exerciseId))
  for (const event of readiness.restrictions) {
    if (event.sessionId === session.id) continue
    check(session.mode !== 'test' && !event.painExerciseIds.some(id => exercisesInPlan.has(readinessExerciseId(id))))
  }

  // Pain can advance the cursor without a log, even during warmup or rest.
  // Resolving the event later does not reopen those sets in this workout.
  const marked = new Set(checks.filter(item => item.sessionId === session.id && item.readiness === 'pain')
    .flatMap(item => item.painExerciseIds.map(readinessExerciseId)))
  const stopped = new Set(report?.painExerciseIds.map(readinessExerciseId))
  check(!stopped.size || report?.pain)
  check(marked.size === stopped.size && [...marked].every(id => stopped.has(id)))
  const bypassed = new Set<string>()
  let canRest = false
  for (const [index, set] of sets.entries()) {
    const log = logs.get(set.id)
    if (index >= position) {
      check(!log || (index === position && phase === 'set' && log.status === 'pending'))
      if (index === position) check(!stopped.has(set.exerciseId))
    } else if (!log) {
      check(stopped.has(set.exerciseId))
      bypassed.add(set.exerciseId)
    } else {
      check(phase !== 'warmup' && log.status !== 'pending' && !bypassed.has(set.exerciseId))
      check(set.exerciseId === pullUpId ? log.status !== 'skipped' : !log.formConfirmed)
      canRest = log.status === 'done' && set.restAfter
    }
  }
  if (phase === 'rest') check(canRest)
}

function checkLinks(data: Backup) {
  const [profile] = data.profiles
  if (!profile) {
    // A download before onboarding represents a reset, never a partial profile.
    check([data.plans, data.calibrations, data.sessions, data.readinessChecks, data.setLogs, data.feedback,
      data.timers, data.recommendations, data.scheduleRevisions, data.scheduleSlots].every(rows => !rows.length))
    return
  }
  check(data.profiles.length === 1)
  // Foreign keys (including plan IDs) are intentionally reused. Entity IDs are not.
  const entities = [...data.profiles, ...data.calibrations, ...data.sessions, ...data.readinessChecks,
    ...data.setLogs, ...data.recommendations, ...data.scheduleRevisions, ...data.scheduleSlots]
  check(new Set(entities.map(item => item.id)).size === entities.length)
  const calibrations = unique(data.calibrations, item => item.id)
  const sessions = unique(data.sessions, item => item.id)
  const checks = unique(data.readinessChecks, item => item.id)
  const slots = unique(data.scheduleSlots, item => item.id)
  const versions = unique(data.scheduleRevisions, item => item.id)
  const timers = unique(data.timers, item => item.sessionId)
  const logs = unique(data.setLogs, item => item.id)
  const feedback = unique(data.feedback, item => item.sessionId)
  unique(data.recommendations, item => item.id)
  unique(data.scheduleRevisions, item => String(item.revision))
  unique(data.setLogs, item => JSON.stringify([item.sessionId, item.exerciseId, item.ordinal]))
  check(calibrations.has(profile.currentCalibrationId) && data.calibrations.some(item => item.source === 'initial'))
  for (const key of ['initialSchedule', 'currentSchedule']) {
    const stored = profile.preferences[key]
    if (stored !== undefined) check(readInitialSchedule({ ...profile, preferences: { initialSchedule: stored } }).length)
  }
  for (const item of calibrations.values()) {
    if (item.source === 'initial') check(item.sourceSessionId === null && item.maxReps === profile.initialBaseline)
    else {
      check(item.sourceSessionId)
      const source = sessions.get(item.sourceSessionId)
      if (source) check(source.mode === 'test' && source.status === 'completed')
      if (item.id === profile.currentCalibrationId) {
        check(source && data.setLogs.some(log => log.sessionId === source.id && isControlResult(log) &&
          log.actualReps === item.maxReps && log.performedAt === item.recordedAt))
      }
    }
  }
  check(data.readinessChecks.filter(item => item.readiness === 'pain' && !item.painExerciseIds.length).length <= 1)
  for (const item of checks.values()) {
    check(!item.profileId || item.profileId === profile.id)
    check(!item.sessionId || (item.readiness === 'pain' && sessions.has(item.sessionId)))
    check(!item.draftPainExerciseIds || !item.painExerciseIds.length)
    check(item.readiness === 'pain' || (!item.painExerciseIds.length && !item.draftPainExerciseIds))
    check(item.readiness === 'ready' || !item.resolvedPainEventIds.length)
    for (const eventId of item.resolvedPainEventIds) {
      const event = checks.get(eventId)
      // The explicit link survives clock changes and equal timestamps.
      check(event?.readiness === 'pain' && event.painExerciseIds.length)
    }
  }
  for (const item of versions.values()) {
    check(item.through === null || item.through >= workoutLocalDate(item.effectiveFrom, item.timezone))
    check(item.scheduleId === profile.id && item.weekdays.length === item.localTime.length &&
      [2, 3].includes(item.weekdays.length) && item.revision <= versions.size)
    check(new Set(item.weekdays.map((day, i) => day + item.localTime[i])).size === item.weekdays.length)
  }
  const latest = data.scheduleRevisions.find(item => item.revision === versions.size)
  if (latest) {
    check(latest.timezone === profile.timezone)
    const times = readInitialSchedule(profile)
    if (times.length) check(same(times.map(item => item.weekday), latest.weekdays) &&
      same(times.map(item => item.time), latest.localTime))
  }
  for (const item of slots.values()) {
    check(item.scheduleId === profile.id && versions.has(item.scheduleRevisionId))
    for (const key of [item.firstRevisionId, item.retainedRevisionId, item.retainedFor]) check(!key || versions.has(key))
    check(!item.restoredFor || slots.has(item.restoredFor))
    check(!item.retainedSessionId || sessions.has(item.retainedSessionId))
    check(!item.linkedSessionId || sessions.get(item.linkedSessionId)?.slotId === item.id)
    const linked = item.linkedSessionId ? sessions.get(item.linkedSessionId) : undefined
    if (item.status === 'completed' || item.status === 'partial') check(linked?.status === item.status)
    else if (linked) check(item.status !== 'cancelled' && linked.phase !== 'summary')
  }
  for (const item of data.recommendations) {
    check(item.profileId === profile.id && calibrations.has(item.calibrationId))
    check((item.acceptedAt === null) !== (item.dismissedAt === null))
    check(item.status !== 'accepted' || (item.acceptedAt !== null && same(item.currentSets, item.nextSets)))
    check(item.status !== 'dismissed' || item.dismissedAt !== null)
    const source = calibrations.get(item.calibrationId)!
    check(item.currentSets.every(value => value < source.maxReps) && item.nextSets?.every(value => value < source.maxReps))
    check(item.basedOnSessionIds.length > 0)
    if (item.status !== 'invalidated') check(item.basedOnSessionIds.every(key => sessions.get(key)?.phase === 'summary'))
  }
  for (const item of data.feedback) check(sessions.has(item.sessionId))
  for (const timer of timers.values()) {
    const session = sessions.get(timer.sessionId)
    check(session?.phase === 'rest' && (timer.frozenRemainingMs === undefined || session.status === 'paused'))
    check(timer.frozenRemainingMs === undefined || timer.frozenRemainingMs <= Math.max(0, timer.restEndsAt - timer.restStartedAt))
  }
  const bySession = new Map<string, SetLog[]>()
  for (const log of logs.values()) {
    checkSet(log)
    check(sessions.has(log.sessionId))
    check((log.trackingUnit === 'reps' ? log.actualSeconds : log.actualReps) === null)
    check(log.attempted === (log.status === 'done') && log.attempted === (log.performedAt !== null) &&
      log.attempted === (log.actualReps !== null || log.actualSeconds !== null) && (log.attempted || !log.formConfirmed))
    if (!bySession.has(log.sessionId)) bySession.set(log.sessionId, [])
    bySession.get(log.sessionId)!.push(log)
  }
  const plannedIds = new Set<string>()
  let open = false
  for (const session of sessions.values()) {
    const { planSnapshot: plan, phase, status, currentSetId, readinessCheckId, slotId } = session
    check(session.profileId === profile.id && session.localDate === workoutLocalDate(session.startedAt, session.timezoneAtStart))
    check(!slotId || slots.get(slotId)?.linkedSessionId === session.id)
    if (readinessCheckId) {
      const answer = checks.get(readinessCheckId)
      check(answer && (answer.readiness === 'ready' || (answer.readiness === 'tired' && session.mode === 'quick')))
    }
    if (session.mode === 'standard' || session.mode === 'quick') {
      check(plan.mainSets.length === (session.mode === 'standard' ? 5 : 2))
      check(plan.mainSets.every((target, i) => plan.sets[i]?.exerciseId === pullUpId && plan.sets[i].targetReps === target))
      check(plan.prescriptionKey === JSON.stringify([pullUpId, algorithmVersion, plan.calibration.id, plan.mainSets, plan.restSeconds]))
    } else {
      check(!plan.mainSets.length && plan.prescriptionKey === null)
      if (session.mode === 'test') check(plan.sets.length === 1 && plan.sets[0].exerciseId === pullUpId &&
        plan.sets[0].targetReps === null && !plan.sets[0].restAfter)
    }
    check(same(calibrations.get(plan.calibration.id), plan.calibration))
    check(plan.sets.length && timers.has(session.id) === (phase === 'rest'))
    const planned = unique(plan.sets, item => item.id)
    unique(plan.sets, item => JSON.stringify([item.exerciseId, item.ordinal]))
    for (const set of plan.sets) {
      checkSet(set)
      check(!plannedIds.has(set.id) && (!logs.has(set.id) || logs.get(set.id)?.sessionId === session.id))
      plannedIds.add(set.id)
    }
    const sets = bySession.get(session.id) ?? []
    if (session.mode !== 'manual' || phase !== 'summary') {
      for (const log of sets) {
        const set = planned.get(log.id)
        check(set && set.exerciseId === log.exerciseId && set.ordinal === log.ordinal &&
          set.movementStandardId === log.movementStandardId && set.trackingUnit === log.trackingUnit &&
          set.targetReps === log.targetReps && set.targetSeconds === log.targetSeconds)
      }
    }
    check((phase === 'summary') === (session.endedAt !== null))
    check((status === 'active' || status === 'paused') === (phase !== 'summary'))
    if (status === 'paused') check(session.pauseIntervals.at(-1)?.endedAt === null)
    check(session.pauseIntervals.filter(item => item.endedAt === null).length === Number(status === 'paused'))
    if (phase === 'summary' || phase === 'feedback') check(currentSetId === null)
    if (phase !== 'summary') {
      check(!open)
      open = true
      checkOpenTemplate(session, data)
      checkOpenPosition(session, logs, feedback.get(session.id), data.readinessChecks)
      if (session.mode === 'test' && phase === 'feedback' && sets.length) check(isControlResult(sets[0]))
    } else if (session.mode === 'test') {
      check(status === 'completed' ? sets.length === 1 && isControlResult(sets[0]) : status === 'abandoned' && !sets.length)
    } else if (session.mode === 'manual') check(status === 'completed' && sets.length && sets.every(set => set.attempted))
    else check(status === getResult({ session, sets }).status)
  }
  check(same(data.plans, buildPlans(data)))
}

export function validateBackup(input: unknown): Backup {
  try {
    check(object(input))
    if (input.schemaVersion !== 1 || input.algorithmVersion !== algorithmVersion ||
        input.catalogVersion !== catalogVersion || input.appVersion !== manifest.version) {
      throw new BackupError('Версия копии не поддерживается. Проверьте обновления приложения.')
    }
    check(schema(input))
    const data = input as Backup
    checkLinks(data)
    return data
  } catch (error) {
    if (error instanceof BackupError) throw error
    throw new BackupError('Проверьте формат и содержимое копии.')
  }
}

// Use the same transformation for the preview, export check and committed replacement.
export function restoredBackup(data: Backup, now: number): Backup {
  const sessions = data.sessions.map(session =>
    session.status === 'active' ? changePause(session, true, now) : session)
  const timers = data.timers.map(timer => ({
    ...timer,
    frozenRemainingMs: timer.frozenRemainingMs ?? Math.max(0,
      timer.restEndsAt - Math.max(now, Date.parse(data.exportedAt), timer.restStartedAt)),
  }))
  return validateBackup({ ...data, sessions, timers })
}

export function checkSize(file: Blob) {
  if (file.size > maxBackupBytes) throw new BackupError('Файл слишком большой. Допустимо до 10 МиБ включительно.')
}

export async function readBackup(file: Blob) {
  checkSize(file)
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
    return validateBackup(JSON.parse(text))
  } catch (error) {
    if (error instanceof BackupError) throw error
    throw new BackupError('Не удалось прочитать JSON. Проверьте файл копии.')
  }
}
