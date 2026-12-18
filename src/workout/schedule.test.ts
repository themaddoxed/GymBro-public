import { expect, test } from 'vitest'
import { attachManual, attachSlot, finishSlot, materialize } from '../storage/scheduleStore'
import type { Profile, Session, WorkoutDatabase } from '../storage/workoutDatabase'
import { availableSlot, horizon, localInstant, occurrences, weekSummary, type ScheduleRevision, type ScheduleSlot } from './schedule'

const timezone = 'Europe/Moscow'
const now = Date.parse('2026-12-06T20:58Z')
const schedule: ScheduleRevision = {
  id: 'revision', scheduleId: 'schedule', weekdays: [1, 3], localTime: ['00:30', '19:00'],
  timezone, effectiveFrom: now, through: null, revision: 1,
}
const slots: ScheduleSlot[] = occurrences(schedule, '2026-12-14').map((item, index) => ({
  ...item, id: String(index), scheduleId: schedule.scheduleId, scheduleRevisionId: schedule.id,
  timezone, status: 'planned', movedFrom: null, linkedSessionId: null,
}))

test('the local week starts on Monday even while UTC is still Sunday', () => {
  expect(slots[0]).toMatchObject({ plannedAt: Date.parse('2026-12-06T21:30Z'), originalLocalDate: '2026-12-07' })
  expect(weekSummary(slots, '2026-12-06', now, 0).week).toEqual([])
  expect(weekSummary(slots, '2026-12-06', now, 1).week).toEqual(slots.slice(0, 2))
  expect(weekSummary(slots, '2026-12-07', now, 0).passed).toBe(0)
  expect(horizon(now, timezone)).toBe('2027-01-31')
})

test('recovery can delay the displayed start but cannot rewrite or roll over a slot', () => {
  const eligible = Date.parse('2026-12-09T16:10Z')
  for (const at of [now, eligible - 1, eligible]) {
    expect(availableSlot(slots, [schedule], at, eligible)).toEqual({ slot: slots[1], suggestedAt: eligible })
  }
  expect(weekSummary(slots, '2026-12-09', eligible - 1, 0, eligible).passed).toBe(1)
  expect(weekSummary(slots, '2026-12-09', eligible, 0, eligible).passed).toBe(2)
  const tomorrow = Date.parse('2026-12-09T21:00Z')
  expect(weekSummary(slots, '2026-12-09', eligible - 1, 0, tomorrow).passed).toBe(2)
  expect(slots[1].plannedAt).toBe(Date.parse('2026-12-09T16:00Z'))
  expect(availableSlot(slots, [schedule], Date.parse('2026-12-09T21:00Z'), eligible)?.slot).toEqual(slots[2])
})

test('count each elapsed slot once, using its new date and excluding cancelled or future slots', () => {
  const moved = { ...slots[0], plannedAt: slots[2].plannedAt + 86_400_000, movedFrom: slots[0].plannedAt,
    linkedSessionId: 'session', status: 'partial' as const }
  const input = [moved, moved, { ...slots[1], status: 'cancelled' as const }, slots[2]]
  expect(weekSummary(input, '2026-12-07', moved.plannedAt, 0).week).toEqual([])
  expect(weekSummary(input, '2026-12-14', moved.plannedAt - 1, 0)).toMatchObject({ passed: 1, started: 0 })
  expect(weekSummary(input, '2026-12-14', moved.plannedAt, 0)).toMatchObject({ passed: 2, started: 1 })
})

test('only actual attempts of the linked session count once the slot has passed', () => {
  const slot = { ...slots[0], linkedSessionId: 'active' }
  const attempt = { sessionId: 'active', status: 'done' as const, attempted: true }
  const summary = (sets: Parameters<typeof weekSummary>[5], at = slot.plannedAt) =>
    weekSummary([slot, slot], slot.originalLocalDate, at, 0, null, sets)
  expect(summary([{ ...attempt, status: 'skipped', attempted: false }]).started).toBe(0)
  expect(summary([{ ...attempt, sessionId: 'unlinked' }]).started).toBe(0)
  expect(summary([attempt], slot.plannedAt - 1)).toMatchObject({ passed: 0, started: 0 })
  expect(summary([attempt, attempt])).toMatchObject({ passed: 1, started: 1 })
})

