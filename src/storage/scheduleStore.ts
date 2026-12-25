import type { Profile, Session, SetLog, WorkoutDatabase } from './workoutRepository'
import { recoveryDeadline } from '../workout/progression'
import { checkSchedule, readInitialSchedule, workoutLocalDate, type ScheduleSlot as WeeklyTime } from '../workout/stageA'
import {
  availableSlot, hasSlotAttempt, horizon, localInstant, matchesSlotDay, occurrences, releaseRevision, retainedAtRevision,
  slotDate, slotsForSessionStart, slotStart,
  type ScheduleRevision, type ScheduleSlot,
} from '../workout/schedule'

export type ScheduleEdit =
  | { kind: 'revise'; times: WeeklyTime[]; timezone: string }
  | { kind: 'cancel'; slot: ScheduleSlot }
  | { kind: 'move'; slot: ScheduleSlot; date: string; time: string }

function revision(profile: Profile, times: WeeklyTime[], now: number, version: number): ScheduleRevision {
  checkSchedule(times, profile.timezone, now)
  return {
    id: crypto.randomUUID(), scheduleId: profile.id, revision: version,
    weekdays: times.map(item => item.weekday), localTime: times.map(item => item.time),
    timezone: profile.timezone, through: null,
    // The setup day is available in full. Subsequent changes only affect future instants.
    effectiveFrom: version === 1 ? localInstant(workoutLocalDate(now, profile.timezone), '00:00', profile.timezone) : now,
  }
}

function expired(slot: ScheduleSlot, now: number, eligibleAfter: number | null) {
  return slotStart(slot, eligibleAfter) < now ? 'missed' : 'planned'
}

function keepsWeekday(version: ScheduleRevision, slot: ScheduleSlot) {
  return version.weekdays.includes(new Date(slotDate(slot)).getUTCDay() || 7)
}

// A linked result retains its recorded day. Reserve the day it would
// occupy if released as well, so another edit cannot create a duplicate.
export function reservedDates(slot: ScheduleSlot, versions: ScheduleRevision[]) {
  const dates = [slotDate(slot)]
  const target = releaseRevision(slot, versions)
  if (target && slot.timezone !== target.timezone && keepsWeekday(target, slot)) {
    const releasedDate = workoutLocalDate(slot.plannedAt, target.timezone)
    if (releasedDate !== dates[0]) dates.push(releasedDate)
  }
  return dates
}

// A retained result takes one place in the new day's schedule. Match its
// time if possible, otherwise use the earliest start, just as attachManual does.
export function replacementTime(version: ScheduleRevision, date: string, plannedAt: number, filled?: Set<number>) {
  // A delayed start can be at or before the edit. Match its exact time
  // even then, but only reserve an alternative that is still in the future.
  const effectiveFrom = Math.min(version.effectiveFrom, plannedAt - 1)
  const times = occurrences({ ...version, effectiveFrom, through: null }, date, date).map(item => item.plannedAt)
  if (times.includes(plannedAt)) return plannedAt
  return Math.min(...times.filter(time => time > version.effectiveFrom && !filled?.has(time)))
}

function scheduledSlot(version: ScheduleRevision, occurrence: Pick<ScheduleSlot, 'originalLocalDate' | 'plannedAt'>): ScheduleSlot {
  return {
    ...occurrence, id: crypto.randomUUID(), scheduleId: version.scheduleId, scheduleRevisionId: version.id,
    timezone: version.timezone, movedFrom: null, linkedSessionId: null, status: 'planned',
  }
}

// A repeated move keeps the first instant, but moving a released result
// replaces its revision ID. Only trust a matching source if no earlier
// occurrence could have supplied the same instant, even in another zone.
function hasKnownMoveSource(slot: ScheduleSlot, versions: ScheduleRevision[], slots: ScheduleSlot[]) {
  const date = slot.originalLocalDate
  const time = slot.movedFrom
  if (slot.movedFromTimezone || slot.retainedRevisionId || slot.firstRevisionId) return false
  for (const version of versions) {
    const source = version.id === slot.scheduleRevisionId
    const matches = version.through && version.through >= date &&
      occurrences({ ...version, through: null }, date, date).some(start => start.plannedAt === time)
    if (!matches) {
      if (source) return false
      continue
    }
    const records = slots.filter(other => other.scheduleRevisionId === version.id &&
      other.originalLocalDate === date && (other.movedFrom ?? other.plannedAt) === time)
    if (records.length !== 1) return false
    if (source) return version.timezone === slot.timezone
  }
  return false
}

