import type { Profile, Session, WorkoutDatabase } from './workoutRepository'
import { checkSchedule, readInitialSchedule, workoutLocalDate, type ScheduleSlot as WeeklyTime } from '../workout/stageA'
import {
  availableSlot, hasSlotAttempt, horizon, localInstant, matchesSlotDay, occurrences, releaseRevision, retainedAtRevision,
  reservationCases, slotDate, slotsForSessionStart, slotStart,
  type ScheduleRevision, type ScheduleSlot,
} from '../workout/schedule'

export type ReservationQuestion = {
  revisionId: string
  originalLocalDate: string
  plannedAt: number
  timezone: string
  originalId: string
  delayedIds: string[]
  supersededAt?: number
}

export type ScheduleEdit =
  | { kind: 'resolve'; question: ReservationQuestion; action: 'keep' | 'restore' }
  | { kind: 'revise'; times: WeeklyTime[]; timezone: string }
  | { kind: 'cancel'; slot: ScheduleSlot }
  | { kind: 'move'; slot: ScheduleSlot; date: string; time: string }

function revision(
  profile: Profile, times: WeeklyTime[], now: number, version: number, generationEligibleAfter: number | null,
): ScheduleRevision {
  checkSchedule(times, profile.timezone, now)
  return {
    id: crypto.randomUUID(), scheduleId: profile.id, revision: version,
    weekdays: times.map(item => item.weekday), localTime: times.map(item => item.time),
    timezone: profile.timezone, through: null, generationEligibleAfter,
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
// replaces its revision ID. An unresolved source in the replayed history
// matters even across zones. Sources confined to later revisions cannot
// have displaced a start at this boundary.
function moveAllowsReplay(
  slot: ScheduleSlot, versions: ScheduleRevision[], slots: ScheduleSlot[], history: ScheduleRevision[],
  occupiedTimes: Map<ScheduleRevision, Set<number>>,
) {
  const date = slot.originalLocalDate
  const time = slot.movedFrom!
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
    if (!source && !records.length && (!history.includes(version) || occupiedTimes.get(version)?.has(time))) continue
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

function untouched(slot: ScheduleSlot | null | undefined): slot is ScheduleSlot {
  return !!slot && !!independentStart(slot) && slot.movedFrom === null && !slot.linkedSessionId &&
    !slot.retainedFor && !slot.retainedSessionId && slot.releasedAt === undefined &&
    slot.covered === undefined && slot.supersededAt === undefined &&
    (slot.status === 'planned' || slot.status === 'missed')
}

type ReservationGap = ReservationQuestion & { automatic: boolean }

type ReservationReplay = {
  added: Set<string>
  retired: Set<string>
  excess: Set<ScheduleSlot>
}

function independentStart(slot: ScheduleSlot | null | undefined) {
  return slot && !slot.restoredFor && !slot.retainedRevisionId && !slot.firstRevisionId &&
    !slot.movedFromTimezone && !slot.covered
}

// A correction can expose the same reserved place in several calendars.
// Follow its recorded ownership even while an intermediate occurrence is
// linked. A cancelled replacement still documents the original reservation,
// but an explicit cancellation ends its participation in live coverage.
function replacementIds(original: ScheduleSlot, slots: ScheduleSlot[], live = false) {
  const ids = new Set([original.id])
  let added = true
  while (added) {
    added = false
    for (const slot of slots) {
      if (!slot.restoredFor || !ids.has(slot.restoredFor) || ids.has(slot.id) || slot.movedFrom !== null) continue
      if (live && slot.status === 'cancelled' && slot.covered === undefined && slot.supersededAt === undefined) continue
      ids.add(slot.id)
      added = true
    }
  }
  return ids
}

// Inspect the persisted calendar without changing it. The same analysis is
// used by the live calendar and by the transaction accepting a decision.
function inspectReservations(
  original: ScheduleSlot, versions: ScheduleRevision[], slots: ScheduleSlot[],
  now: number, startedAt: number | undefined, gaps: ReservationGap[], dependent: Set<string>, replay?: ReservationReplay,
) {
  const origin = versions.findIndex(version => version.id === (original.retainedRevisionId ?? original.scheduleRevisionId))
  if (origin < 0 || origin === versions.length - 1) return
  const zone = versions[origin].timezone
  const recorded = { ...original, timezone: zone }
  const date = slotDate(recorded)
  const replacements = replacementIds(original, slots)
  // Reconstruct possible repairs from the closed prefix on every read. A row
  // inserted by an earlier upgrade has no dedicated provenance field.
  const repaired = new Set<string>()
  // Only the alternative history contains these starts. They can reserve
  // a place at a later edit without becoming persisted slots or questions.
  const projected: ScheduleSlot[] = []
  const occupiedTimes = new Map<ScheduleRevision, Set<number>>()
  let reservation: ScheduleRevision | undefined
  for (let i = origin + 1; i < versions.length; i++) {
    const version = versions[i]
    if (version.effectiveFrom > now) break
    // As in releaseRevision, the last edit before the original start fixes
    // the reserved calendar. Later edits change only the replacement times.
    if (version.effectiveFrom < original.plannedAt) reservation = version
    if (!reservation) break
    // A release ends the original reservation, but an independent repair
    // on that day can still displace a start at a later boundary.
    const released = original.retainedRevisionId && reservation !== version &&
      (original.releasedAt === undefined || original.releasedAt <= version.effectiveFrom)
    if (!original.retainedRevisionId) {
      if (startedAt === undefined) {
        // A detached original is evidence only where its replacement was exposed.
        if (!original.retainedFor || !slots.some(slot => slot.id !== original.id && replacements.has(slot.id) &&
            slot.scheduleRevisionId === version.id && slot.originalLocalDate === date)) continue
      } else if (startedAt > reservation.effectiveFrom) continue
    }
    const decision = version.reservationDecisions?.find(item => item.originalLocalDate === date)
    if (decision?.action === 'restore') {
      for (const slot of slots) {
        if (slot.scheduleRevisionId === version.id && slot.originalLocalDate === date &&
            (slot.movedFrom ?? slot.plannedAt) === decision.plannedAt) repaired.add(slot.id)
      }
    }
    if (!version.through || version.through < date || reservation.timezone === zone || decision ||
        !keepsWeekday(reservation, recorded) ||
        workoutLocalDate(original.plannedAt, reservation.timezone) !== date) continue
    // Match the original against the full day, including an exact past start.
    // Such a match consumes no alternative but later repairs still compete.
    const exact = replacementTime(version, date, original.plannedAt) === original.plannedAt
    const starts = occurrences({ ...version, through: null }, date, date)
      .filter(start => start.plannedAt !== original.plannedAt).sort((a, b) => a.plannedAt - b.plannedAt)
    if (!starts.length) continue
    // A move or cancellation still accounts for its original time. Another
    // retained result on this day could legitimately occupy the second time.
    const history = versions.slice(0, i + 1)
    const accounted = new Map<number, ScheduleSlot | null>()
    const pending = projected.filter(slot => slot.plannedAt <= version.effectiveFrom &&
      replacementTime(version, date, slot.plannedAt) > version.effectiveFrom)
    const free: ScheduleSlot[] = []
    const reserved = exact || released ? 0 : 1
    if (released && !exact && original.status !== 'cancelled' &&
        retainedAtRevision(original, version, version.effectiveFrom)) free.push(original)
    const moves: ScheduleSlot[] = []
    const ambiguous = slots.some(slot => {
      // These rows represent the original reservation itself. Counting one
      // as an independent start would shorten the missing prefix twice.
      if (replacements.has(slot.id)) return false
      if (slot.scheduleRevisionId === version.id && slot.originalLocalDate === date) {
        const time = slot.movedFrom ?? slot.plannedAt
        // Duplicate records cannot establish a unique source.
        accounted.set(time, accounted.has(time) ? null : slot)
      }
      if (slot.movedFrom !== null && workoutLocalDate(slot.movedFrom, version.timezone) === date) moves.push(slot)
      if (!slot.linkedSessionId && !slot.retainedRevisionId && !slot.movedFromTimezone) {
        // A free start can have expired since the edit. Replay its eligibility
        // at generation, including a recovery delay. An exact match at or
        // before the edit consumes no future alternative.
        if ((slot.status !== 'cancelled' || replay?.retired.has(slot.id)) && retainedAtRevision(slot, version, version.effectiveFrom) &&
            couldReserveDate(slot, date, history) && replacementTime(version, date, slot.plannedAt) > version.effectiveFrom) {
          free.push(slot)
        }
        return false
      }
      return couldReserveDate(slot, date, history)
    })
    // The old generator consumed exactly one extra alternative. All starts
    // through that gap must be absent and every later start accounted for.
    if (ambiguous) continue
    const cases = reservationCases([...free, ...pending], version).map(active => {
      const actual = active.filter(slot => !pending.includes(slot) && !replay?.retired.has(slot.id))
      const occupied = reserved + actual.length
      const prior = active.filter(slot => !pending.includes(slot) && !replay?.added.has(slot.id))
      const before = reserved + prior.length
      const generated = before - prior.filter(slot => repaired.has(slot.id)).length
      const legacy = occupied - actual.filter(slot => repaired.has(slot.id) || replay?.added.has(slot.id)).length
      const alternate = reserved + active.filter(slot => !dependent.has(slot.id) && !replay?.retired.has(slot.id)).length
      return { occupied, before, legacy, alternate, generated }
    })
    // Replay occupancy before the answer. A held result takes the first
    // alternative even without a snapshot after its original start.
    // Once released it competes as a free start. A tie proves no order.
    const heldBeforeRelease = original.retainedRevisionId && original.releasedAt !== undefined &&
      version.effectiveFrom < original.releasedAt
    const freeAfterRelease = released && original.releasedAt !== undefined && original.releasedAt < version.effectiveFrom
    const held = !released && (startedAt !== undefined || heldBeforeRelease)
    if ((held || freeAfterRelease) && (version.generationEligibleAfter !== undefined ||
        (held && !exact && version.effectiveFrom > original.plannedAt))) {
      const count = Math.min(...cases.map(item => item.generated))
      const unavailable = new Set(starts.slice(0, count).map(start => start.plannedAt))
      // A later calendar with a snapshot replaces future starts. Its
      // moved row cannot come from the old, superseded choice.
      if (version.generationEligibleAfter === undefined && cases.some(item => item.generated > count)) {
        const choice = starts[count]?.plannedAt
        const moved = moves.filter(slot => slot.movedFrom === choice)
        if (moved.length === 1 && versions.slice(i + 1).some(v => v.id === moved[0].scheduleRevisionId &&
            v.generationEligibleAfter !== undefined && v.effectiveFrom < choice)) unavailable.add(choice)
      }
      occupiedTimes.set(version, unavailable)
    }
    if (moves.some(slot => !moveAllowsReplay(slot, versions, slots, history, occupiedTimes))) {
      occupiedTimes.delete(version)
      continue
    }
    // Retire only places displaced under every admissible deadline. Pending
    // places remain editable and can themselves affect a subsequent edit.
    const next = versions[i + 1]
    const project = (plannedAt: number) => {
      if (next && next.effectiveFrom >= plannedAt) projected.push({
        ...recorded, plannedAt, timezone: version.timezone, originalLocalDate: date,
        movedFrom: null, movedFromTimezone: undefined,
      })
    }
    const addGap = (plannedAt: number, automatic: boolean) => {
      if (!automatic) project(plannedAt)
      gaps.push({
        revisionId: version.id, originalLocalDate: date, plannedAt,
        timezone: version.timezone, originalId: original.id,
        delayedIds: free.filter(slot => slot.plannedAt < version.effectiveFrom).map(slot => slot.id).sort(),
        ...(next && next.effectiveFrom < plannedAt ? { supersededAt: next.effectiveFrom } : {}),
        automatic,
      })
    }
    for (const [index, start] of starts.entries()) {
      // A retired occurrence may itself have taken a place at this edit.
      // Return that place even when there was no legacy double reservation.
      if (!accounted.has(start.plannedAt) && cases.every(item => index >= item.occupied && index < item.before)) {
        addGap(start.plannedAt, true)
      }
      // When a pending start disappears, the alternative gains the place
      // it occupied. Carry that missing start forward just like the first gap.
      if (!accounted.has(start.plannedAt) && cases.some(item => index >= item.alternate && index < item.occupied)) {
        project(start.plannedAt)
      }
      const slot = accounted.get(start.plannedAt)
      if (!untouched(slot)) continue
      if (cases.every(item => index >= item.before && index < item.occupied)) replay?.excess.add(slot)
      if (cases.some(item => index >= item.occupied && index < item.alternate)) dependent.add(slot.id)
    }
    if (released || exact || starts.length < 2 || cases.some(item => item.occupied !== item.alternate)) continue
    const missing = starts.filter(start => !accounted.has(start.plannedAt)).length
    if (starts.slice(0, missing).some(start => accounted.has(start.plannedAt))) continue
    const tail = missing < starts.length ? accounted.get(starts[missing].plannedAt) : undefined
    // Classify this tail using only evidence available before this revision.
    const generatedTail = !!tail && independentStart(tail) && !repaired.has(tail.id) && !replay?.added.has(tail.id)
    // A possible repair affects legacy occupancy only at later boundaries.
    if (tail && missing > 0 && cases.some(item => item.occupied === missing)) repaired.add(tail.id)
    if (!cases.some(item => item.occupied + 1 === missing)) continue
    const uncertain = cases.some(item => Math.min(starts.length, item.occupied) === missing &&
      (!generatedTail || item.legacy + 1 <= missing))
    if (!gaps.some(gap => gap.revisionId === version.id && gap.originalLocalDate === date &&
        gap.plannedAt === starts[missing - 1].plannedAt)) addGap(starts[missing - 1].plannedAt, !uncertain)
  }
}

function reservationGaps(
  versions: ScheduleRevision[], slots: ScheduleSlot[], sessions: ReadonlyMap<string | undefined, Session | undefined>,
  now: number, replay?: ReservationReplay, dependent = new Set<string>(),
) {
  const gaps: ReservationGap[] = []
  for (const slot of slots) {
    const session = slot.linkedSessionId ? sessions.get(slot.linkedSessionId) : undefined
    if (!slot.retainedRevisionId && !(session && holdsReservation(slot, session)) &&
        !(slot.retainedFor && slot.supersededAt !== undefined && !slot.linkedSessionId)) continue
    inspectReservations(slot, versions, slots, now, session?.startedAt, gaps, dependent, replay)
  }
  return gaps
}

export function reservationQuestions(
  versions: ScheduleRevision[], slots: ScheduleSlot[], sessions: ReadonlyMap<string | undefined, Session | undefined>,
  now: number, dependent = new Set<string>(),
): ReservationQuestion[] {
  return reservationGaps(versions, slots, sessions, now, undefined, dependent).filter(gap => !gap.automatic)
    .map(({ revisionId, originalLocalDate, plannedAt, timezone, originalId, delayedIds, supersededAt }) => ({
      revisionId, originalLocalDate, plannedAt, timezone, originalId, delayedIds, supersededAt,
    }))
}

function restoredSlot(version: ScheduleRevision, gap: ReservationQuestion, now: number, eligibleAfter: number | null) {
  const slot = scheduledSlot(version, { originalLocalDate: gap.originalLocalDate, plannedAt: gap.plannedAt })
  if (gap.supersededAt !== undefined) {
    slot.supersededAt = gap.supersededAt
    slot.status = 'cancelled'
  } else {
    slot.status = expired(slot, now, eligibleAfter)
  }
  return slot
}

function rememberDecision(version: ScheduleRevision, gap: ReservationQuestion, action: 'keep' | 'restore') {
  version.reservationDecisions = [...(version.reservationDecisions ?? []), {
    originalLocalDate: gap.originalLocalDate, plannedAt: gap.plannedAt, action,
  }]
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
  releasedDaySlotId: string | null | undefined, phase: 'attaching' | 'complete', restoredId?: string,
) {
  const versions = await db.scheduleRevisions.where('scheduleId').equals(profile.id).sortBy('revision')
  let current = versions.at(-1)
  if (!current) {
    const times = readInitialSchedule(profile)
    if (!times.length) return
    current = revision(profile, times, now, 1, eligibleAfter)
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
  // Capture the evidence before a release changes the source revision or
  // exposes a replacement. Only the complete pass may commit a repair.
  const dependent = new Set<string>()
  const pending = reservationGaps(versions, slots, existing, now, undefined, dependent)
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
      restoreDay(slots, versions, slot, slotDate(slot), now, changed, slot.id === releasedDaySlotId, pending)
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
    let status: ScheduleSlot['status'] = dependent.has(slot.id) && untouched(slot)
      ? 'planned' : expired(slot, now, eligibleAfter)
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
  // A manual edit can temporarily detach a result. Only the complete pass
  // may commit a repair. Never infer a historical deadline from today's logs.
  const replay: ReservationReplay = { added: new Set(restoredId ? [restoredId] : []), retired: new Set(), excess: new Set() }
  let gaps = reservationGaps(versions, slots, existing, now, replay)
  if (phase === 'complete') {
    // Each boundary sees the committed prefix of the calendar. Recompute
    // only after a change, since even an elapsed repair can reserve a place
    // at a later boundary, and retiring that place can expose another gap.
    for (const version of versions) {
      let revised = false
      for (const slot of replay.excess) {
        if (slot.scheduleRevisionId !== version.id) continue
        slot.status = 'cancelled'
        replay.retired.add(slot.id)
        changed.add(slot)
        revised = true
      }
      for (const gap of gaps) {
        if (!gap.automatic || gap.revisionId !== version.id) continue
        if (slots.some(slot => slot.scheduleRevisionId === version.id &&
            slot.originalLocalDate === gap.originalLocalDate && (slot.movedFrom ?? slot.plannedAt) === gap.plannedAt)) continue
        const slot = restoredSlot(version, gap, now, eligibleAfter)
        slots.push(slot)
        changed.add(slot)
        replay.added.add(slot.id)
        revised = true
        // A repaired three-start day can otherwise look ambiguous again.
        if (version.generationEligibleAfter === undefined && gap.delayedIds.length) {
          rememberDecision(version, gap, 'restore')
          await db.scheduleRevisions.put(version)
        }
      }
      if (revised) {
        replay.excess.clear()
        gaps = reservationGaps(versions, slots, existing, now, replay)
      }
    }
  }
  const through = horizon(now, current.timezone)
  if (!current.through || current.through < through) {
    const filledTimes = new Set<number>()
    for (const slot of slots) {
      const session = slot.linkedSessionId ? existing.get(slot.linkedSessionId) : undefined
      if (!holdsReservation(slot, session)) continue
      if (!session && (slot.status !== 'planned' || slotStart(slot, eligibleAfter) < now)) continue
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
    current.through = through
    await db.scheduleRevisions.put(current)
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
  const releasedOwner = releasedDaySlotId && slots.find(slot => slot.id === releasedDaySlotId)
  if (releasedOwner && releasedOwner.restoredFor && !releasedOwner.linkedSessionId &&
      releasedOwner.status !== 'cancelled' && !releasedOwner.retainedRevisionId) {
    // Deleting an intermediate result leaves its elapsed occurrence in
    // place. Its covered alternatives must not become additional misses.
    const root = slots.find(slot => slot.id === releasedOwner.restoredFor)
    if (root?.retainedFor) {
      const replacements = replacementIds(root, slots, true)
      for (const item of slots) {
        if (!item.covered || !replacements.has(item.id) || item.linkedSessionId ||
            item.plannedAt <= releasedOwner.plannedAt || slotDate(item) !== slotDate(releasedOwner)) continue
        item.covered = false
        item.status = 'cancelled'
        changed.add(item)
      }
    }
  }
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
  // Generation or an earlier repair may have changed the dependency graph.
  // Keep the persisted row available for either answer without recording a miss.
  if (gaps.some(gap => !gap.automatic) || dependent.size) {
    const unresolved = new Set<string>()
    reservationGaps(versions, slots, existing, now, undefined, unresolved)
    for (const slot of slots) {
      if ((!dependent.has(slot.id) && !unresolved.has(slot.id)) || !untouched(slot)) continue
      const status = unresolved.has(slot.id) ? 'planned' : expired(slot, now, eligibleAfter)
      if (slot.status === status) continue
      slot.status = status
      changed.add(slot)
    }
  }
  if (changed.size) await db.scheduleSlots.bulkPut([...changed])
  return { current, slots, versions, gaps, existing }
}

export async function editSchedule(
  db: WorkoutDatabase, profile: Profile, expectedId: string | null, edit: ScheduleEdit, now: number, eligibleAfter: number | null,
) {
  const state = await materialize(db, profile, now, eligibleAfter)
  if ((state?.current.id ?? null) !== expectedId || (state && now < state.current.effectiveFrom)) {
    throw new RangeError('Расписание изменилось. Проверьте текущую неделю')
  }
  if (edit.kind === 'resolve') {
    if (!state || (edit.action !== 'keep' && edit.action !== 'restore')) {
      throw new RangeError('Проверьте выбранное занятие')
    }
    const expected = edit.question
    const gap = reservationQuestions(state.versions, state.slots, state.existing, now).find(item =>
      item.revisionId === expected.revisionId && item.originalLocalDate === expected.originalLocalDate &&
      item.plannedAt === expected.plannedAt && item.timezone === expected.timezone &&
      item.originalId === expected.originalId && item.supersededAt === expected.supersededAt &&
      item.delayedIds.length === expected.delayedIds.length && item.delayedIds.every((id, i) => id === expected.delayedIds[i]))
    if (!gap) throw new RangeError('Расписание изменилось. Проверьте занятие ещё раз')
    const version = state.versions.find(item => item.id === gap.revisionId)!
    rememberDecision(version, gap, edit.action)
    await db.scheduleRevisions.put(version)
    const restored = edit.action === 'restore' ? restoredSlot(version, gap, now, eligibleAfter) : undefined
    if (restored) await db.scheduleSlots.put(restored)
    // Both answers unblock dependent revisions inside the same transaction.
    await materializeSchedule(db, profile, now, eligibleAfter, undefined, 'complete', restored?.id)
    return
  }
  const editable = (slot: ScheduleSlot) => slot.status === 'planned' && !slot.linkedSessionId && slot.plannedAt > now
  if (edit.kind === 'revise') {
    const updated = {
      ...profile, timezone: edit.timezone.trim(),
      preferences: { ...profile.preferences, currentSchedule: JSON.stringify(edit.times) },
    }
    const next = revision(updated, edit.times, now, (state?.current.revision ?? 0) + 1, eligibleAfter)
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
    // Keep provenance for historical replay. Only automatic uncovering leaves
    // covered === false, which permits restoreDay to reuse the same ID.
    await db.scheduleSlots.put({ ...slot, status: 'cancelled', covered: undefined })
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
  pending: readonly ReservationGap[] = [],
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
    // Release exactly the place occupied by this result. Other missing
    // times may belong to earlier free starts delayed at generation.
    // Their eligibility is evaluated by inspectReservations using this
    // revision's saved deadline, or all possible deadlines for old data.
    const replacement = replacementTime(version, date, original.plannedAt)
    if (!Number.isFinite(replacement) || replacement <= version.effectiveFrom) continue
    for (const occurrence of occurrences({ ...version, through: null }, date, date)) {
      if (occurrence.plannedAt !== replacement) continue
      // Match the particular time even if a different start on this day
      // already exists or this occurrence was explicitly cancelled or moved.
      const existing = slots.find(slot => slot.scheduleRevisionId === version.id && slot.originalLocalDate === date &&
        (slot.movedFrom ?? slot.plannedAt) === occurrence.plannedAt)
      if (existing) {
        if (existing.restoredFor === original.id && existing.covered === false && existing.movedFrom === null &&
            existing.status === 'cancelled' && existing.supersededAt === undefined) {
          existing.status = 'planned'
          changes.add(existing)
        }
        continue
      }
      // A replay of the original link must respect a declined or deferred
      // repair, including when a correction crosses a revision boundary.
      if (version.reservationDecisions?.some(item => item.originalLocalDate === date &&
          item.plannedAt === occurrence.plannedAt && item.action === 'keep') ||
          pending.some(item => !item.automatic && item.revisionId === version.id &&
            item.originalLocalDate === date && item.plannedAt === occurrence.plannedAt)) continue
      const slot = scheduledSlot(version, occurrence)
      slot.restoredFor = original.id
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
      restoreDay(state.slots, state.versions, slot, session.localDate, returning ? now : session.startedAt, changes, false, state.gaps)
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