test('revision boundaries and the generation cursor exclude earlier dates, even across daylight saving', () => {
  const revision = { ...schedule, revision: 2, effectiveFrom: slots[0].plannedAt }
  expect(occurrences(revision, '2026-12-07')).toEqual([])
  expect(occurrences({ ...revision, through: '2026-12-09' }, '2026-12-14'))
    .toEqual([{ originalLocalDate: '2026-12-14', plannedAt: slots[2].plannedAt }])
  expect(localInstant('2027-03-28', '02:30', 'Europe/Berlin')).toBe(Date.parse('2027-03-28T01:30Z'))
  expect(localInstant('2027-10-31', '02:30', 'Europe/Berlin')).toBe(Date.parse('2027-10-31T00:30Z'))
  expect(() => localInstant('2027-02-29', '12:00', timezone)).toThrow(RangeError)
})

test('a retained occurrence is available through its local day, even for a late start', () => {
  const wednesday = slots[1]
  const revised = { ...schedule, id: 'next', revision: 2, effectiveFrom: wednesday.plannedAt + 300_000 }
  const eligible = wednesday.plannedAt + 600_000
  expect(availableSlot([wednesday], [schedule, revised], revised.effectiveFrom, eligible))
    .toEqual({ slot: wednesday, suggestedAt: eligible })
  const late = { ...wednesday, status: 'missed' as const }
  expect(availableSlot([late], [schedule, revised], eligible + 1, null)?.slot).toEqual(late)
  expect(availableSlot([late], [schedule, revised], Date.parse('2026-12-09T21:00Z'), null)).toBeUndefined()
})

test('a same-day revision cannot offer the retired time or claim a second session', () => {
  const retired = { ...slots[0], scheduleRevisionId: 'old', status: 'missed' as const, id: 'old-slot' }
  const current = { ...slots[0], plannedAt: slots[0].plannedAt + 3600_000 }
  const versions = [{ ...schedule, id: retired.scheduleRevisionId, effectiveFrom: now - 3600_000 }, { ...schedule, revision: 2 }]
  expect(availableSlot([retired, current], versions, retired.plannedAt, null)?.slot).toEqual(current)
  expect(availableSlot([{ ...retired, linkedSessionId: 'workout' }, current], versions, retired.plannedAt, null))
    .toBeUndefined()
})

test('a later timezone edit cannot extend the day of a retained occurrence', () => {
  const plannedAt = Date.parse('2026-12-07T10:00Z') // 19:00 in Tokyo and 13:00 in Moscow
  const retained = { ...slots[0], timezone: 'Asia/Tokyo', plannedAt, status: 'missed' as const }
  const moscow = { ...schedule, id: 'moscow', revision: 2, effectiveFrom: plannedAt + 1 }
  const midnight = Date.parse('2026-12-07T15:00Z')
  expect(availableSlot([retained], [schedule, moscow], midnight - 1, null)?.slot).toEqual(retained)
  expect(availableSlot([retained], [schedule, moscow], midnight, null)).toBeUndefined()
})

test('a clock gap merges coincident starts only on the affected Sunday', () => {
  const berlin = {
    ...schedule, timezone: 'Europe/Berlin', effectiveFrom: Date.parse('2027-03-26T10:00Z'),
    weekdays: [7, 7], localTime: ['02:30', '03:30'],
  }
  for (const localTime of [berlin.localTime, [...berlin.localTime].reverse()]) {
    expect(occurrences({ ...berlin, localTime }, '2027-04-04').sort((a, b) => a.plannedAt - b.plannedAt)).toEqual([
      { originalLocalDate: '2027-03-28', plannedAt: Date.parse('2027-03-28T01:30Z') },
      { originalLocalDate: '2027-04-04', plannedAt: Date.parse('2027-04-04T00:30Z') },
      { originalLocalDate: '2027-04-04', plannedAt: Date.parse('2027-04-04T01:30Z') },
    ])
  }
})

