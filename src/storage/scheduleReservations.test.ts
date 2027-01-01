import { testEditChain } from './scheduleEditChain'
import { expect, test } from 'vitest'
import type { Profile, Session, SetLog, WorkoutDatabase } from './workoutRepository'
import { recoveryDeadline } from '../workout/progression'
import { pullUpId } from '../workout/stageA'
import { horizon, type ScheduleRevision, type ScheduleSlot } from '../workout/schedule'
import { attachManual, editSchedule, materialize, reservationQuestions } from './scheduleStore'

const date = '2026-12-10'
const at = (time: string) => Date.parse(date + 'T' + time + 'Z')
const now = at('07:00:01')
const profile = { id: 'profile', timezone: 'UTC' } as Profile

function fixture(zone = 'Europe/Moscow', closed = false) {
  const prior: ScheduleRevision = {
    id: 'prior', scheduleId: profile.id, revision: 1, timezone: zone,
    weekdays: [1, 4], localTime: ['10:00', '11:00'],
    effectiveFrom: at('00:00') - (zone === 'UTC' ? 0 : 3 * 3600000), through: horizon(now, zone),
  }
  const current: ScheduleRevision = {
    ...prior, id: 'current', revision: 2, timezone: 'UTC', effectiveFrom: now,
    weekdays: [4, 4], localTime: ['12:00', '13:00'], through: closed ? horizon(now, 'UTC') : null,
  }
  const original: ScheduleSlot = {
    id: 'original', scheduleId: profile.id, scheduleRevisionId: prior.id, timezone: zone,
    plannedAt: at(zone === 'UTC' ? '11:00' : '08:00'), originalLocalDate: date,
    movedFrom: null, linkedSessionId: 'session', status: 'completed',
  }
  const session = { id: 'session', slotId: original.id, startedAt: at('07:00'), localDate: date }
  const sessions = new Map([[session.id, session]])
  const slots = new Map([[original.id, original]])
  const versions = [prior, current]
  // Model separate reads so that only persisted changes survive reopening.
  const db = {
    sessions: { bulkGet: async (ids: string[]) => ids.map(id => structuredClone(sessions.get(id))) },
    profiles: { put: async () => {} },
    scheduleRevisions: {
      add: async (version: ScheduleRevision) => versions.push(structuredClone(version)),
      where: () => ({ equals: () => ({ sortBy: async () => structuredClone(versions) }) }),
      put: async (version: ScheduleRevision) => Object.assign(versions.find(item => item.id === version.id)!, structuredClone(version)),
    },
    scheduleSlots: {
      get: async (id: string) => structuredClone(slots.get(id)),
      put: async (slot: ScheduleSlot) => slots.set(slot.id, structuredClone(slot)),
      where: () => ({ equals: () => ({ toArray: async () => structuredClone([...slots.values()]) }) }),
      bulkPut: async (items: ScheduleSlot[]) => items.forEach(item => slots.set(item.id, structuredClone(item))),
    },
  } as unknown as WorkoutDatabase
  async function reopen(clock = now, eligibleAfter: number | null = null) {
    await materialize(db, profile, clock, eligibleAfter)
    return [...slots.values()].filter(item => item.originalLocalDate === date)
  }
  return { db, prior, current, original, session, sessions, slots, versions, reopen }
}

for (const zone of ['UTC', 'Europe/Moscow']) {
  test('one result reserves one start on the same date from ' + zone, async () => {
    const { reopen, original } = fixture(zone)
    const day = await reopen()
    expect(day).toEqual([original, expect.objectContaining({ plannedAt: at('13:00'), status: 'planned' })])
    expect(await reopen()).toEqual(day)
  })
}

test('replays a repaired start at the next boundary', async () => {
  const { current, versions, reopen } = fixture('Europe/Moscow', true)
  versions.push({ ...current, id: 'later', revision: 3, effectiveFrom: at('13:00'), localTime: ['15:30', '16:00'] })
  const day = await reopen(now + 86400000)
  expect(day.map(s => s.plannedAt)).toEqual([at('08:00'), at('13:00')])
  expect(day[1].status).toBe('missed')
  expect(await reopen(now + 86400001)).toEqual(day)
})

test('retains both distinct dates across midnight', async () => {
  const { current, original, prior, session, slots, reopen } = fixture()
  prior.weekdays[1] = 5
  prior.localTime[1] = '01:00'
  original.originalLocalDate = session.localDate = '2026-12-11'
  original.plannedAt = at('22:00')
  session.startedAt = at('21:10')
  current.effectiveFrom = at('21:15')
  current.weekdays = [4, 4, 5, 5]
  current.localTime = ['22:30', '23:00', '12:00', '13:00']
  await reopen(current.effectiveFrom)
  expect([...slots.values()].filter(s => s.plannedAt < at('23:59') + 86400000).map(s => s.plannedAt))
    .toEqual([original.plannedAt, at('23:00'), Date.parse('2026-12-11T13:00Z')])
})

test('recovers the second start once inside a closed horizon and preserves the result', async () => {
  const { reopen, original, current } = fixture('Europe/Moscow', true)
  const before = structuredClone(current)
  const day = await reopen(at('14:00'))
  expect(day).toEqual([original, expect.objectContaining({ plannedAt: at('13:00'), status: 'missed' })])
  expect(await reopen(at('14:00'))).toEqual(day)
  expect(current).toEqual(before)
  expect(await reopen(Date.parse('2026-12-17T14:00Z'))).toEqual(day)
  expect(current.through).toBe('2027-02-11')
})

for (const moved of [false, true]) {
  test('does not recreate a ' + (moved ? 'moved' : 'cancelled') + ' second start', async () => {
    const { reopen, original, current, slots } = fixture('Europe/Moscow', true)
    const second: ScheduleSlot = {
      ...original, id: 'second', scheduleRevisionId: current.id, timezone: current.timezone, linkedSessionId: null,
      status: moved ? 'planned' : 'cancelled', movedFrom: moved ? at('13:00') : null,
      plannedAt: moved ? Date.parse('2026-12-12T15:00Z') : at('13:00'),
    }
    slots.set(second.id, second)
    expect(await reopen()).toEqual([original, second])
  })
}

test('a missing time without a zone change is not evidence of a double reservation', async () => {
  const { original, reopen } = fixture('UTC', true)
  expect(await reopen()).toEqual([original])
})

test('does not infer a second reservation when the original exactly matched a start', async () => {
  const { current, original, reopen } = fixture('Europe/Moscow', true)
  current.localTime[0] = '08:00'
  expect(await reopen()).toEqual([original])
})

