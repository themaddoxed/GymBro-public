import type { SetLog } from '../storage/workoutDatabase'
import { scheduleFormatter, toInstant, workoutLocalDate } from './stageA'

export type ScheduleRevision = {
  id: string
  scheduleId: string
  weekdays: number[]
  localTime: string[]
  timezone: string
  effectiveFrom: number
  revision: number
  through: string | null
  // Missing on older revisions. An explicit null means no recovery delay.
  generationEligibleAfter?: number | null
  reservationDecisions?: {
    originalLocalDate: string
    plannedAt: number
    action: 'keep' | 'restore'
  }[]
}

export type ScheduleSlot = {
  id: string
  scheduleId: string
  scheduleRevisionId: string
  firstRevisionId?: string
  retainedRevisionId?: string
  retainedSessionId?: string | null
  releasedAt?: number
  retainedFor?: string
  restoredFor?: string
  covered?: boolean
  supersededAt?: number
  timezone: string
  plannedAt: number
  originalLocalDate: string
  movedFrom: number | null
  movedFromTimezone?: string
  status: 'planned' | 'completed' | 'partial' | 'cancelled' | 'missed'
  linkedSessionId: string | null
}

const day = 86_400_000
const dateKey = (clock: number) => new Date(clock).toISOString().slice(0, 10)
const monday = (clock: number) => clock - (new Date(clock).getUTCDay() + 6) % 7 * day

export function localInstant(date: string, time: string, timezone: string) {
  const clock = Date.parse(date + 'T' + time + ':00Z')
  if (!Number.isFinite(clock) || new Date(clock).toISOString().slice(0, 16) !== date + 'T' + time) {
    throw new RangeError('Проверьте дату и время занятия')
  }
  return toInstant(scheduleFormatter(timezone), clock)
}

// Iterate civil days, not elapsed 24-hour intervals across a clock change.
// The cursor follows the original calendar, even after moving or cancelling.
export function occurrences(schedule: ScheduleRevision, through: string, from?: string) {
  const formatter = scheduleFormatter(schedule.timezone)
  const start = schedule.through ? Date.parse(schedule.through) + day :
    Date.parse(workoutLocalDate(schedule.effectiveFrom, schedule.timezone))
  const result: Pick<ScheduleSlot, 'originalLocalDate' | 'plannedAt'>[] = []
  const instants = new Set<number>()
  const end = Date.parse(through)
  for (let clock = from ? Math.max(start, Date.parse(from)) : start; clock <= end; clock += day) {
    const weekday = new Date(clock).getUTCDay() || 7
    schedule.weekdays.forEach((value, i) => {
      if (value !== weekday) return
      const [hour, minute] = schedule.localTime[i].split(':').map(Number)
      const plannedAt = toInstant(formatter, clock + (hour * 60 + minute) * 60_000)
      if (plannedAt > schedule.effectiveFrom || (schedule.revision === 1 && plannedAt === schedule.effectiveFrom)) {
        // A skipped wall time can shift onto another start during a clock change.
        if (instants.has(plannedAt)) return
        instants.add(plannedAt)
        result.push({ originalLocalDate: dateKey(clock), plannedAt })
      }
    })
  }
  return result
}

export function horizon(now: number, timezone: string) {
  return dateKey(Date.parse(workoutLocalDate(now, timezone)) + 56 * day)
}

export function slotDate(slot: ScheduleSlot) {
  return slot.movedFrom === null && !slot.movedFromTimezone
    ? slot.originalLocalDate : workoutLocalDate(slot.plannedAt, slot.timezone)
}

// Recovery postpones the start within this local day only. Keep the calendar instant intact.
export function slotStart(slot: ScheduleSlot, eligibleAfter: number | null) {
  return eligibleAfter !== null && eligibleAfter > slot.plannedAt &&
    workoutLocalDate(eligibleAfter, slot.timezone) === slotDate(slot) ? eligibleAfter : slot.plannedAt
}

// Given a matching date label, both instants must also fall on that day in both calendars.
export function matchesSlotDay(slot: ScheduleSlot, startedAt: number, timezone: string, date: string) {
  return slotDate(slot) === date && (slot.timezone === timezone ||
    (workoutLocalDate(slot.plannedAt, timezone) === date && workoutLocalDate(startedAt, slot.timezone) === date))
}

export function retainedAtRevision(slot: ScheduleSlot, revision: ScheduleRevision, eligibleAfter: number | null) {
  return slot.plannedAt <= revision.effectiveFrom && slotStart(slot, eligibleAfter) >= revision.effectiveFrom
}

// Evaluate every competing occurrence against the same deadline at this edit.
// A missing snapshot admits several histories. Null is a known absence of delay.
export function reservationCases(slots: ScheduleSlot[], revision: ScheduleRevision) {
  const at = revision.effectiveFrom
  const deadlines = new Set<number | null>()
  if (revision.generationEligibleAfter !== undefined) {
    deadlines.add(revision.generationEligibleAfter)
  } else {
    deadlines.add(null)
    deadlines.add(at)
    for (const slot of slots) {
      if (!retainedAtRevision(slot, revision, at)) continue
      const end = localInstant(dateKey(Date.parse(slotDate(slot)) + day), '00:00', slot.timezone)
      if (end > at && end <= at + 2 * day) deadlines.add(end)
    }
  }
  return [...deadlines].map(deadline => slots.filter(slot => retainedAtRevision(slot, revision, deadline)))
}