test.each([
  [true, false, false], [false, false, false], [true, true, false], [false, true, false],
  [true, true, true], [false, true, true],
])('returning frees the intermediate reservation, shared: %s, detour: %s, reverse: %s', async (shared, detour, reverse) => {
  const localDate = '2026-12-07'
  const at = (time: string) => localInstant(localDate, time, timezone)
  const versions = [
    { ...schedule, localTime: ['19:00', '19:00'] },
    { ...schedule, id: 'middle', revision: 2, effectiveFrom: at('11:00'),
      weekdays: shared ? [1, 1, 3] : [1, 3], localTime: shared ? ['14:00', '19:00', '19:00'] : ['14:00', '19:00'] },
    { ...schedule, id: 'latest', revision: 3, effectiveFrom: at('13:00'), weekdays: [1, 1, 3],
      localTime: ['15:00', '19:00', '19:00'], through: horizon(at('13:00'), timezone) },
  ]
  // A result corrected to 11:00 held the 14:00 slot when the latest revision was generated.
  const original = { ...slots[0], id: 'original', plannedAt: at('19:00'), status: 'cancelled' as const,
    supersededAt: at('11:00'), retainedFor: 'middle' }
  const intermediate = { ...slots[0], id: 'intermediate', scheduleRevisionId: 'middle', plannedAt: at('14:00'),
    status: 'completed' as const, linkedSessionId: 'workout', restoredFor: shared ? undefined : original.id }
  const alternative = { ...slots[0], id: 'alternative', scheduleRevisionId: 'latest', plannedAt: at('19:00') }
  const rows = new Map<string, ScheduleSlot>()
  const put = (slot: ScheduleSlot) => rows.set(slot.id, structuredClone(slot))
  for (const slot of [original, intermediate, alternative]) put(slot)
  if (shared) put({ ...original, id: 'middle-evening', scheduleRevisionId: 'middle', retainedFor: undefined,
    restoredFor: original.id, supersededAt: at('13:00') })
  let session = { id: 'workout', localDate, timezoneAtStart: timezone, startedAt: at('11:00'),
    slotId: intermediate.id, status: 'completed' } as Session
  const profile = { id: schedule.scheduleId, timezone } as Profile
  const db = {
    scheduleRevisions: { where: () => ({ equals: () => ({ sortBy: () => versions }) }) },
    scheduleSlots: {
      where: () => ({ equals: () => ({ toArray: () => structuredClone([...rows.values()]) }) }),
      get: (id: string) => structuredClone(rows.get(id)), put, bulkPut: (items: ScheduleSlot[]) => items.forEach(put),
    },
    sessions: {
      bulkGet: (ids: string[]) => ids.map(id => id === session.id ? session : undefined),
      where: () => ({ equals: () => ({ filter: () => ({ first: () => undefined }) }) }),
    },
  } as unknown as WorkoutDatabase

  if (detour) {
    const away = { ...session, localDate: '2026-12-06', startedAt: at('11:00') - 86_400_000, slotId: null }
    await attachManual(db, profile, away, at('13:03'), null, session)
    session = away
    await materialize(db, profile, at('13:03'), null, intermediate.id)
    expect(session.slotId).toBeNull()
    expect(rows.get(intermediate.id)).toMatchObject({
      status: 'planned', linkedSessionId: null, retainedRevisionId: 'middle', plannedAt: at('14:00'),
    })
  }
  const corrected = { ...session, localDate, startedAt: at('10:00'), slotId: null }
  await attachManual(db, profile, corrected, at('13:05'), null, session)
  session = corrected
  await materialize(db, profile, at('13:05'), null)
  expect(session.slotId).toBe(original.id)
  expect(rows.get(original.id)?.linkedSessionId).toBe(session.id)
  const independent = [...rows.values()].find(item => item.plannedAt === at('15:00'))
  expect(independent).toMatchObject({ status: 'planned', linkedSessionId: null })

  const moved = { ...session, localDate: '2026-12-06', startedAt: at('10:00') - 86_400_000, slotId: null }
  await attachManual(db, profile, moved, at('13:10'), null, session)
  session = moved
  await materialize(db, profile, at('13:10'), null, original.id)
  if (reverse) {
    // Revisit the intermediate revision via another date. Releasing it
    // should restore its own time and the independent evening occurrence.
    const revisited = { ...session, localDate, startedAt: at('11:00'), slotId: null }
    await attachManual(db, profile, revisited, at('13:11'), null, session)
    session = revisited
    await materialize(db, profile, at('13:11'), null)
    expect(session.slotId).toBe(intermediate.id)
    expect(rows.get(intermediate.id)?.linkedSessionId).toBe(session.id)
    const away = { ...session, localDate: '2026-12-06', startedAt: at('11:00') - 86_400_000, slotId: null }
    await attachManual(db, profile, away, at('13:12'), null, session)
    session = away
    await materialize(db, profile, at('13:12'), null, intermediate.id)
  }
  await materialize(db, profile, at('19:01'), null)
  expect(session.slotId).toBeNull()
  const first = reverse ? intermediate : independent!
  const evening = reverse ? alternative : original
  expect(rows.get(reverse ? original.id : intermediate.id)?.status).toBe('cancelled')
  expect(rows.get(first.id)).toMatchObject({ plannedAt: at(reverse ? '14:00' : '15:00'), status: 'missed' })
  expect(rows.get(evening.id)).toMatchObject({ plannedAt: at('19:00'), status: 'missed' })
  expect([...rows.values()].every(item => item.linkedSessionId === null)).toBe(true)
  expect([...rows.values()].filter(item => item.status !== 'cancelled').map(item => item.id).sort())
    .toEqual([evening.id, first.id].sort())
  expect(weekSummary([...rows.values()], localDate, at('19:01'), 0)).toMatchObject({ started: 0, passed: 2 })
})