test('does not infer a reservation when additional starts are missing', async () => {
  const { current, original, reopen } = fixture('Europe/Moscow', true)
  current.weekdays.push(4)
  current.localTime.push('14:00')
  expect(await reopen()).toEqual([original])
})

test('preserves an intervening schedule change when repairing an older revision', async () => {
  const { current, versions, original, reopen } = fixture('Europe/Moscow', true)
  const change = at('10:00')
  versions.push({ ...current, id: 'later', revision: 3, effectiveFrom: change, weekdays: [1, 2] })
  const day = await reopen(at('11:00'))
  expect(day).toEqual([original, expect.objectContaining({
    plannedAt: at('13:00'), status: 'cancelled', supersededAt: change, scheduleRevisionId: current.id,
  })])
  expect(await reopen(at('11:00'))).toEqual(day)
})

test('can still identify a released reservation by its previous revision', async () => {
  const { prior, current, original, reopen } = fixture('Europe/Moscow', true)
  Object.assign(original, {
    linkedSessionId: null, status: 'planned', retainedRevisionId: prior.id, movedFromTimezone: prior.timezone,
    releasedAt: at('07:05'), scheduleRevisionId: current.id, timezone: current.timezone,
  })
  const day = await reopen(at('07:10'))
  expect(day).toEqual([original, expect.objectContaining({ plannedAt: at('13:00'), status: 'planned' })])
  expect(await reopen(at('07:10'))).toEqual(day)
})

test('leaves a gap unresolved if a second released reservation may have moved away', async () => {
  const { current, original, slots, reopen } = fixture('Europe/Moscow', true)
  const moved: ScheduleSlot = {
    ...original, id: 'moved', scheduleRevisionId: current.id, timezone: current.timezone, linkedSessionId: null,
    status: 'planned', movedFrom: at('09:00'), plannedAt: Date.parse('2026-12-12T15:00Z'),
  }
  slots.set(moved.id, moved)
  expect(await reopen()).toEqual([original, moved])
})

function thirdStart(state: ReturnType<typeof fixture>) {
  const { current, original, slots } = state
  current.weekdays.push(4)
  current.localTime.push('14:00')
  const third: ScheduleSlot = {
    ...original, id: 'third', scheduleRevisionId: current.id, timezone: current.timezone, linkedSessionId: null,
    status: 'planned', movedFrom: at('14:00'), plannedAt: Date.parse('2026-12-11T15:00Z'),
  }
  slots.set(third.id, third)
  return third
}

for (const action of ['move', 'cancel', 'move twice and cancel']) {
  test('recovers only the missing second start after third start action: ' + action, async () => {
    const state = fixture('Europe/Moscow', true)
    const { reopen, versions, original, current } = state
    const third = thirdStart(state)
    if (action === 'cancel') Object.assign(third, { status: 'cancelled', plannedAt: at('14:00'), movedFrom: null })
    if (action === 'move twice and cancel') Object.assign(third, {
      status: 'cancelled', plannedAt: Date.parse('2026-12-12T16:00Z'),
    })
    const history = structuredClone(versions)
    const day = await reopen(at('07:02'))
    expect(day).toEqual([original, third, expect.objectContaining({
      scheduleRevisionId: current.id, plannedAt: at('13:00'), movedFrom: null, status: 'planned',
    })])
    expect(await reopen(at('07:03'))).toEqual(day)
    const elapsed = [original, third, { ...day[2], status: 'missed' }]
    expect(await reopen(at('14:30'))).toEqual(elapsed)
    expect(await reopen(at('14:31'))).toEqual(elapsed)
    expect(versions).toEqual(history)
  })
}

function editedAfterStart() {
  const state = fixture('Europe/Moscow', true)
  const { prior, current, versions } = state
  const reservation = {
    ...current, id: 'reservation', weekdays: prior.weekdays, localTime: prior.localTime,
  }
  versions.splice(1, 0, reservation)
  current.revision = 3
  current.effectiveFrom = at('09:00')
  return { ...state, reservation }
}

test('recovers after a second revision and another move of the third start', async () => {
  const state = editedAfterStart()
  const { reopen, original, current } = state
  const third = thirdStart(state)
  third.plannedAt = Date.parse('2026-12-12T16:00Z')
  const day = await reopen(at('09:03'))
  expect(day).toEqual([original, third, expect.objectContaining({
    scheduleRevisionId: current.id, plannedAt: at('13:00'), status: 'planned',
  })])
  expect(await reopen(at('09:04'))).toEqual(day)
})

test('does not assume a move belongs to the latest revision when an earlier source is unresolved', async () => {
  const state = editedAfterStart()
  const { reservation, original, reopen, slots, current } = state
  const third = thirdStart(state)
  reservation.localTime = ['10:00', '14:00']
  expect(await reopen(at('09:03'))).toEqual([original, third])

  // An automatic cancellation in the earlier revision accounts for that source.
  const prior: ScheduleSlot = {
    ...third, id: 'superseded', scheduleRevisionId: reservation.id, movedFrom: null, plannedAt: at('14:00'),
    status: 'cancelled', supersededAt: current.effectiveFrom,
  }
  slots.set(prior.id, prior)
  expect(await reopen(at('09:04'))).toEqual([original, third, prior, expect.objectContaining({
    scheduleRevisionId: current.id, plannedAt: at('13:00'), status: 'planned',
  })])
})

test('leaves a move unresolved when another calendar could supply the same instant', async () => {
  const state = fixture('Europe/Moscow', true)
  const third = thirdStart(state)
  state.prior.weekdays.push(4)
  state.prior.localTime.push('17:00')
  expect(await state.reopen()).toEqual([state.original, third])
})

test('leaves conflicting records of the same move unresolved', async () => {
  const state = fixture('Europe/Moscow', true)
  const third = thirdStart(state)
  const other = { ...third, id: 'other', plannedAt: Date.parse('2026-12-12T16:00Z') }
  state.slots.set(other.id, other)
  expect(await state.reopen()).toEqual([state.original, third, other])
})

test('does not treat a moved release from another zone as the third start', async () => {
  const state = fixture('Europe/Moscow', true)
  const third = thirdStart(state)
  third.movedFromTimezone = state.prior.timezone
  expect(await state.reopen()).toEqual([state.original, third])
})