// Only occurrences already present before generation can compete for a
// place. Replay their recorded and release dates as of that revision, not
// every date obtained by projecting a later result into an older calendar.
function couldReserveDate(slot: ScheduleSlot, date: string, history: ScheduleRevision[]) {
  const target = history.at(-1)!
  for (const id of [slot.firstRevisionId, slot.retainedRevisionId, slot.scheduleRevisionId]) {
    if (!id) continue
    const source = history.find(version => version.id === id)
    if (!source || source === target) continue
    const recorded = { ...slot, scheduleRevisionId: source.id, timezone: source.timezone }
    if (reservedDates(recorded, history).includes(date)) return true
  }
  // An explicit move can erase the revision of an earlier release.
  return !!slot.movedFromTimezone && !slot.retainedRevisionId && !slot.firstRevisionId &&
    (slotDate(slot) === date || workoutLocalDate(slot.plannedAt, target.timezone) === date)
}

// Read the profile's attempts only if a gap depends on a delayed start.
// A later pull must not replace the deadline in force when the schedule changed.
function revisionDeadlines(db: WorkoutDatabase, profileId: string, eligibleAfter: number | null) {
  let workouts: { session: Session; sets: SetLog[] }[] | undefined
  const deadlines = new Map<number, number | null>()
  return async (at: number) => {
    // Removing later entries can only move the deadline earlier. Even a
    // pre-edit attempt may have been entered after the schedule changed.
    if (eligibleAfter === null || eligibleAfter < at) return eligibleAfter
    if (!workouts) {
      const sessions = await db.sessions.where('profileId').equals(profileId).toArray()
      const logs = new Map<string, SetLog[]>()
      for (const log of await db.setLogs.toArray()) {
        if (!logs.has(log.sessionId)) logs.set(log.sessionId, [])
        logs.get(log.sessionId)!.push(log)
      }
      workouts = sessions.map(session => ({ session, sets: logs.get(session.id) ?? [] }))
    }
    if (!deadlines.has(at)) {
      const prior = workouts.filter(({ session }) => session.startedAt <= at)
        .map(({ session, sets }) => ({
          session, sets: sets.filter(set => set.performedAt !== null && set.performedAt <= at && set.savedAt <= at),
        }))
      deadlines.set(at, recoveryDeadline(prior))
    }
    return deadlines.get(at)!
  }
}