function releasedFixture() {
  const localDate = '2026-12-07'
  const at = (clock: string) => localInstant(localDate, clock, timezone)
  const versions = [
    { ...schedule, localTime: ['19:00', '19:00'] },
    { ...schedule, id: 'later', revision: 2, effectiveFrom: at('11:00'),
      localTime: ['21:00', '19:00'], through: horizon(at('11:00'), timezone) },
  ]
  const original = { ...slots[0], plannedAt: at('19:00'), status: 'completed' as const, linkedSessionId: 'early' }
  const rows = new Map<string, ScheduleSlot>([[original.id, original]])
  const put = (slot: ScheduleSlot) => rows.set(slot.id, structuredClone(slot))
  const profile = { id: schedule.scheduleId, timezone } as Profile
  const early = { id: 'early', localDate, timezoneAtStart: timezone, startedAt: at('10:00'),
    slotId: original.id, status: 'completed' } as Session
  const sessions = new Map([[early.id, early]])
  const db = {
    scheduleRevisions: { where: () => ({ equals: () => ({ sortBy: () => versions }) }) },
    scheduleSlots: {
      where: () => ({ equals: () => ({ toArray: () => structuredClone([...rows.values()]) }) }),
      get: (id: string) => structuredClone(rows.get(id)), put, bulkPut: (items: ScheduleSlot[]) => items.forEach(put),
    },
    sessions: {
      bulkGet: (ids: string[]) => ids.map(id => sessions.get(id)),
      where: () => ({ equals: () => ({ filter: (matches: (item: Session) => boolean) =>
        ({ first: () => [...sessions.values()].find(matches) }) }) }),
    },
  } as unknown as WorkoutDatabase
  return { db, profile, early, sessions, rows, localDate, at, original, versions }
}