test('replays a zone reservation that survived a second edit after the original start', async () => {
  const { reopen, versions, original, current } = editedAfterStart()
  const history = structuredClone(versions)
  const day = await reopen(at('09:05'))
  expect(day).toEqual([original, expect.objectContaining({
    scheduleRevisionId: current.id, plannedAt: at('13:00'), status: 'planned',
  })])
  expect(await reopen(at('09:06'))).toEqual(day)
  const elapsed = [original, { ...day[1], status: 'missed' }]
  expect(await reopen(at('14:00'))).toEqual(elapsed)
  expect(await reopen(at('14:01'))).toEqual(elapsed)
  expect(versions).toEqual(history)
})

test('uses the reservation zone even when the later edit returned to the original zone', async () => {
  const { reopen, original, current, prior } = editedAfterStart()
  current.timezone = prior.timezone
  current.localTime = ['15:00', '16:00']
  expect(await reopen(at('09:05'))).toEqual([original, expect.objectContaining({
    plannedAt: at('13:00'), timezone: current.timezone,
  })])
})

for (const reason of ['same zone', 'different date', 'removed weekday', 'late result', 'no earlier edit']) {
  test('does not infer a double reservation after the original start with ' + reason, async () => {
    const { reopen, original, prior, reservation, session, versions } = editedAfterStart()
    if (reason === 'same zone') reservation.timezone = prior.timezone
    if (reason === 'different date') reservation.timezone = 'Pacific/Honolulu'
    if (reason === 'removed weekday') reservation.weekdays = [1, 2]
    if (reason === 'late result') session.startedAt = at('07:30')
    if (reason === 'no earlier edit') versions.splice(1, 1)
    expect(await reopen(at('09:05'))).toEqual([original])
  })
}

test('does not extend a released reservation to a later edit after the start', async () => {
  const { reopen, original, prior, reservation } = editedAfterStart()
  Object.assign(original, {
    linkedSessionId: null, status: 'missed', retainedRevisionId: prior.id, movedFromTimezone: prior.timezone,
    releasedAt: at('07:05'), scheduleRevisionId: reservation.id, timezone: reservation.timezone,
  })
  expect(await reopen(at('09:05'))).toEqual([original])
})

for (const nextDay of [true, false]) {
  test('matches fresh generation with a result on the ' + (nextDay ? 'following' : 'preceding') + ' day', async () => {
    async function run(closed: boolean) {
      const { prior, current, original, slots, sessions, versions, reopen } = fixture(nextDay ? 'Europe/Moscow' : 'UTC', closed)
      const neighborDate = nextDay ? '2026-12-11' : '2026-12-09'
      const instant = Date.parse(neighborDate + (nextDay ? 'T01:00+03:00' : 'T22:00Z'))
      const neighbor: ScheduleRevision = {
        ...prior, weekdays: [1, nextDay ? 5 : 3], localTime: ['10:00', nextDay ? '01:00' : '22:00'],
      }
      if (nextDay) {
        if (!closed) await reopen()
        Object.assign(neighbor, { id: 'later', revision: 3, effectiveFrom: at('14:00'), through: horizon(instant, prior.timezone) })
        versions.push(neighbor)
      } else {
        Object.assign(prior, neighbor, { effectiveFrom: Date.parse(neighborDate), weekdays: [3, 4], localTime: ['22:00', '11:00'] })
        current.timezone = 'Europe/Moscow'
        current.localTime = ['15:00', '16:00']
      }
      const other = {
        ...original, id: 'other', scheduleRevisionId: neighbor.id, originalLocalDate: neighborDate,
        plannedAt: instant, linkedSessionId: 'other-session',
      }
      slots.set(other.id, other)
      sessions.set(other.linkedSessionId, {
        id: other.linkedSessionId, slotId: other.id, startedAt: instant, localDate: neighborDate,
      })
      if (!closed && !nextDay) await reopen()
      const day = await reopen(at('22:01'))
      expect(day).toEqual([original, expect.objectContaining({
        scheduleRevisionId: current.id, plannedAt: at('13:00'), status: 'missed', linkedSessionId: null,
      })])
      expect(await reopen(at('22:02'))).toEqual(day)
      expect(await reopen(Date.parse('2026-12-11T14:00Z'))).toEqual(day)
      expect(slots.get(other.id)).toEqual(other)
      return { ...day[1], id: undefined }
    }
    expect(await run(true)).toEqual(await run(false))
  })
}

test('a different recorded date can still reserve a real second place across midnight', async () => {
  const { prior, current, original, session, slots, sessions, versions, reopen } = fixture('Atlantic/Reykjavik', true)
  prior.effectiveFrom = at('00:00')
  prior.localTime[1] = '23:00'
  original.plannedAt = at('23:00')
  session.startedAt = at('20:00')
  const middle = {
    ...prior, id: 'middle', revision: 2, timezone: 'Europe/Moscow', effectiveFrom: at('21:05'),
    weekdays: [1, 5], localTime: ['10:00', '01:00'],
  }
  versions.splice(1, 0, middle)
  Object.assign(current, {
    revision: 3, effectiveFrom: at('21:15'), weekdays: [4, 4, 5], localTime: ['22:30', '23:30', '12:00'],
  })
  const other = {
    ...original, id: 'other', scheduleRevisionId: middle.id, timezone: middle.timezone,
    originalLocalDate: '2026-12-11', plannedAt: at('22:00'), linkedSessionId: 'other-session',
  }
  slots.set(other.id, other)
  sessions.set(other.linkedSessionId, {
    id: other.linkedSessionId, slotId: other.id, startedAt: at('21:10'), localDate: other.originalLocalDate,
  })
  expect(await reopen(at('21:16'))).toEqual([original])
  expect(await reopen(at('23:45'))).toEqual([original])
  expect(slots.get(other.id)).toEqual(other)
})

test('leaves a gap unresolved when a move erased the source of a released reservation', async () => {
  const { current, original, slots, reopen } = fixture('Europe/Moscow', true)
  const other: ScheduleSlot = {
    ...original, id: 'released', linkedSessionId: null, status: 'cancelled', scheduleRevisionId: current.id,
    movedFromTimezone: original.timezone, movedFrom: Date.parse('2026-12-11T09:00Z'),
    originalLocalDate: '2026-12-11', plannedAt: at('10:00'), timezone: current.timezone,
  }
  slots.set(other.id, other)
  expect(await reopen()).toEqual([original])
  expect(slots.get(other.id)).toEqual(other)
})