// Older zone changes could reserve the earliest two alternatives for one
// result. Replay only this specific gap, even if the cursor has passed it.
async function repairDoubleReservation(
  original: ScheduleSlot, versions: ScheduleRevision[], slots: ScheduleSlot[], changed: Set<ScheduleSlot>,
  now: number, eligibleAfter: number | null, startedAt: number | undefined,
  deadlineAt: ReturnType<typeof revisionDeadlines>,
) {
  const origin = versions.findIndex(version => version.id === (original.retainedRevisionId ?? original.scheduleRevisionId))
  if (origin < 0 || origin === versions.length - 1) return
  const zone = versions[origin].timezone
  const recorded = { ...original, timezone: zone }
  const date = slotDate(recorded)
  let reservation: ScheduleRevision | undefined
  for (let i = origin + 1; i < versions.length; i++) {
    const version = versions[i]
    if (version.effectiveFrom > now) break
    // As in releaseRevision, the last edit before the original start fixes
    // the reserved calendar. Later edits change only the replacement times.
    if (version.effectiveFrom < original.plannedAt) reservation = version
    if (!reservation) break
    if (original.retainedRevisionId) {
      // A release before a later edit no longer holds the original place.
      if (reservation !== version &&
          (original.releasedAt === undefined || original.releasedAt <= version.effectiveFrom)) break
    } else if (startedAt === undefined || startedAt > reservation.effectiveFrom) continue
    if (!version.through || version.through < date || reservation.timezone === zone ||
        !keepsWeekday(reservation, recorded) ||
        workoutLocalDate(original.plannedAt, reservation.timezone) !== date) continue
    const starts = occurrences({ ...version, through: null }, date, date).sort((a, b) => a.plannedAt - b.plannedAt)
    // An exact match was reserved twice at the same instant, leaving no gap.
    if (starts.length < 2 || starts.some(start => start.plannedAt === original.plannedAt)) continue
    // A move or cancellation still accounts for its original time. Another
    // retained result on this day could legitimately occupy the second time.
    const history = versions.slice(0, i + 1)
    const accounted = new Set<number>()
    const delayed: ScheduleSlot[] = []
    let reserved = 1
    const ambiguous = slots.some(slot => {
      if (slot.id === original.id) return false
      if (slot.scheduleRevisionId === version.id && slot.originalLocalDate === date) {
        accounted.add(slot.movedFrom ?? slot.plannedAt)
      }
      if (slot.movedFrom !== null && workoutLocalDate(slot.movedFrom, version.timezone) === date &&
          !hasKnownMoveSource(slot, versions, slots)) return true
      if (!slot.linkedSessionId && !slot.retainedRevisionId && !slot.movedFromTimezone) {
        // A free start can have expired since the edit. Replay its eligibility
        // at generation, including a recovery delay. An exact match at or
        // before the edit consumes no future alternative.
        if (slot.status !== 'cancelled' && retainedAtRevision(slot, version, version.effectiveFrom) &&
            couldReserveDate(slot, date, history) && replacementTime(version, date, slot.plannedAt) > version.effectiveFrom) {
          if (slot.plannedAt === version.effectiveFrom) reserved++
          else delayed.push(slot)
        }
        return false
      }
      return couldReserveDate(slot, date, history)
    })
    // The old generator consumed exactly one extra alternative. All starts
    // through that gap must be absent and every later start accounted for.
    if (ambiguous || reserved >= starts.length) continue
    const missing = starts.filter(start => !accounted.has(start.plannedAt)).length
    if (missing < reserved + 1 || missing > reserved + delayed.length + 1) continue
    if (starts.slice(0, missing).some(start => accounted.has(start.plannedAt))) continue
    if (delayed.length) {
      // A deadline on another local day can conceal an earlier delay.
      // Replay history before filling a gap, unless the current deadline
      // already accounts for every missing start within the recovery window.
      if (eligibleAfter !== null && eligibleAfter <= version.effectiveFrom + 48 * 3600000 &&
          missing <= reserved + delayed.filter(slot => retainedAtRevision(slot, version, eligibleAfter)).length) continue
      const deadline = await deadlineAt(version.effectiveFrom)
      reserved += delayed.filter(slot => retainedAtRevision(slot, version, deadline)).length
    }
    if (missing !== reserved + 1) continue
    const slot = scheduledSlot(version, starts[reserved])
    const next = versions[i + 1]
    if (next && next.effectiveFrom < slot.plannedAt) {
      slot.supersededAt = next.effectiveFrom
      slot.status = 'cancelled'
    } else {
      slot.status = expired(slot, now, eligibleAfter)
    }
    slots.push(slot)
    changed.add(slot)
  }
}

// A correction can reattach the original after it was superseded. Only
// a retained link, not a late entry, still reserves a replacement.
function holdsReservation(slot: ScheduleSlot, session: Session | undefined) {
  return slot.supersededAt === undefined || !!(slot.retainedFor && session)
}

// All calls run inside the caller's write transaction. Only the latest
// revision can grow. Its predecessor is filled up to the change first.
export async function materialize(
  db: WorkoutDatabase, profile: Profile, now: number, eligibleAfter: number | null, releasedDaySlotId?: string | null,
) {
  return materializeSchedule(db, profile, now, eligibleAfter, releasedDaySlotId, 'complete')
}