test.each([
  ...['11:10', '18:59', '19:00', '19:05', '21:05'].map(time => [time, 'edit']),
  ['11:15', 'remove directly'], ['11:15', 'remove via detour'],
  ['11:15', 'revise directly'], ['11:15', 'revise via detour'],
  ...['remove', 'revise'].flatMap(change => ['10:00', '10:59', '11:00', '11:01'].flatMap(clock =>
    ['directly', 'via detour'].map(route => ['11:15', change + ' at ' + clock + ' ' + route]))),
  ['11:15', 'remove at 10:59 twice via detour'], ['11:15', 'revise at 10:59 twice via detour'],
  ['19:05', 'delete borrower'], ['19:05', 'delete owner'], ['19:05', 'delete both'],
])('a new manual workout at %s uses the same released occurrence as a regular start: %s',
  async (time, action) => {
    const { db, profile, early, sessions, rows, localDate, at, original, versions } = releasedFixture()
    async function save(id: string, startedAt: number, away = false, savedAt = at(time)) {
      const previous = sessions.get(id)
      const session = { ...early, id, localDate: away ? '2026-12-04' : localDate,
        startedAt: startedAt - (away ? 3 * 86_400_000 : 0), slotId: null }
      await attachManual(db, profile, session, savedAt, null, previous)
      sessions.set(id, session)
      await materialize(db, profile, savedAt, null, previous?.localDate !== session.localDate ? previous?.slotId : null)
      expect(session.slotId).toBe(away ? null : original.id)
      expect(rows.get(original.id)?.linkedSessionId).toBe(away ? null : id)
      expect(rows.size).toBe(1)
    }
    await save(early.id, early.startedAt, true)
    expect(availableSlot([...rows.values()], versions, at(time), null)?.slot.id).toBe(original.id)
    await save('new', at(time))
    if (time === '11:15') {
      // A retrospective correction must not move the boundary of the next replacement.
      const interim = action.match(/ at (\d\d:\d\d) /)?.[1]
      if (interim) await save('new', at(interim), false, at('11:30'))
      const removed = action.startsWith('remove')
      versions.push({ ...versions[1], id: 'noon', revision: 3, effectiveFrom: at('12:00'),
        weekdays: [removed ? 2 : 1, 3], localTime: ['22:00', '19:00'] })
      await materialize(db, profile, at('12:00'), null)
      const second = sessions.get('new')!
      async function correct(date: string, start: number, clock: string) {
        const previous = sessions.get('new')!
        const updated = { ...second, localDate: date, startedAt: start, slotId: null }
        await attachManual(db, profile, updated, at(clock), null, previous)
        sessions.set(updated.id, updated)
        await materialize(db, profile, at(clock), null, previous.localDate !== date ? previous.slotId : null)
      }
      if (action.endsWith('detour')) await correct('2026-12-05', at(time) - 2 * 86_400_000, '12:03')
      if (action.includes('twice')) {
        await correct(localDate, at('10:59'), '12:04')
        expect(sessions.get('new')?.slotId).toBe(original.id)
        await correct('2026-12-05', at(time) - 2 * 86_400_000, '12:05')
      }
      await correct(localDate, at('12:05'), '12:06')
      await materialize(db, profile, at('19:02'), null)
      expect(rows.get(original.id)).toMatchObject({ status: 'cancelled', linkedSessionId: null, supersededAt: at('12:00') })
      const active = [...rows.values()].filter(slot => slot.status !== 'cancelled')
      expect(active).toHaveLength(removed ? 0 : 1)
      if (!removed) expect(active[0]).toMatchObject({ plannedAt: at('22:00'), linkedSessionId: 'new' })
      expect(sessions.get('new')?.slotId).toBe(removed ? null : active[0].id)
      expect(weekSummary([...rows.values()], localDate, at('19:02'), 0)).toMatchObject({ started: 0, passed: 0 })
      for (const clock of ['10:59', '11:00', '11:59']) {
        await correct(localDate, at(clock), '19:03')
        expect(sessions.get('new')?.slotId).toBe(original.id)
      }
      return
    }
    if (action !== 'edit') {
      const keepOwner = action === 'delete borrower'
      if (!keepOwner) {
        sessions.delete(early.id)
        await materialize(db, profile, at('19:06'), null)
        expect(rows.get(original.id)?.retainedSessionId).toBeUndefined()
        expect(rows.get(original.id)?.linkedSessionId).toBe('new')
      }
      if (action !== 'delete owner') {
        sessions.delete('new')
        await materialize(db, profile, at('19:06'), null, original.id)
        expect(rows.get(original.id)?.retainedSessionId).toBe(keepOwner ? early.id : undefined)
        expect(availableSlot([...rows.values()], versions, at('19:07'), null)?.slot.id).toBe(original.id)
        await save('third', at('19:07'), false, at('19:07'))
      } else {
        await save('new', at('19:04'), false, at('19:06'))
      }
      expect(weekSummary([...rows.values()], localDate, at('19:08'), 0)).toMatchObject({ started: 1, passed: 1 })
      return
    }
    await save('new', at(time)) // only the sets changed
    await save('new', at(time) - 60_000)
    await save('new', at(time), true)
    await save('new', at(time))
    expect(sessions.get(early.id)).toMatchObject({ localDate: '2026-12-04', slotId: null })
    expect(weekSummary([...rows.values()], localDate, at('21:06'), 0)).toMatchObject({ started: 1, passed: 1 })
  },
)