for (const [editTime, deadline, reserved] of [
  ['13:59:59', null, false],
  ['14:00:00', null, true],
  ['14:00:01', null, false],
  ['14:10:00', '15:00', true],
  ['15:00:00', '15:00', true],
  ['15:00:01', '15:00', false],
] as const) {
  test('replays a free occurrence at the edit boundary ' + editTime + ' with deadline ' + deadline, async () => {
    const eligibleAfter = deadline === null ? null : at(deadline)
    const edit = at(editTime)
    const { db, current, original, slots, versions, reopen } = fixture()
    current.localTime = ['08:00', '14:00']
    const [, free] = await reopen()
    expect(free.plannedAt).toBe(at('14:00'))
    await editSchedule(db, profile, current.id, {
      kind: 'revise', timezone: 'UTC', times: [{ weekday: 4, time: '15:30' }, { weekday: 4, time: '16:00' }],
    }, edit, eligibleAfter)
    const generated = [...slots.values()].filter(slot => slot.originalLocalDate === date)
    expect(generated.map(slot => slot.plannedAt)).toEqual(reserved
      ? [original.plannedAt, free.plannedAt] : [original.plannedAt, free.plannedAt, at('16:00')])
    const history = structuredClone(versions)
    const expected = generated.map(slot => slot.id === free.id && slot.status === 'planned'
      ? { ...slot, status: 'missed' } : slot)
    expect(await reopen(edit + 1000, eligibleAfter)).toEqual(
      eligibleAfter !== null && edit < eligibleAfter ? generated : expected)
    expect(await reopen(at('15:05'), eligibleAfter)).toEqual(expected)
    // Older databases had no second alternative even when the free occurrence
    // had already expired or was superseded before its scheduled start.
    const legacy = fixture('Europe/Moscow', true)
    legacy.versions.splice(0, legacy.versions.length, ...structuredClone(history))
    legacy.slots.set(free.id, structuredClone(generated[1]))
    const upgraded = await legacy.reopen(at('15:06'), eligibleAfter)
    expect(upgraded.map(slot => slot.plannedAt)).toEqual(expected.map(slot => slot.plannedAt))
    expect(upgraded.slice(0, 2)).toEqual(expected.slice(0, 2))
    expect(await legacy.reopen(at('15:07'), eligibleAfter)).toEqual(upgraded)
    expect(legacy.versions).toEqual(history)
  })
}

for (const cancelled of [false, true]) {
  test('recovers when a prior start was ' + (cancelled ? 'explicitly cancelled' : 'matched exactly'), async () => {
    const { reservation, current, original, slots, reopen } = editedAfterStart()
    reservation.weekdays = [4, 4]
    reservation.localTime = ['08:00', '09:00']
    const earlier: ScheduleSlot = {
      ...original, id: 'earlier', scheduleRevisionId: reservation.id, timezone: reservation.timezone,
      linkedSessionId: null, plannedAt: current.effectiveFrom, status: cancelled ? 'cancelled' : 'missed',
    }
    slots.set(earlier.id, earlier)
    if (!cancelled) {
      current.weekdays.unshift(4)
      current.localTime.unshift('09:00')
    }
    const day = await reopen(at('09:01'))
    expect(day).toEqual([original, earlier, expect.objectContaining({ plannedAt: at('13:00'), status: 'planned' })])
    expect(await reopen(at('09:02'))).toEqual(day)
  })
}

function workoutHistory(db: WorkoutDatabase) {
  const workouts: { session: Session; sets: SetLog[] }[] = []
  function record(id: string, exerciseId: string, performedAt: number, savedAt = performedAt) {
    const session = {
      id, profileId: profile.id, mode: 'manual', status: 'completed', startedAt: performedAt,
      endedAt: performedAt, localDate: new Date(performedAt).toISOString().slice(0, 10),
      timezoneAtStart: 'UTC', slotId: null,
    } as Session
    const set = {
      id: id + ':1', sessionId: id, exerciseId, attempted: true, status: 'done', performedAt, savedAt,
    } as SetLog
    workouts.push({ session, sets: [set] })
    return session
  }
  Object.assign(db.sessions, {
    where: () => ({ equals: (id: string) => ({
      toArray: async () => structuredClone(workouts.map(item => item.session).filter(item => item.profileId === id)),
      first: async () => undefined,
      filter: (predicate: (session: Session) => boolean) => ({
        first: async () => workouts.map(item => item.session).find(item => item.profileId === id && predicate(item)),
      }),
    }) }),
  })
  Object.assign(db, { setLogs: { toArray: async () => structuredClone(workouts.flatMap(item => item.sets)) } })
  return { workouts, record }
}

for (const freeCount of [1, 2]) {
  test('reserves one place per delayed start before repairing a three-start day: ' + freeCount, async () => {
    const { db, current, slots, versions, reopen } = fixture()
    current.localTime = freeCount === 1 ? ['08:00', '14:00'] : ['08:00', '13:00', '14:00']
    current.weekdays = current.localTime.map(() => 4)
    const earlier = await reopen()
    const deadline = at('15:00')
    await editSchedule(db, profile, current.id, {
      kind: 'revise', timezone: 'UTC', times: ['15:30', '16:00', '17:00'].map(time => ({ weekday: 4, time })),
    }, at('14:10'), deadline)
    const generated = [...slots.values()].filter(slot => slot.originalLocalDate === date)
    expect(generated.map(slot => slot.plannedAt)).toEqual([
      ...earlier.map(slot => slot.plannedAt), ...(freeCount === 1 ? [at('17:00')] : []),
    ])
    const legacy = fixture('Europe/Moscow', true)
    legacy.versions.splice(0, legacy.versions.length, ...structuredClone(versions))
    for (const slot of earlier) legacy.slots.set(slot.id, structuredClone(slot))
    workoutHistory(legacy.db).record('earlier', pullUpId, Date.parse('2026-12-08T15:00Z'))
    for (const clock of ['14:11', '15:01', '17:01']) {
      const fresh = await reopen(at(clock), deadline)
      const upgraded = await legacy.reopen(at(clock), deadline)
      expect(fresh.map(slot => slot.id)).toEqual(generated.map(slot => slot.id))
      expect(upgraded.map(slot => ({ ...slot, id: undefined }))).toEqual(fresh.map(slot => ({ ...slot, id: undefined })))
      expect(await legacy.reopen(at(clock), deadline)).toEqual(upgraded)
    }
  })
}