async function materializeSchedule(
  db: WorkoutDatabase, profile: Profile, now: number, eligibleAfter: number | null,
  releasedDaySlotId: string | null | undefined, phase: 'attaching' | 'complete',
) {
  const versions = await db.scheduleRevisions.where('scheduleId').equals(profile.id).sortBy('revision')
  let current = versions.at(-1)
  if (!current) {
    const times = readInitialSchedule(profile)
    if (!times.length) return
    current = revision(profile, times, now, 1)
    await db.scheduleRevisions.add(current)
  }
  const slots = await db.scheduleSlots.where('scheduleId').equals(profile.id).toArray()
  const changed = new Set<ScheduleSlot>()
  const linked = new Set<string>()
  for (const slot of slots) {
    if (slot.linkedSessionId) linked.add(slot.linkedSessionId)
    if (slot.retainedSessionId) linked.add(slot.retainedSessionId)
  }
  const existing = new Map((await db.sessions.bulkGet([...linked])).map(session => [session?.id, session]))
  for (const slot of slots) {
    // A displaced workout can be deleted on another day. Forget only
    // that reservation, even when someone else is using the occurrence.
    if (slot.retainedSessionId && !existing.has(slot.retainedSessionId)) {
      slot.retainedSessionId = undefined
      changed.add(slot)
    }
    if (slot.status === 'cancelled') continue
    const session = slot.linkedSessionId && existing.get(slot.linkedSessionId)
    // A later edit can reserve the released time again, this time for
    // its new occupant. Replay from the revision it actually occupied,
    // keeping the earliest revision for entries predating both edits.
    if (session && slot.retainedRevisionId && slot.retainedSessionId !== session.id &&
        slot.scheduleRevisionId !== slot.retainedRevisionId && releaseRevision(slot, versions)) {
      slot.firstRevisionId ??= slot.retainedRevisionId
      slot.retainedRevisionId = undefined
      slot.retainedSessionId = undefined
      slot.releasedAt = undefined
      slot.retainedFor = undefined
      changed.add(slot)
    }
    // A correction can reattach a retained result after a later revision's
    // slots were generated. Advance its reservation even inside that horizon.
    const retains = session && slot.retainedFor && releaseRevision(slot, versions)
    if (retains && slot.retainedFor !== retains.id) {
      slot.retainedFor = retains.id
      changed.add(slot)
    }
    if (session && !session.openProfileId) continue
    const released = !session && releaseRevision(slot, versions)
    // Record when the occurrence first became free, on both deletion
    // and a move to another date. Later borrowers do not move this boundary.
    if (released && !slot.retainedRevisionId) slot.releasedAt = now
    // A date edit and a deletion both free the original day. If that
    // weekday disappeared, there is no new calendar time to retain.
    // An earlier correction may have closed the original interval before
    // this weekday returned. Its later reservations still need releasing.
    if (released && !keepsWeekday(released, slot) &&
        (slot.supersededAt === undefined || slot.retainedFor === released.id)) {
      // finishSlot has already detached an edited session. Its reservation
      // must survive a correction back to the original day, just as on deletion.
      restoreDay(slots, versions, slot, slotDate(slot), now, changed, slot.id === releasedDaySlotId)
    }
    // A round trip may have filled gaps in several revisions. Even if a
    // replacement has already elapsed, it was reserved by this same result.
    // Keep those alternatives cancelled when the original takes its place.
    if (released && slot.id === releasedDaySlotId && slot.retainedFor === released.id && keepsWeekday(released, slot)) {
      slot.supersededAt = undefined
      for (const item of slots) {
        if (item.restoredFor !== slot.id || !item.covered) continue
        item.covered = false
        changed.add(item)
      }
    }
    // A retrospective link temporarily reopens an automatic cancellation.
    // Once detached, its replacement is the only scheduled time again.
    if (!session && slot.supersededAt !== undefined) {
      slot.linkedSessionId = null
      slot.status = 'cancelled'
      changed.add(slot)
      continue
    }
    if (released) {
      if (slot.timezone !== released.timezone) slot.movedFromTimezone ??= slot.timezone
      slot.timezone = released.timezone
      slot.retainedRevisionId ??= slot.scheduleRevisionId
      slot.scheduleRevisionId = released.id
    }
    let status: ScheduleSlot['status'] = expired(slot, now, eligibleAfter)
    if (session) {
      // An empty start can expire without losing the link needed to resume it.
      const sets = await db.setLogs.where('sessionId').equals(session.id).toArray()
      if (hasSlotAttempt(slot, sets)) status = 'planned'
    }
    const linkedSessionId = session ? session.id : null
    if (!released && slot.status === status && slot.linkedSessionId === linkedSessionId) continue
    slot.linkedSessionId = linkedSessionId
    slot.status = status
    changed.add(slot)
  }
  // Manual attachment sees only the history before the recorded workout.
  // Wait for the final pass in this transaction with the full recovery
  // deadline before persisting a repair inside an already generated day.
  if (phase === 'complete') {
    const deadlineAt = revisionDeadlines(db, profile.id, eligibleAfter)
    for (const slot of slots) {
      const session = slot.linkedSessionId ? existing.get(slot.linkedSessionId) : undefined
      if (!slot.retainedRevisionId && !(session && holdsReservation(slot, session))) continue
      await repairDoubleReservation(slot, versions, slots, changed, now, eligibleAfter, session?.startedAt, deadlineAt)
    }
  }
  const through = horizon(now, current.timezone)
  if (!current.through || current.through < through) {
    const filledTimes = new Set<number>()
    for (const slot of slots) {
      const session = slot.linkedSessionId ? existing.get(slot.linkedSessionId) : undefined
      if (!holdsReservation(slot, session)) continue
      if (!session && slot.status !== 'planned') continue
      // An earlier revision can still hold this result's place after the
      // original start has passed. Reserve one time, never the whole day.
      const retain = session && releaseRevision(slot, versions)
      // A first change after the start leaves the historical occurrence
      // intact. Generate its alternatives so deletion can uncover them.
      // A time that crosses midnight between zones still holds its place
      // on the recorded date, without blocking other times that day.
      if (session && !retain && matchesSlotDay(slot, session.startedAt, current.timezone, slotDate(slot))) continue
      for (const date of reservedDates(slot, versions)) {
        const time = replacementTime(current, date, slot.plannedAt, filledTimes)
        if (Number.isFinite(time)) filledTimes.add(time)
      }
    }
    for (const occurrence of occurrences(current, through)) {
      if (filledTimes.has(occurrence.plannedAt)) continue
      const slot = scheduledSlot(current, occurrence)
      slot.status = expired(slot, now, eligibleAfter)
      slots.push(slot)
      changed.add(slot)
    }
    await db.scheduleRevisions.put({ ...current, through })
  }
  // Only a later schedule's automatic replacement is covered. Never hide
  // a second time from the same revision or revive an explicit cancellation.
  const results = new Map<string, { startedAt: number; slot: ScheduleSlot }>()
  for (const slot of slots) {
    const session = slot.linkedSessionId && existing.get(slot.linkedSessionId)
    if (session && !session.openProfileId) {
      results.set(slotDate(slot), { startedAt: session.startedAt, slot })
    }
  }
  const revisions = new Map(versions.map(version => [version.id, version]))
  for (const slot of slots) {
    if (slot.linkedSessionId || slot.movedFrom !== null || (slot.status === 'cancelled' && !slot.covered)) continue
    const performed = results.get(slotDate(slot))
    // A released time still occupies the place it held in its own revision.
    const version = revisions.get(slot.retainedRevisionId ?? slot.scheduleRevisionId)!
    const covered = performed !== undefined && performed.startedAt < version.effectiveFrom &&
      slot.plannedAt === replacementTime(version, slotDate(slot), performed.slot.plannedAt)
    // A replacement may already be covered by an intermediate result
    // when a correction returns to the retained original. Transfer its
    // reservation even if the visible status did not change.
    if (covered && performed.slot.retainedFor && slot.restoredFor !== performed.slot.id) {
      slot.restoredFor = performed.slot.id
      changed.add(slot)
    }
    if (covered === !!slot.covered) continue
    slot.covered = covered
    slot.status = covered ? 'cancelled' : expired(slot, now, eligibleAfter)
    changed.add(slot)
  }
  if (changed.size) await db.scheduleSlots.bulkPut([...changed])
  return { current, slots, versions }
}