test.each(['direct', 'detour'].flatMap(route =>
  ['10:59', '11:00', '11:01', '11:08', '11:09', '11:10', '18:59', '19:00', '19:05', '21:05'].flatMap(time =>
    (time < '11:10' ? ['manual'] : ['normal', 'manual']).map(mode => [route, time, mode]))),
)('after %s deletion, a %s %s result uses the occurrence available at its start', async (route, time, mode) => {
  const { db, profile, early, sessions, rows, localDate, at, original } = releasedFixture()
  if (route === 'detour') {
    const away = { ...early, startedAt: early.startedAt - 3 * 86_400_000, localDate: '2026-12-04', slotId: null }
    await attachManual(db, profile, away, at('11:08'), null, early)
    sessions.set(early.id, away)
    await materialize(db, profile, at('11:08'), null, original.id)
  }
  sessions.delete(early.id)
  await materialize(db, profile, at('11:10'), null, route === 'direct' ? original.id : null)
  const now = Math.max(at('11:10'), at(time))
  await materialize(db, profile, now, null)
  const second: Session = { ...early, id: 'second', startedAt: at(time), slotId: null }
  if (mode === 'manual') await attachManual(db, profile, second, now, null)
  else {
    await attachSlot(db, profile, second, null)
    await finishSlot(db, second, true, null)
  }
  sessions.set(second.id, second)
  const checkAt = Math.max(now, at('19:01'))
  const replacement = time >= '11:00' && time < (route === 'direct' ? '11:10' : '11:08')
  const expected = replacement ? [...rows.values()].find(item => item.plannedAt === at('21:00'))?.id : original.id
  expect(expected).toBeDefined()
  expect(second.slotId).toBe(expected)
  for (const deleted of [false, true]) {
    if (deleted) sessions.delete(second.id)
    await materialize(db, profile, checkAt, null, deleted ? expected : null)
    await materialize(db, profile, checkAt, null)
    const active = [...rows.values()].filter(item => item.status !== 'cancelled')
    expect(active).toMatchObject([{
      id: expected, plannedAt: at(replacement ? '21:00' : '19:00'), linkedSessionId: deleted ? null : second.id,
      status: deleted ? replacement ? 'planned' : 'missed' : 'completed',
    }])
    expect(weekSummary([...rows.values()], localDate, checkAt, 0))
      .toMatchObject({ passed: replacement ? 0 : 1, started: replacement || deleted ? 0 : 1 })
  }
})

test.each([null, undefined])('a legacy release with owner %s has no implicit reservation', async owner => {
  const { db, profile, early, sessions, rows, at, original } = releasedFixture()
  sessions.clear()
  rows.set(original.id, { ...original, status: 'missed', linkedSessionId: null, retainedSessionId: owner,
    scheduleRevisionId: 'later', retainedRevisionId: schedule.id })
  const second = { ...early, id: 'second', startedAt: at('19:05'), slotId: null }
  await attachManual(db, profile, second, at('19:06'), null)
  expect(second.slotId).toBe(original.id)
  expect(rows.get(original.id)).toMatchObject({ linkedSessionId: second.id, scheduleRevisionId: 'later' })
})

test('re-entry before a change does not overwrite the release revision on a historical match', async () => {
  const { db, profile, early, sessions, rows, at, original } = releasedFixture()
  sessions.clear()
  await materialize(db, profile, at('11:10'), null, original.id)
  const second = { ...early, id: 'second', startedAt: at('10:59'), slotId: null }
  await attachManual(db, profile, second, at('11:11'), null)
  sessions.set(second.id, second)
  await materialize(db, profile, at('11:11'), null)
  expect(rows.get(original.id)).toMatchObject({ linkedSessionId: second.id, scheduleRevisionId: 'later' })
})