for (const moved of [false, true]) {
  test('keeps a ' + (moved ? 'moved' : 'cancelled') + ' third start after two reservations', async () => {
    const state = editedAfterStart()
    const { reservation, original, current, slots, reopen } = state
    reservation.weekdays = [4, 4]
    reservation.localTime = ['08:00', '09:00']
    const earlier: ScheduleSlot = {
      ...original, id: 'earlier', scheduleRevisionId: reservation.id, timezone: reservation.timezone,
      linkedSessionId: null, plannedAt: current.effectiveFrom, status: 'missed',
    }
    slots.set(earlier.id, earlier)
    const third = thirdStart(state)
    if (!moved) Object.assign(third, { status: 'cancelled', plannedAt: at('14:00'), movedFrom: null })
    expect(await reopen(at('09:01'))).toEqual([original, earlier, third])
    expect(await reopen(at('15:00'))).toEqual([original, earlier, third])
  })
}

function reviseAfternoon(db: WorkoutDatabase, id: string, deadline: number | null) {
  return editSchedule(db, profile, id, {
    kind: 'revise', timezone: 'UTC', times: ['15:30', '16:00'].map(time => ({ weekday: 4, time })),
  }, at('14:10'), deadline)
}

async function resave(state: ReturnType<typeof fixture>, saved: string | number, performed: string,
  deadline: number | null, priorDeadline = deadline,
) {
  const { db, session, prior } = state
  const previous = {
    ...session, profileId: profile.id, timezoneAtStart: prior.timezone, status: 'completed',
  } as Session
  const updated = { ...previous, slotId: null, startedAt: at(performed) }
  const time = typeof saved === 'number' ? saved : at(saved)
  await attachManual(db, profile, updated, time, priorDeadline, previous)
  expect(updated.slotId).not.toBeNull()
  Object.assign(session, updated)
  return state.reopen(time, deadline)
}

test('resaving a manual result preserves a second reservation delayed by recovery', async () => {
  const state = fixture()
  const { current, db, session, versions, reopen } = state
  current.localTime = ['08:00', '14:00']
  const deadline = at('15:00')
  await reopen(now, deadline)
  await reviseAfternoon(db, current.id, deadline)
  const before = await reopen(at('14:11'), deadline)
  expect(before.map(slot => slot.plannedAt)).toEqual([at('08:00'), at('14:00')])
  const history = structuredClone(versions)
  const link = session.slotId
  expect(await resave(state, '14:12', '07:00', deadline)).toEqual(before)
  expect(session.slotId).toBe(link)
  expect(await reopen(at('14:13'), deadline)).toEqual(before)
  expect(await reopen(at('15:01'), deadline)).toEqual([before[0], { ...before[1], status: 'missed' }])
  expect(versions).toEqual(history)
})

for (const [earlier, later, reserved] of [
  [pullUpId, pullUpId, true],
  [pullUpId, 'squat_bodyweight', true],
  ['squat_bodyweight', pullUpId, false],
] as const) {
  test('replays recovery at the edit after ' + earlier + ' followed by ' + later, async () => {
    const state = fixture()
    const { current, db, original, session, slots, versions, reopen } = state
    current.effectiveFrom = at('07:01')
    current.localTime = ['08:00', '14:00']
    const { workouts, record } = workoutHistory(db)
    let reads = 0
    Object.assign(db, { setLogs: { toArray: async () => {
      reads++
      return structuredClone(workouts.flatMap(item => item.sets))
    } } })
    record('earlier', earlier, Date.parse('2026-12-08T15:00Z'))
    record(session.id, 'squat_bodyweight', session.startedAt).slotId = original.id
    const deadline = recoveryDeadline(workouts)
    await reopen(current.effectiveFrom, deadline)
    await reviseAfternoon(db, current.id, deadline)
    expect(reads).toBe(0)
    const before = await resave(state, '14:12', '07:00', deadline)
    expect(reads).toBe(0)
    const times = reserved ? [at('08:00'), at('14:00')] : [at('08:00'), at('14:00'), at('16:00')]
    expect(before.map(slot => slot.plannedAt)).toEqual(times)
    const history = structuredClone(versions)
    const next = Date.parse('2026-12-11T07:00Z')
    record('later', later, next)
    const latest = recoveryDeadline(workouts)
    const expected = before.map(slot => slot.id === original.id ? slot : { ...slot, status: 'missed' })
    expect(await reopen(next, latest)).toEqual(expected)
    expect(await reopen(next + 60000, latest)).toEqual(expected)
    // The generation snapshot survives later workouts without rereading history.
    expect(versions.at(-1)?.generationEligibleAfter).toBe(deadline)
    expect(reads).toBe(0)
    expect(slots.get(original.id)?.linkedSessionId).toBe(session.id)
    if (!reserved) {
      // A closed legacy horizon can still lack the legitimate second alternative.
      const legacy = fixture('Europe/Moscow', true)
      legacy.versions.splice(0, legacy.versions.length, ...structuredClone(history))
      legacy.slots.set(before[1].id, structuredClone(before[1]))
      Object.assign(legacy.db.sessions, { where: db.sessions.where })
      Object.assign(legacy.db, { setLogs: db.setLogs })
      const repaired = await legacy.reopen(next, latest)
      expect(repaired.map(slot => slot.plannedAt)).toEqual(times)
      expect(repaired[2].status).toBe('missed')
      expect(await legacy.reopen(next + 60000, latest)).toEqual(repaired)
    }
  })
}

for (const [exerciseId, laterPull] of [
  [pullUpId, false],
  ['squat_bodyweight', false],
  [pullUpId, true],
] as const) {
  test('preserves the edit reservation after backdating ' + exerciseId + ' with later pull ' + laterPull, async () => {
    const { db, current, original, session, slots, reopen } = fixture()
    current.effectiveFrom = at('07:01')
    current.localTime = ['08:00', '14:00']
    const { workouts, record } = workoutHistory(db)
    record('earlier', pullUpId, Date.parse('2026-12-08T15:00Z'))
    record(session.id, 'squat_bodyweight', session.startedAt).slotId = original.id
    const deadline = recoveryDeadline(workouts)
    expect(deadline).toBe(at('15:00'))
    await reopen(current.effectiveFrom, deadline)
    await reviseAfternoon(db, current.id, deadline)
    const next = Date.parse('2026-12-11T07:00Z')
    const before = await reopen(next, deadline)
    expect(before).toEqual([original, expect.objectContaining({ plannedAt: at('14:00'), status: 'missed' })])
    if (laterPull) record('later', pullUpId, next)
    const savedAt = next + 60000
    const performedAt = Date.parse('2026-12-09T07:00Z')
    const entry = record('backdated', exerciseId, performedAt, savedAt)
    await attachManual(db, profile, entry, savedAt, deadline)
    expect(entry.slotId).toBeNull()
    const latest = recoveryDeadline(workouts)
    expect(latest).toBe(laterPull ? next + 48 * 3600000 : exerciseId === pullUpId ? next : deadline)
    expect(await reopen(savedAt, latest)).toEqual(before)
    expect(await reopen(savedAt + 60000, latest)).toEqual(before)
    expect(await reopen(savedAt + 120000, latest)).toEqual(before)
    expect(workouts.pop()?.session.id).toBe(entry.id)
    const restored = recoveryDeadline(workouts)
    expect(await reopen(savedAt + 180000, restored)).toEqual(before)
    expect(await reopen(savedAt + 240000, restored)).toEqual(before)
    expect(slots.get(original.id)?.linkedSessionId).toBe(session.id)
  })
}