export async function editSchedule(
  db: WorkoutDatabase, profile: Profile, expectedId: string | null, edit: ScheduleEdit, now: number, eligibleAfter: number | null,
) {
  const state = await materialize(db, profile, now, eligibleAfter)
  if ((state?.current.id ?? null) !== expectedId || (state && now < state.current.effectiveFrom)) {
    throw new RangeError('Расписание изменилось. Проверьте текущую неделю')
  }
  const editable = (slot: ScheduleSlot) => slot.status === 'planned' && !slot.linkedSessionId && slot.plannedAt > now
  if (edit.kind === 'revise') {
    const updated = {
      ...profile, timezone: edit.timezone.trim(),
      preferences: { ...profile.preferences, currentSchedule: JSON.stringify(edit.times) },
    }
    const next = revision(updated, edit.times, now, (state?.current.revision ?? 0) + 1)
    const future = state?.slots.filter(slot => editable(slot) || (slot.covered && slot.plannedAt > now)) ?? []
    for (const slot of future) {
      slot.status = 'cancelled'
      slot.supersededAt = next.effectiveFrom
      if (slot.covered) slot.covered = false
    }
    if (future.length) await db.scheduleSlots.bulkPut(future)
    await db.profiles.put(updated)
    await db.scheduleRevisions.add(next)
    await materialize(db, updated, now, eligibleAfter)
    return
  }
  if (!state) throw new RangeError('Занятие не найдено')
  const { current, slots } = state
  const slot = slots.find(item => item.id === edit.slot.id)
  if (!slot || !editable(slot) || slot.plannedAt !== edit.slot.plannedAt || slot.timezone !== edit.slot.timezone) {
    throw new RangeError('Перенос и отмена доступны только для будущего свободного занятия')
  }
  if (edit.kind === 'cancel') {
    await db.scheduleSlots.put({ ...slot, status: 'cancelled', restoredFor: undefined })
    return
  }
  const plannedAt = localInstant(edit.date, edit.time, current.timezone)
  if (plannedAt <= now || workoutLocalDate(plannedAt, current.timezone) !== edit.date) {
    throw new RangeError('Укажите будущее занятие в выбранном часовом поясе')
  }
  const alreadyTrained = await db.sessions.where('profileId').equals(profile.id)
    .filter(session => session.localDate === edit.date && session.status !== 'abandoned').first()
  const occupied = slots.some(item => item.id !== slot.id && item.status !== 'cancelled' &&
    reservedDates(item, state.versions).includes(edit.date))
  // Beyond the materialized window a regular weekday is already reserved.
  const weekday = new Date(edit.date).getUTCDay() || 7
  if (alreadyTrained || occupied || (edit.date > horizon(now, current.timezone) && current.weekdays.includes(weekday))) {
    throw new RangeError('На этот день уже назначено занятие')
  }
  // Confirming the new wall time can be an explicit move to the same instant.
  if (slot.plannedAt === plannedAt && (slot.movedFrom !== null || !slot.movedFromTimezone)) return
  await db.scheduleSlots.put({
    ...slot, plannedAt, timezone: current.timezone, scheduleRevisionId: current.id,
    firstRevisionId: undefined, retainedRevisionId: undefined, retainedSessionId: undefined,
    releasedAt: undefined, retainedFor: undefined,
    movedFrom: slot.movedFrom ?? slot.plannedAt,
  })
}