test.each(['direct', 'detour'].flatMap(route =>
  ['correct', 'return', 'repeat', 'reverse'].map(edit => [route, edit])),
)('historical re-entry after %s deletion follows a time correction: %s', async (route, edit) => {
  const { db, profile, early, sessions, rows, localDate, at, original } = releasedFixture()
  async function save(id: string, time: string, now: string, away = false) {
    const previous = sessions.get(id)
    const result = { ...early, id, localDate: away ? '2026-12-04' : localDate,
      startedAt: at(time) - (away ? 3 * 86_400_000 : 0), slotId: null }
    await attachManual(db, profile, result, at(now), null, previous)
    sessions.set(id, result)
    await materialize(db, profile, at(now), null, previous?.localDate !== result.localDate ? previous?.slotId : null)
    if (away) expect(result.slotId).toBeNull()
  }
  if (route === 'detour') await save(early.id, '10:00', '11:08', true)
  sessions.clear()
  await materialize(db, profile, at('11:10'), null, route === 'direct' ? original.id : null)
  const reverse = edit === 'reverse'
  await save('second', reverse ? '11:00' : '10:59', '11:11')
  if (edit === 'return' || edit === 'repeat') await save('second', '10:59', '11:12', true)
  if (edit === 'repeat') {
    await save('second', '10:59', '11:12')
    await save('second', '10:59', '11:12', true)
  }
  await save('second', reverse ? '10:59' : '11:00', '11:12')
  const id = sessions.get('second')!.slotId
  if (reverse) expect(id).toBe(original.id)
  else expect(id).not.toBe(original.id)
  for (const deleted of [false, true]) {
    const now = at(deleted ? '19:02' : '19:01')
    if (deleted) sessions.clear()
    await materialize(db, profile, now, null, deleted ? id : null)
    await materialize(db, profile, now, null)
    expect([...rows.values()].filter(item => item.status !== 'cancelled')).toMatchObject([{
      id, plannedAt: at(reverse ? '19:00' : '21:00'), linkedSessionId: deleted ? null : 'second',
    }])
    expect(weekSummary([...rows.values()], localDate, now, 0))
      .toMatchObject({ passed: reverse ? 1 : 0, started: reverse && !deleted ? 1 : 0 })
  }
})

test.each([false, true].flatMap(moved =>
  [false, true].flatMap(reverse => [0, 1, 2].map(trips => ({ moved, reverse, trips })))),
)('a time edit retains the same occurrence across date changes: %o', async ({ moved, reverse, trips }) => {
  const { db, profile, early, sessions, rows, localDate, at, original } = releasedFixture()
  async function save(id: string, time: string, now: string, away = false) {
    const previous = sessions.get(id)
    const result = { ...early, id, localDate: away ? '2026-12-04' : localDate,
      startedAt: at(time) - (away ? 3 * 86_400_000 : 0), slotId: null }
    await attachManual(db, profile, result, at(now), null, previous)
    sessions.set(id, result)
    await materialize(db, profile, at(now), null, previous?.localDate !== result.localDate ? previous?.slotId : null)
    if (away) expect(result.slotId).toBeNull()
  }
  if (moved) await save(early.id, '10:00', '11:08', true)
  sessions.clear()
  await materialize(db, profile, at('11:10'), null, moved ? null : original.id)
  const initial = reverse ? '11:00' : '19:01'
  await save('second', initial, '19:01')
  const id = sessions.get('second')!.slotId
  if (!reverse) expect(id).toBe(original.id)
  else expect(id).not.toBe(original.id)
  for (let i = 0; i < trips; i++) {
    await save('second', initial, '19:03', true)
    if (i + 1 < trips) await save('second', initial, '19:04')
  }
  await save('second', reverse ? '19:01' : '11:00', '19:05')
  expect(sessions.get('second')!.slotId).toBe(id)
  for (const deleted of [false, true]) {
    const now = at(deleted ? '19:07' : '19:06')
    if (deleted) sessions.clear()
    await materialize(db, profile, now, null, deleted ? id : null)
    await materialize(db, profile, now, null)
    expect([...rows.values()].filter(item => item.status !== 'cancelled')).toMatchObject([{
      id, plannedAt: at(reverse ? '21:00' : '19:00'), linkedSessionId: deleted ? null : 'second',
    }])
    expect(weekSummary([...rows.values()], localDate, now, 0))
      .toMatchObject({ passed: reverse ? 0 : 1, started: reverse || deleted ? 0 : 1 })
  }
})