for (const performed of ['2026-12-09T07:00Z', '2026-12-08T16:00Z']) {
  test('repairs a genuine closed gap with a known null deadline after backdating ' + performed, async () => {
    const { db, current, original, free, reopen, clock: next } = uncertainDay()
    current.generationEligibleAfter = null
    const { workouts, record } = workoutHistory(db)
    record('earlier', 'squat_bodyweight', Date.parse('2026-12-08T15:00Z'))
    record('backdated', pullUpId, Date.parse(performed), next)
    const deadline = recoveryDeadline(workouts)
    const repaired = await reopen(next, deadline)
    expect(repaired).toEqual([original, free, expect.objectContaining({
      scheduleRevisionId: current.id, plannedAt: at('16:00'), status: 'missed',
    })])
    expect(await reopen(next + 60000, deadline)).toEqual(repaired)
    workouts.pop()
    expect(await reopen(next + 120000, recoveryDeadline(workouts))).toEqual(repaired)
  })
}

function uncertainDay() {
  const state = editedAfterStart()
  const { reservation, current, original, slots, versions, session } = state
  reservation.weekdays = [4, 4]
  reservation.localTime = ['08:00', '14:00']
  current.effectiveFrom = at('14:10')
  current.localTime = ['15:30', '16:00']
  const free: ScheduleSlot = {
    ...original, id: 'free', scheduleRevisionId: reservation.id, timezone: reservation.timezone,
    linkedSessionId: null, plannedAt: at('14:00'), status: 'missed',
  }
  slots.set(free.id, free)
  const clock = Date.parse('2026-12-11T07:00Z')
  const questions = () => reservationQuestions(versions, [...slots.values()], new Map([[session.id, session as Session]]), clock)
  return { ...state, free, clock, questions }
}

for (const change of ['delete', 'squats', 'resave', 'later pull', 'backdated pull', 'correct time']) {
  test('generation recovery survives a history change: ' + change, async () => {
    const { db, current, original, versions, reopen, session, slots } = fixture()
    current.localTime = ['08:00', '14:00']
    const { workouts, record } = workoutHistory(db)
    const performed = Date.parse('2026-12-08T15:00Z')
    const earlier = record('earlier', pullUpId, performed)
    record(session.id, 'squat_bodyweight', session.startedAt).slotId = original.id
    const initial = recoveryDeadline(workouts)
    await reopen(now, initial)
    await reviseAfternoon(db, current.id, initial)
    const version = versions.at(-1)!
    expect(version.generationEligibleAfter).toBe(at('15:00'))
    const next = Date.parse('2026-12-11T07:00Z')
    const before = await reopen(next, initial)
    expect(before.map(slot => slot.plannedAt)).toEqual([at('08:00'), at('14:00')])
    const history = structuredClone(versions)
    if (change === 'delete') workouts.shift()
    else if (change === 'backdated pull') record('backdated', pullUpId, performed + 3600000, next)
    else {
      const set = workouts[0].sets[0]
      set.savedAt = next
      if (change === 'squats') set.exerciseId = 'squat_bodyweight'
      if (change === 'correct time') earlier.startedAt = set.performedAt = performed - 2 * 3600000
      if (change === 'later pull') record('later', pullUpId, next)
    }
    const latest = recoveryDeadline(workouts)
    expect(await reopen(next + 60000, latest)).toEqual(before)
    expect(await reopen(next + 120000, latest)).toEqual(before)
    expect(versions).toEqual(history)
    expect(reservationQuestions(versions, [...slots.values()], new Map([[session.id, session as Session]]), next)).toEqual([])
  })
}

export { uncertainDay }
testEditChain(uncertainDay, profile, date, at, workoutHistory)

for (const deadline of [null, at('13:00'), at('15:00'), at('16:00'), Date.parse('2026-12-11T07:00Z')]) {
  test('unknown generation recovery requires a choice regardless of current recovery ' + deadline, async () => {
    const { db, current, original, free, versions, reopen, questions, clock } = uncertainDay()
    const { record } = workoutHistory(db)
    if (deadline !== null) record('pull', pullUpId, deadline - 48 * 3600000, clock)
    const before = structuredClone(versions)
    expect(current).not.toHaveProperty('generationEligibleAfter')
    expect(await reopen(clock, deadline)).toEqual([original, free])
    expect(await reopen(clock + 60000, deadline)).toEqual([original, free])
    expect(questions()).toEqual([expect.objectContaining({
      revisionId: current.id, originalLocalDate: date, plannedAt: at('16:00'), timezone: 'UTC', delayedIds: [free.id],
    })])
    expect(current).not.toHaveProperty('reservationDecisions')
    expect(versions.slice(0, -1)).toEqual(before.slice(0, -1))
    expect(current).toEqual({ ...before.at(-1), through: horizon(clock, 'UTC') })
  })
}

for (const action of ['keep', 'restore'] as const) {
  test('persists a reservation choice and rejects a competing answer: ' + action, async () => {
    const { db, current, original, free, reopen, questions, clock } = uncertainDay()
    await reopen(clock)
    const [question] = questions()
    const revision = structuredClone(current)
    await editSchedule(db, profile, current.id, { kind: 'resolve', question, action }, clock, null)
    expect(current).toEqual({ ...revision, reservationDecisions: [{ originalLocalDate: date, plannedAt: at('16:00'), action }] })
    expect(questions()).toEqual([])
    const saved = await reopen(clock + 60000)
    expect(saved).toEqual(action === 'keep' ? [original, free] : [original, free, expect.objectContaining({
      plannedAt: at('16:00'), scheduleRevisionId: current.id, status: 'missed', linkedSessionId: null,
    })])
    await expect(editSchedule(db, profile, current.id, {
      kind: 'resolve', question, action: action === 'keep' ? 'restore' : 'keep',
    }, clock + 120000, null)).rejects.toThrow('Расписание изменилось')
    expect(await reopen(clock + 180000, at('15:00'))).toEqual(saved)
    expect(await reopen(clock + 240000, null)).toEqual(saved)
    expect(questions()).toEqual([])
  })
}