// Only revisions made while the occurrence was still in the future apply.
// The calendar at the planned instant is independent of when the result is removed.
export function releaseRevision(slot: ScheduleSlot, versions: readonly ScheduleRevision[]) {
  for (let i = versions.length - 1; i >= 0; i--) {
    const version = versions[i]
    if (version.id === slot.scheduleRevisionId) break
    if (version.effectiveFrom < slot.plannedAt) return version
  }
}

// The latest applicable revision on the workout's day wins, even when the
// latest overall revision only changed other days. Both entry paths use this
// rule; historical edits can also see occurrences as of the recorded start.
export function slotsForSessionStart(
  slots: ScheduleSlot[], versions: readonly ScheduleRevision[], startedAt: number,
  timezone: string, date: string, eligibleAfter: number | null, retrospective = false,
) {
  const effective = versions.filter(version => version.effectiveFrom <= startedAt)
  const current = effective.at(-1)
  const daySlots = slots.filter(slot =>
    slot.supersededAt === undefined || startedAt < slot.supersededAt,
  ).map(slot => {
    const first = slot.firstRevisionId ?? slot.retainedRevisionId
    if (!retrospective || !first) return slot
    const origin = effective.find(version => version.id === first)
    if (!origin) return slot
    const prior = releaseRevision({ ...slot, scheduleRevisionId: origin.id }, effective) ?? origin
    return { ...slot, scheduleRevisionId: prior.id, timezone: prior.timezone }
  }).filter(slot => matchesSlotDay(slot, startedAt, timezone, date))
  const day = daySlots.filter(slot => retrospective
    ? slot.status !== 'cancelled' || slot.covered || slot.supersededAt !== undefined
    : slot.status === 'planned' || slot.status === 'missed')
  // A cancellation in the current revision blocks fallback, but an older
  // revision only qualifies if it still has a surviving occurrence.
  const revision = effective.reverse().find(version =>
    (version === current ? daySlots : day).some(slot => slot.scheduleRevisionId === version.id),
  )
  // A start delayed by recovery retains priority at its revision boundary.
  const candidates = day.filter(slot => slot.scheduleRevisionId === revision?.id ||
    (revision && slot.supersededAt === undefined && retainedAtRevision(slot, revision, eligibleAfter)))
    .sort((a, b) => a.plannedAt - b.plannedAt)
  return { day, candidates }
}

export function availableSlot(
  slots: ScheduleSlot[], versions: readonly ScheduleRevision[], now: number, eligibleAfter: number | null,
) {
  const revision = versions.at(-1)
  if (!revision) return
  const earliest = workoutLocalDate(Math.max(now, eligibleAfter ?? now), revision.timezone)
  const taken = new Set(slots.filter(slot => slot.linkedSessionId).map(slotDate))
  const today = workoutLocalDate(now, revision.timezone)
  const slotToday = today >= earliest && !taken.has(today)
    ? slotsForSessionStart(slots, versions, now, revision.timezone, today, eligibleAfter).candidates[0]
    : undefined
  const slot = slotToday ?? slots.filter(item => {
    if (item.scheduleRevisionId !== revision.id || (item.status !== 'planned' && item.status !== 'missed')) return false
    const date = slotDate(item)
    return date > today && date >= earliest && !taken.has(date)
  }).sort((a, b) => a.plannedAt - b.plannedAt)[0]
  if (slot) return { slot, suggestedAt: slotStart(slot, eligibleAfter) }
}

export function hasSlotAttempt(slot: ScheduleSlot, sets: readonly Pick<SetLog, 'sessionId' | 'status' | 'attempted'>[]) {
  return sets.some(set => set.sessionId === slot.linkedSessionId && set.status === 'done' && set.attempted)
}

export function weekSummary(
  slots: ScheduleSlot[], today: string, now: number, offset: number, eligibleAfter: number | null = null,
  openSets: readonly Pick<SetLog, 'sessionId' | 'status' | 'attempted'>[] = [],
  pendingIds?: ReadonlySet<string>,
) {
  const start = monday(Date.parse(today)) + offset * 7 * day
  const from = dateKey(start)
  const until = dateKey(start + 7 * day)
  const unique = [...new Map(slots.map(slot => [slot.id, slot])).values()]
  const hasLaterMove = unique.some(slot => slot.movedFrom !== null && slot.status !== 'cancelled' && slotDate(slot) >= until)
  const week = unique
    .filter(slot => slot.status !== 'cancelled' && slotDate(slot) >= from && slotDate(slot) < until &&
      (!pendingIds?.has(slot.id) || slotStart(slot, eligibleAfter) > now))
    .sort((a, b) => a.plannedAt - b.plannedAt)
  const passed = week.filter(slot => slotStart(slot, eligibleAfter) <= now)
  const started = passed.filter(slot => slot.linkedSessionId && (
    slot.status === 'completed' || slot.status === 'partial' ||
    hasSlotAttempt(slot, openSets)
  ))
  return { from, until, week, hasLaterMove, passedSlots: passed, passed: passed.length, started: started.length }
}