async function hasOtherSession(db: WorkoutDatabase, session: Session) {
  return db.sessions.where('profileId').equals(session.profileId)
    .filter(item => item.id !== session.id && item.localDate === session.localDate && item.status !== 'abandoned').first()
}

export async function attachSlot(db: WorkoutDatabase, profile: Profile, session: Session, eligibleAfter: number | null) {
  const state = await materialize(db, profile, session.startedAt, eligibleAfter)
  if (!state) {
    if (session.slotId !== null) throw new RangeError('Занятие не найдено')
    return
  }
  const date = workoutLocalDate(session.startedAt, profile.timezone)
  if (session.localDate !== date || session.timezoneAtStart !== profile.timezone) {
    throw new RangeError('Часовой пояс изменился. Проверьте дату начала')
  }
  const sameDay = state.slots.filter(slot => slotDate(slot) === date)
  // An allowed non-pull workout can start before the pull recovery deadline.
  const recovered = eligibleAfter !== null && eligibleAfter <= session.startedAt ? eligibleAfter : null
  const candidate = await hasOtherSession(db, session) ? undefined :
    availableSlot(sameDay, state.versions, session.startedAt, recovered)?.slot
  if (session.slotId !== null && session.slotId !== candidate?.id) throw new RangeError('Занятие уже изменилось')
  session.slotId = candidate?.id ?? null
  if (candidate) await db.scheduleSlots.put({ ...candidate, linkedSessionId: session.id })
}