for (const moved of [false, true]) {
  test('rejects a stale reservation choice after a ' + (moved ? 'move' : 'cancellation'), async () => {
    const { db, current, original, free, slots, questions, reopen, clock } = uncertainDay()
    const [question] = questions()
    const existing: ScheduleSlot = {
      ...free, id: 'existing', scheduleRevisionId: current.id, status: moved ? 'planned' : 'cancelled',
      plannedAt: moved ? Date.parse('2026-12-12T10:00Z') : at('16:00'), movedFrom: moved ? at('16:00') : null,
    }
    slots.set(existing.id, existing)
    await expect(editSchedule(db, profile, current.id, { kind: 'resolve', question, action: 'restore' }, clock, null))
      .rejects.toThrow('Расписание изменилось')
    expect(await reopen(clock)).toEqual([original, free, existing])
    expect(questions()).toEqual([])
    expect(current).not.toHaveProperty('reservationDecisions')
  })
}

test('a provable third start is restored once when one possible delay cannot fill the whole day', async () => {
  const { current, original, free, reopen, questions, clock } = uncertainDay()
  current.weekdays.push(4)
  current.localTime.push('17:00')
  const day = await reopen(clock)
  expect(day).toEqual([original, free, expect.objectContaining({ plannedAt: at('17:00'), status: 'missed' })])
  expect(questions()).toEqual([])
  expect(await reopen(clock + 60000)).toEqual(day)
  expect(questions()).toEqual([])
})

test('two starts delayed together cannot supply exactly one additional reservation', async () => {
  const { reservation, current, original, free, slots, questions, reopen, clock } = uncertainDay()
  reservation.weekdays.push(4)
  reservation.localTime.push('13:00')
  current.weekdays.push(4)
  current.localTime.push('17:00')
  const other = { ...free, id: 'other-free', plannedAt: at('13:00') }
  slots.set(other.id, other)
  expect(await reopen(clock)).toEqual([original, free, other])
  expect(questions()).toEqual([])
  expect(await reopen(clock + 60000)).toEqual([original, free, other])
})

test('a choice for an older revision preserves the newer revision and its cancellation boundary', async () => {
  const { db, versions, current, questions, reopen, clock } = uncertainDay()
  const later = { ...current, id: 'latest', revision: 4, effectiveFrom: at('15:00'), weekdays: [1, 2], through: horizon(clock, 'UTC') }
  versions.push(later)
  const before = structuredClone(later)
  const [question] = questions()
  expect(question.supersededAt).toBe(later.effectiveFrom)
  await editSchedule(db, profile, later.id, { kind: 'resolve', question, action: 'restore' }, clock, null)
  const day = await reopen(clock)
  expect(day.at(-1)).toMatchObject({ scheduleRevisionId: current.id, status: 'cancelled', supersededAt: later.effectiveFrom })
  expect(current.reservationDecisions).toEqual([{ originalLocalDate: date, plannedAt: at('16:00'), action: 'restore' }])
  expect(later).toEqual(before)
  expect(await reopen(clock + 60000)).toEqual(day)
})

test('replays a reattached result once in a closed horizon and respects subsequent cancellation', async () => {
  const state = fixture()
  const { current, db, original, prior, session, versions, reopen } = state
  current.timezone = prior.timezone
  current.effectiveFrom = at('07:01')
  await reopen(current.effectiveFrom)
  await resave(state, '07:04', '07:03', null)
  expect(session.slotId).not.toBe(original.id)
  await resave(state, '07:05', '07:00', null)
  expect(session.slotId).toBe(original.id)
  await editSchedule(db, { ...profile, timezone: prior.timezone }, current.id, {
    kind: 'revise', timezone: 'UTC', times: ['12:00', '13:00'].map(time => ({ weekday: 4, time })),
  }, at('07:06'), null)
  const fresh = await reopen(at('07:06'))
  const latest = versions.at(-1)!
  expect(latest.through).toBe('2027-02-04')
  expect(fresh[0]).toMatchObject({
    id: original.id, linkedSessionId: session.id, supersededAt: current.effectiveFrom, retainedFor: latest.id,
  })
  expect(fresh[0].retainedRevisionId).toBeUndefined()
  const second = fresh.find(slot => slot.scheduleRevisionId === latest.id)!
  expect(second).toMatchObject({ plannedAt: at('13:00'), status: 'planned' })

  // The legacy generator advanced through the same date but omitted the second start.
  const legacy = fixture()
  legacy.versions.splice(0, legacy.versions.length, ...structuredClone(versions))
  Object.assign(legacy.session, session)
  for (const slot of state.slots.values()) {
    if (slot.id !== second.id) legacy.slots.set(slot.id, structuredClone(slot))
  }
  const upgraded = await legacy.reopen(at('07:07'))
  expect(upgraded).toEqual([...fresh.filter(slot => slot.id !== second.id), { ...second, id: expect.any(String) }])
  expect(await legacy.reopen(at('07:08'))).toEqual(upgraded)
  await editSchedule(legacy.db, profile, latest.id, { kind: 'cancel', slot: upgraded.at(-1)! }, at('07:09'), null)
  const cancelled = [...upgraded.slice(0, -1), { ...upgraded.at(-1), status: 'cancelled' }]
  expect(await legacy.reopen(at('07:10'))).toEqual(cancelled)
  expect(await legacy.reopen(at('14:00'))).toEqual(cancelled)
  expect(legacy.versions).toEqual(versions)
  expect(legacy.session).toEqual(session)
})