export async function finishSlot(
  db: WorkoutDatabase, session: Session, attempted: boolean, eligibleAfter: number | null,
  movedFrom?: ScheduleRevision[],
) {
  if (!session.slotId) return
  const slot = await db.scheduleSlots.get(session.slotId)
  if (!slot || slot.linkedSessionId !== session.id) throw new RangeError('Связь с расписанием изменилась')
  if (attempted) {
    slot.status = session.status === 'completed' ? 'completed' : 'partial'
  } else {
    // Only the displaced workout can replay its old reservation. Borrowing
    // the released time and moving away again must not transfer ownership.
    if (movedFrom && !slot.retainedRevisionId && releaseRevision(slot, movedFrom)) slot.retainedSessionId = session.id
    slot.status = expired(slot, session.endedAt!, eligibleAfter)
    slot.linkedSessionId = null
    session.slotId = null
  }
  await db.scheduleSlots.put(slot)
}

// A completed future slot can suppress a whole series of replacements.
// Resolve that gap by the recorded day, including after a date correction
// or deletion has released the slot into a different calendar.
function restoreDay(
  slots: ScheduleSlot[], versions: ScheduleRevision[], original: ScheduleSlot,
  date: string, asOf: number, changes: Set<ScheduleSlot>, justReleased = false,
) {
  const originId = original.retainedRevisionId ?? original.scheduleRevisionId
  // A retrospective correction can display an earlier revision without
  // moving the boundary at which this occurrence was actually replaced.
  const boundary = original.firstRevisionId && original.supersededAt !== undefined
    ? versions.findIndex(version => version.effectiveFrom === original.supersededAt) : -1
  const index = boundary > 0 ? boundary - 1 : versions.findIndex(version => version.id === originId)
  const origin = versions[index]
  const first = versions[index + 1]
  if (!first || first.effectiveFrom >= original.plannedAt || first.effectiveFrom > asOf) return
  const prior = { ...original, scheduleRevisionId: origin.id, timezone: origin.timezone }
  if (slotDate(prior) !== date) return

  // Removing a weekday also closes the old interval, even when there
  // is no replacement. An earlier correction can still use its ID.
  // Only a correction can temporarily close a retained result. Remember
  // its reservation even if the new time predates the revision. A late
  // entry on an already superseded slot must not acquire that reservation.
  // A prior date edit may already have released it into a later revision.
  if (original.supersededAt === undefined && (original.linkedSessionId || justReleased || original.retainedRevisionId)) {
    original.retainedFor = releaseRevision(prior, versions)?.id
  }
  original.scheduleRevisionId = origin.id
  original.timezone = origin.timezone
  original.retainedRevisionId = undefined
  original.retainedSessionId = undefined
  original.releasedAt = undefined
  original.supersededAt = first.effectiveFrom
  changes.add(original)
  for (let i = index + 1; i < versions.length; i++) {
    const version = versions[i]
    if (workoutLocalDate(version.effectiveFrom, version.timezone) !== date) continue
    for (const occurrence of occurrences({ ...version, through: null }, date)) {
      // Match the particular time even if a different start on this day
      // already exists or this occurrence was explicitly cancelled or moved.
      const existing = slots.find(slot => slot.scheduleRevisionId === version.id && slot.originalLocalDate === date &&
        (slot.movedFrom ?? slot.plannedAt) === occurrence.plannedAt)
      if (existing) {
        if (existing.restoredFor === original.id && !existing.covered &&
            existing.status === 'cancelled' && existing.supersededAt === undefined) {
          existing.status = 'planned'
          changes.add(existing)
        }
        continue
      }
      const slot = scheduledSlot(version, occurrence)
      if (slot.plannedAt === replacementTime(version, date, original.plannedAt)) slot.restoredFor = original.id
      const next = versions[i + 1]
      if (next && next.effectiveFrom < slot.plannedAt) {
        slot.supersededAt = next.effectiveFrom
        slot.status = 'cancelled'
      }
      slots.push(slot)
      changes.add(slot)
    }
  }
}

// A retrospective entry uses the occurrence on the recorded local date,
// including a retained occurrence from an earlier schedule revision.
export async function attachManual(
  db: WorkoutDatabase, profile: Profile, session: Session, now: number, deadline: number | null, previous?: Session,
) {
  const state = await materializeSchedule(db, profile, now, null, undefined, 'attaching')
  if (!state) return
  // Editing only the sets must not claim a slot freed by another entry.
  if (previous && !previous.slotId && previous.startedAt === session.startedAt) return
  // The linked workout owns its day even when its old slot is no
  // longer eligible. A second unplanned entry cannot displace it.
  const ownsDay = previous?.slotId && previous.localDate === session.localDate
  const occupied = !ownsDay && await hasOtherSession(db, session)
  // A new entry predating a deleted workout's release can replay the
  // schedule at its recorded start. From the release minute onwards,
  // both entry paths see the free occurrence. Manual times omit seconds.
  // Never infer a historical reservation from a missing owner alone.
  // A return from another date is still the same workout. Only an
  // actual new entry can take over a deleted workout’s reservation.
  const reentering = (slot: ScheduleSlot) => !previous &&
    !slot.retainedSessionId && slot.releasedAt !== undefined &&
    session.startedAt < Math.floor(slot.releasedAt / 60_000) * 60_000
  if (!occupied && previous?.startedAt !== session.startedAt) {
    const changes = new Set<ScheduleSlot>()
    const retained = state.slots.filter(slot => slot.linkedSessionId === session.id ||
      (!slot.linkedSessionId && slot.retainedRevisionId))
    for (const slot of retained) {
      if (slot.status === 'cancelled' && slot.supersededAt === undefined) continue
      // A different workout sees the same free occurrence as a regular
      // start, including when its time or date is subsequently corrected.
      if (slot.retainedRevisionId && slot.retainedSessionId !== session.id && !reentering(slot)) continue
      // A date detour can already have detached the intermediate occurrence
      // and advanced it to a later revision. Returning before its origin
      // still frees its reservation through now, just as a direct edit does.
      const originId = slot.retainedRevisionId ?? slot.scheduleRevisionId
      const returning = state.versions.some(version => version.id === originId && session.startedAt < version.effectiveFrom)
      restoreDay(state.slots, state.versions, slot, session.localDate, returning ? now : session.startedAt, changes)
    }
    if (changes.size) await db.scheduleSlots.bulkPut([...changes])
  }
  // The workout may be entered long after it happened. Use the deadline
  // at its recorded start, before this entry could reset the recovery clock.
  const recovered = deadline !== null && deadline <= session.startedAt ? deadline : null
  const { day, candidates } = slotsForSessionStart(
    state.slots, state.versions, session.startedAt, session.timezoneAtStart, session.localDate, recovered, true,
  )
  // A retrospective match projects the occurrence into the recorded calendar.
  // Borrowing a released time must not persist that projection over the
  // revision that actually released it, even on a return from another date.
  const preserveRevision = (slot: ScheduleSlot) => slot.firstRevisionId ||
    (slot.retainedRevisionId && slot.retainedSessionId !== session.id)
  const match = candidates[0]
  const candidate = match && preserveRevision(match) ? state.slots.find(slot => slot.id === match.id) : match
  const previousOnDay = previous?.slotId && candidates.find(slot => slot.id === previous.slotId)
  // Correcting the time across recovery can change the earliest eligible
  // occurrence even though the day and the schedule revision did not change.
  if (previousOnDay && (previous?.startedAt === session.startedAt || previousOnDay.id === candidate?.id)) {
    session.slotId = previousOnDay.id
    if (previousOnDay.retainedRevisionId && !preserveRevision(previousOnDay)) await db.scheduleSlots.put(previousOnDay)
    return
  }
  if (previous?.slotId) {
    const movedFrom = previous.localDate !== session.localDate ? state.versions : undefined
    await finishSlot(db, { ...previous, endedAt: now }, false, null, movedFrom)
  }
  if (occupied || day.some(slot => slot.linkedSessionId && slot.id !== previous?.slotId)) return
  if (!candidate) return
  session.slotId = candidate.id
  // A re-entry before the schedule change still matches the original.
  // Remember whose reservation to replay on a later correction, even
  // across a date detour. A live start never inherits this reservation.
  if (candidate.retainedRevisionId && reentering(candidate)) candidate.retainedSessionId = session.id
  if (candidate.covered) candidate.covered = false
  await db.scheduleSlots.put({ ...candidate, linkedSessionId: session.id, status: 'completed' })
}