for (const later of ['16:00', '17:20']) {
  for (const recovery of ['delayed', 'unknown', 'none'] as const) {
    test(`replays a corrected reservation at ${later} with ${recovery} recovery`, async () => {
      const state = uncertainDay()
      const { session, current, original, free, clock, questions, reopen, versions } = state
      current.localTime = ['15:30', later]
      if (recovery !== 'unknown') current.generationEligibleAfter = recovery === 'none' ? null : at('15:00')
      const before = await reopen(clock)
      const legitimate = recovery === 'none'
      expect(before.map(slot => slot.plannedAt)).toEqual([at('08:00'), at('14:00'), ...(legitimate ? [at(later)] : [])])
      const expected = questions()
      expect(expected).toHaveLength(recovery === 'unknown' ? 1 : 0)
      if (expected.length) expect(expected[0]).toMatchObject({ originalId: original.id, plannedAt: at(later), delayedIds: [free.id] })
      const history = structuredClone(versions)
      let time = clock
      const links = new Map<string, string>()
      for (const performed of ['07:03', '07:00', '07:03', '07:00']) {
        time += 60000
        const day = await resave(state, time, performed, null)
        const visible = day.filter(slot => slot.status !== 'cancelled').sort((a, b) => a.plannedAt - b.plannedAt)
        expect(visible.map(slot => slot.plannedAt)).toEqual(before.map(slot => slot.plannedAt))
        expect(visible[0]).toMatchObject({ linkedSessionId: session.id, status: 'completed' })
        expect(visible.slice(1)).toEqual(before.slice(1))
        expect(session.slotId).toBe(visible[0].id)
        if (performed === '07:00') expect(session.slotId).toBe(original.id)
        else expect(session.slotId).not.toBe(original.id)
        if (links.has(performed)) expect(session.slotId).toBe(links.get(performed))
        links.set(performed, session.slotId)
        expect(questions()).toEqual(expected)
        expect(await reopen(time + 1000, at('15:00'))).toEqual(day)
        expect(questions()).toEqual(expected)
        expect(versions).toEqual(history)
      }
    })
  }
}

for (const action of ['keep', 'restore'] as const) {
  test('answers a deferred question after crossing the revision twice: ' + action, async () => {
    const state = uncertainDay()
    const { db, session, original, current, free, reopen, questions, clock } = state
    await reopen(clock)
    const [question] = questions()
    let time = clock
    async function correct(performed: string) {
      time += 60000
      return resave(state, time, performed, null)
    }
    await correct('07:03')
    expect(questions()).toEqual([question])
    await correct('07:00')
    expect(questions()).toEqual([question])
    expect(current.reservationDecisions).toBeUndefined()
    await editSchedule(db, profile, current.id, { kind: 'resolve', question, action }, time, null)
    const saved = await reopen(time)
    const extra = saved.filter(slot => slot.plannedAt === question.plannedAt)
    expect(extra).toHaveLength(action === 'restore' ? 1 : 0)
    for (const performed of ['07:03', '07:00']) {
      const day = await correct(performed)
      expect(day.filter(slot => slot.plannedAt === question.plannedAt)).toEqual(extra)
      expect(day.find(slot => slot.id === free.id)).toEqual(free)
      expect(questions()).toEqual([])
      expect(await reopen(time + 1000)).toEqual(day)
    }
    expect(session.slotId).toBe(original.id)
    expect(current.reservationDecisions).toEqual([{ originalLocalDate: date, plannedAt: question.plannedAt, action }])
  })
}

test('a late link on a superseded occurrence does not establish a reservation', async () => {
  const { current, original, reopen } = fixture('Europe/Moscow', true)
  original.supersededAt = current.effectiveFrom
  expect(await reopen(at('07:07'))).toEqual([original])
  expect(await reopen(at('14:00'))).toEqual([original])
})

test('a recovery deadline on another day leaves the legitimate second start intact', async () => {
  const state = fixture()
  const { current, db, session, reopen } = state
  current.localTime = ['08:00', '14:00']
  const deadline = session.startedAt + 48 * 3600000
  await reopen(now, deadline)
  await reviseAfternoon(db, current.id, deadline)
  const before = await reopen(at('14:11'), deadline)
  expect(before.map(slot => slot.plannedAt)).toEqual([at('08:00'), at('14:00'), at('16:00')])
  expect(await resave(state, '14:12', '07:00', deadline, null)).toEqual(before)
  expect(await reopen(at('16:01'), deadline)).toEqual([before[0], before[1], { ...before[2], status: 'missed' }])
})

for (const action of ['unchanged', 'cancel', 'move', 'move and cancel', 'replacement', 'move replacement']) {
  test('uses only an independent third start as evidence against a delay: ' + action, async () => {
    const { db, current, original, free, slots, reopen, questions, clock } = uncertainDay()
    current.weekdays.push(4)
    current.localTime.push('17:00')
    const moved = action.startsWith('move')
    const third: ScheduleSlot = {
      ...free, id: 'third', scheduleRevisionId: current.id,
      plannedAt: moved ? Date.parse('2026-12-12T10:00Z') : at('17:00'),
      movedFrom: moved ? at('17:00') : null, status: action.endsWith('cancel') ? 'cancelled' : 'planned',
    }
    if (action.endsWith('replacement')) third.restoredFor = free.id
    slots.set(third.id, third)
    const before = structuredClone([original, free, third])
    const day = await reopen(at('14:59'))
    if (third.restoredFor) {
      expect(day).toEqual(before)
      const [question] = questions()
      expect(questions()).toEqual([expect.objectContaining({ plannedAt: at('16:00') })])
      expect(current.reservationDecisions).toBeUndefined()
      await editSchedule(db, profile, current.id, { kind: 'cancel', slot: third }, at('14:59'), null)
      const cancelled = [original, free, { ...third, status: 'cancelled' }]
      for (const time of [at('14:59'), clock, clock + 1]) {
        expect(await reopen(time)).toEqual(cancelled)
        expect(questions()).toEqual([question])
        expect(current.reservationDecisions).toBeUndefined()
      }
      const choice = moved ? 'keep' : 'restore'
      await editSchedule(db, profile, current.id, { kind: 'resolve', question, action: choice }, clock + 2, null)
      const saved = await reopen(clock + 3)
      expect(saved).toEqual(moved ? cancelled : [...cancelled, expect.objectContaining({ plannedAt: at('16:00'), status: 'missed' })])
      expect(questions()).toEqual([])
      expect(await reopen(clock + 4)).toEqual(saved)
      return
    }
    expect(day).toEqual([...before, expect.objectContaining({ plannedAt: at('16:00'), status: 'planned' })])
    expect(questions()).toEqual([])
    expect(await reopen(at('15:01'), at('15:00'))).toEqual(day)
    const elapsed = await reopen(clock)
    expect(elapsed.map(slot => slot.id)).toEqual(day.map(slot => slot.id))
    expect(elapsed[2]).toEqual({ ...third, status: moved || third.status === 'cancelled' ? third.status : 'missed' })
    expect(elapsed[3]).toEqual({ ...day[3], status: 'missed' })
    expect(await reopen(clock + 60000)).toEqual(elapsed)
    expect(questions()).toEqual([])
  })
}
