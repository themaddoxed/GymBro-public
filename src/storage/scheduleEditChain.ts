import { expect, test } from 'vitest'
import Dexie from 'dexie'
import { exportBackup } from './backup'
import { createInitialProfile } from '../workout/stageA'
import { weekSummary } from '../workout/schedule'
import type { Profile, Session } from './workoutRepository'
import type { uncertainDay, resave as saveResult } from './scheduleReservations.test'
import { editSchedule, materialize, reservationQuestions, type ScheduleEdit } from './scheduleStore'

export function testEditChain(
  makeDay: typeof uncertainDay, profile: Profile, date: string, at: (time: string) => number,
  workoutHistory: (db: ReturnType<typeof makeDay>['db']) => void, resave: typeof saveResult,
) {
  test('an unknown deadline cannot prove that a reused second time was reserved', async () => {
    const { versions, slots, current, free, questions, reopen, clock } = makeDay()
    const prior = { ...current, id: 'intermediate', effectiveFrom: at('14:01'), localTime: ['15:00', '21:00'] }
    versions.splice(2, 0, prior)
    current.revision++
    current.weekdays = [4, 4, 4]
    current.localTime = ['15:30', '16:00', '21:00']
    const moved = {
      ...free, id: 'moved', scheduleRevisionId: current.id, movedFrom: at('21:00'),
      plannedAt: Date.parse('2026-12-12T10:00Z'), status: 'planned' as const,
    }
    slots.set(moved.id, moved)
    const before = structuredClone([...slots.values()])
    expect(await reopen(clock, at('16:30'))).toEqual(before)
    expect(await reopen(clock + 1)).toEqual(before)
    expect(questions()).toEqual([])
    // With the original snapshot, both the result and delayed 14:00 start
    // occupied a place, so only the last revision could supply the move.
    prior.generationEligibleAfter = at('16:30')
    expect(await reopen(clock + 2)).toEqual([...before, expect.objectContaining({
      scheduleRevisionId: current.id, plannedAt: at('16:00'), status: 'missed',
    })])
  })

  function calendarExport({ versions, slots, sessions }: Pick<ReturnType<typeof makeDay>, 'versions' | 'slots' | 'sessions'>) {
    const initial = createInitialProfile({
      name: 'Test', timezone: 'UTC', maxReps: 1, goalReps: 10, capabilities: [], equipment: [],
      schedule: [1, 4].map(weekday => ({ weekday, time: '10:00' })),
    }, 0)
    return async () => {
      const current = versions.at(-1)!
      const times = current.weekdays.map((weekday, index) => ({ weekday, time: current.localTime[index] }))
      const owner = { ...initial.profile, id: profile.id, preferences: {
        ...initial.profile.preferences, currentSchedule: JSON.stringify(times),
      } }
      const backup = await exportBackup({ readBackupData: () => Dexie.Promise.resolve({
        profiles: [owner], calibrations: [initial.calibration],
        sessions: [...sessions.values()] as Session[], readinessChecks: [], setLogs: [], timers: [],
        feedback: [], recommendations: [], scheduleRevisions: versions, scheduleSlots: [...slots.values()],
      }) })
      return JSON.parse(JSON.stringify(backup)) as typeof backup
    }
  }

  // Branch from the persisted move, leaving the original test and its
  // session intact. The fixture's questions() closes over the old session,
  // so all reads here use the live session table instead.
  async function checkDeletion(
    source: ReturnType<typeof makeDay>, action: 'keep' | 'restore', early: boolean, deadline: number, extend: boolean,
  ) {
    const { db, versions, slots, sessions, session, clock, reopen } = makeDay()
    versions.splice(0, versions.length, ...structuredClone(source.versions))
    slots.clear()
    for (const [id, slot] of structuredClone(source.slots)) slots.set(id, slot)
    const snapshot = calendarExport({ versions, slots, sessions })
    const inspect = (pending = new Set<string>()) => reservationQuestions(
      versions, [...slots.values()], sessions as Map<string, Session>, clock, pending,
    )
    const edit = (time: number, change: ScheduleEdit) =>
      editSchedule(db, profile, versions.at(-1)!.id, change, time, deadline)
    const [question] = inspect()
    const moved = [...slots.values()].find(slot => slot.movedFrom === at('23:00'))!
    if (extend) {
      Object.assign(db.sessions, { where: () => ({ equals: () => ({
        filter: (matches: (row: typeof session) => boolean) => ({ first: async () => [...sessions.values()].find(matches) }),
      }) }) })
      await edit(at('19:02:15'), { kind: 'move', slot: moved, date: '2026-12-13', time: '11:00' })
      await edit(at('19:02:30'), { kind: 'cancel', slot: slots.get(moved.id)! })
    }
    const expectedMove = extend
      ? { ...moved, plannedAt: Date.parse('2026-12-13T11:00Z'), status: 'cancelled' } : moved
    expect(sessions.delete(session.id)).toBe(true)
    await materialize(db, profile, at('19:03'), deadline, session.slotId)
    expect(await db.sessions.bulkGet([session.id])).toEqual([undefined])
    expect([...slots.values()].some(slot => slot.linkedSessionId === session.id)).toBe(false)
    expect(slots.get(session.slotId)).toMatchObject({ releasedAt: at('19:03'), status: 'missed' })
    if (!early) {
      expect(inspect()).toEqual([question])
      const dependent = [...slots.values()].find(slot => slot.plannedAt === at('19:00'))!
      expect(dependent.status).toBe('planned')
      if (!extend && action === 'restore') {
        // A tie cannot prove the result was still held at generation.
        const boundary = versions[3].effectiveFrom
        for (const releasedAt of [undefined, boundary, boundary + 1]) {
          const rows = structuredClone([...slots.values()])
          const original = rows.find(slot => slot.id === session.slotId)!
          if (releasedAt === undefined) delete original.releasedAt
          else original.releasedAt = releasedAt
          const disputed = new Set<string>()
          const gaps = reservationQuestions(versions, rows, sessions as Map<string, Session>, clock, disputed)
          expect(gaps).toEqual(releasedAt === undefined ? [] : [question])
          expect(disputed).toEqual(new Set(releasedAt === boundary + 1 ? [dependent.id] : []))
        }
      }
    }
    if (extend) {
      for (const [time, first, second] of [['21:00', '21:30', '22:00'], ['22:00', '22:30', '23:30']]) {
        await edit(at(time), { kind: 'revise', timezone: 'UTC', times: [first, second].map(time => ({ weekday: 4, time })) })
      }
    }
    const day = await reopen(clock, deadline)
    expect(await reopen(clock + 1, deadline)).toEqual(day)
    const pending = new Set<string>()
    expect(inspect(pending)).toEqual(early ? [] : [question])
    const before = await snapshot()
    expect(before.sessions).toEqual([])
    if (!early) {
      const disputed = extend ? ['19:00', '21:30'] : ['19:00']
      expect(before.scheduleSlots.filter(slot => pending.has(slot.id)).map(slot => [slot.plannedAt, slot.status]))
        .toEqual(disputed.map(time => [at(time), 'planned']))
      expect(weekSummary(day, date, clock, 0, deadline, [], pending))
        .toMatchObject({ started: 0, passed: extend ? 4 : 2 })
      await edit(clock + 2, { kind: 'resolve', question, action })
    }
    const saved = await reopen(clock + 3, deadline)
    const after = await snapshot()
    expect(await reopen(clock + 4, deadline)).toEqual(saved)
    const again = await snapshot()
    expect(after.sessions).toEqual([])
    expect(again.sessions).toEqual([])
    expect(again.scheduleSlots).toEqual(after.scheduleSlots)
    expect(again.scheduleRevisions).toEqual(after.scheduleRevisions)
    expect(inspect()).toEqual([])
    expect(after.scheduleSlots.find(slot => slot.id === moved.id)).toEqual(expectedMove)
    expect(after.scheduleSlots.find(slot => slot.id === session.slotId)).toMatchObject({
      linkedSessionId: null, releasedAt: at('19:03'), status: 'missed',
    })
    for (const prior of before.scheduleSlots.filter(slot => pending.has(slot.id))) {
      expect(after.scheduleSlots.find(slot => slot.id === prior.id)).toEqual({
        ...prior, status: action === 'restore' ? 'cancelled' : 'missed',
      })
    }
    expect(after.scheduleRevisions[2].reservationDecisions).toEqual([{ originalLocalDate: date, plannedAt: at('16:00'), action }])
    const expected = action === 'restore' ? ['16:00', '21:00'] : extend ? ['19:00', '21:30'] : ['19:00']
    expect(weekSummary(after.scheduleSlots, date, clock, 0, deadline).passedSlots.map(slot => [slot.plannedAt, slot.status]))
      .toEqual(['08:00', '14:00', ...expected, ...(extend ? ['22:00', '23:30'] : [])].map(time => [at(time), 'missed']))
  }

  for (const action of ['keep', 'restore'] as const) {
    test.each(['15:59', '16:01', '19:01'])('deleting a result corrected to %s before or after ' + action, async time => {
      for (const answer of ['early', 'corrected', 'deleted', 'manual']) {
        const manual = answer === 'manual'
        if (manual && time !== '16:01') continue
        const early = answer === 'early'
        const state = makeDay()
        const { db, versions, slots, sessions, session, clock, reopen, current, original } = state
        workoutHistory(db)
        const snapshot = calendarExport(state)
        const inspect = (pending = new Set<string>()) =>
          reservationQuestions(versions, [...slots.values()], sessions as Map<string, Session>, clock + 180000, pending)
        const edit = (when: number, change: ScheduleEdit) =>
          editSchedule(db, profile, versions.at(-1)!.id, change, when, null)
        await reopen(at('15:59'))
        const [question] = inspect()
        if (early) await edit(at('16:00'), { kind: 'resolve', question, action })
        for (const [when, ...times] of [
          ['16:00', '18:00', '19:00'], ['19:00', '21:00', '22:00'], ['22:00', '23:00', '23:30'],
        ]) {
          await edit(at(when), { kind: 'revise', timezone: 'UTC', times: times.map(time => ({ weekday: 4, time })) })
        }
        await reopen(clock)
        await resave(state, clock + 60000, time, at(time) + 48 * 3600000, null)
        const restore = action === 'restore'
        const owner = time === '15:59' ? '15:30' : early && restore ? '16:00' : '18:00'
        expect(slots.get(session.slotId)).toMatchObject({ plannedAt: at(owner), linkedSessionId: session.id })
        if (answer === 'corrected') await edit(clock + 90000, { kind: 'resolve', question, action })
        expect(sessions.delete(session.id)).toBe(true)
        await materialize(db, profile, clock + 120000, null, session.slotId)
        if (manual) {
          // Explicit cancellation has no automatic coverage marker.
          const cancelled = [...slots.values()].find(slot => slot.plannedAt === at('23:00'))!
          expect(cancelled).toMatchObject({ status: 'cancelled', covered: false })
          delete cancelled.covered
        }
        const day = await reopen(clock + 180000)
        const before = await snapshot()
        expect(await reopen(clock + 181000)).toEqual(day)
        expect((await snapshot()).scheduleSlots).toEqual(before.scheduleSlots)
        expect(before.sessions).toEqual([])
        const pending = new Set<string>()
        const deferred = answer === 'deleted' || manual
        expect(inspect(pending)).toEqual(deferred ? [question] : [])
        if (deferred) {
          expect(current.reservationDecisions).toBeUndefined()
          expect(day.filter(slot => pending.has(slot.id)).map(slot => [slot.plannedAt, slot.status]))
            .toEqual(['19:00', '23:30'].map(value => [at(value), 'planned']))
          expect(weekSummary(day, date, clock, 0, null, [], pending))
            .toMatchObject({ started: 0, passed: time === '15:59' ? 3 : time === '16:01' ? 4 : 5 })
          await edit(clock + 240000, { kind: 'resolve', question, action })
        }
        const saved = await reopen(clock + 300000)
        const after = await snapshot()
        expect(await reopen(clock + 360000)).toEqual(saved)
        const again = await snapshot()
        expect(again.scheduleSlots).toEqual(after.scheduleSlots)
        expect(again.scheduleRevisions).toEqual(after.scheduleRevisions)
        expect(after.sessions).toEqual([])
        expect(inspect()).toEqual([])
        expect(after.scheduleRevisions[2].reservationDecisions)
          .toEqual([{ originalLocalDate: date, plannedAt: at('16:00'), action }])
        const times = ['08:00', '14:00', '15:30']
        if (restore) times.push('16:00')
        if (time !== '15:59') times.push('18:00')
        if (!restore) times.push('19:00')
        if (time === '19:01' || (restore && time === '16:01')) times.push('21:00')
        if (restore) times.push('22:00')
        if (restore && time !== '15:59' && !manual) times.push('23:00')
        if (!restore) times.push('23:30')
        const summary = weekSummary(after.scheduleSlots, date, clock, 0)
        expect(summary.started).toBe(0)
        expect(summary.passedSlots.map(slot => [slot.plannedAt, slot.status, slot.linkedSessionId]))
          .toEqual(times.map(value => [at(value), 'missed', null]))
        for (const prior of day) {
          const revived = deferred && restore && time !== '15:59' && prior.restoredFor === original.id &&
            prior.covered === false && prior.status === 'cancelled'
          const status = pending.has(prior.id) && restore ? 'cancelled' :
            pending.has(prior.id) || revived ? 'missed' : prior.status
          expect(saved.find(slot => slot.id === prior.id)).toEqual({ ...prior, status })
        }
      }
    })

    test.each([true, false])('correcting a result after reusing 16:00 (move=%s): ' + action, async move => {
      for (const early of [false, true]) {
        const state = makeDay()
        const { db, versions, slots, sessions, session, clock, reopen, current, original } = state
        workoutHistory(db)
        const snapshot = calendarExport(state)
        const inspect = () => reservationQuestions(versions, [...slots.values()], sessions as Map<string, Session>, clock)
        const edit = (time: number, change: ScheduleEdit) =>
          editSchedule(db, profile, versions.at(-1)!.id, change, time, null)
        await reopen(at('14:12'))
        const [question] = inspect()
        if (early) await edit(at('14:13'), { kind: 'resolve', question, action })
        for (const [time, ...times] of [
          ['14:20', '17:00', '18:00'], ['14:25', '18:00', '19:00'], ['14:30', '15:00', '16:00'],
        ]) {
          await edit(at(time), { kind: 'revise', timezone: 'UTC', times: times.map(time => ({ weekday: 4, time })) })
        }
        const target = [...slots.values()].find(slot => slot.plannedAt === at('16:00') && slot.status === 'planned')!
        if (move) await edit(at('14:31'), { kind: 'move', slot: target, date: '2026-12-12', time: '10:00' })
        await reopen(clock)
        const pending = inspect()
        expect(pending).toEqual(early ? [] : [{ ...question, supersededAt: at('14:20') }])
        const savedAt = clock + 60000
        const day = await resave(state, savedAt, '07:03', null)
        const before = await snapshot()
        expect(slots.get(original.id)).toMatchObject({
          linkedSessionId: null, retainedFor: state.reservation.id, releasedAt: savedAt,
        })
        expect(slots.get(session.slotId)).toMatchObject({ restoredFor: original.id, linkedSessionId: session.id })
        expect(before.sessions).toMatchObject([{ startedAt: at('07:03'), slotId: session.slotId }])
        expect(await reopen(savedAt + 1000)).toEqual(day)
        expect(inspect()).toEqual(pending)
        const repeated = await snapshot()
        expect(repeated.scheduleSlots).toEqual(before.scheduleSlots)
        expect(repeated.scheduleRevisions).toEqual(before.scheduleRevisions)
        if (!early) {
          expect(current.reservationDecisions).toBeUndefined()
          await edit(savedAt + 2000, { kind: 'resolve', question: pending[0], action })
        }
        const saved = await reopen(savedAt + 3000)
        const after = await snapshot()
        expect(await reopen(savedAt + 4000)).toEqual(saved)
        const again = await snapshot()
        expect(again.scheduleSlots).toEqual(after.scheduleSlots)
        expect(again.scheduleRevisions).toEqual(after.scheduleRevisions)
        expect(after.sessions).toEqual(before.sessions)
        expect(inspect()).toEqual([])
        expect(after.scheduleRevisions[2].reservationDecisions)
          .toEqual([{ originalLocalDate: date, plannedAt: at('16:00'), action }])
        expect(after.scheduleSlots.find(slot => slot.id === target.id)).toEqual(move
          ? { ...target, movedFrom: at('16:00'), plannedAt: Date.parse('2026-12-12T10:00Z') }
          : { ...target, status: 'missed' })
        expect(after.scheduleSlots.filter(slot => slot.scheduleRevisionId === current.id && slot.plannedAt === at('16:00')))
          .toEqual(action === 'keep' ? [] : [expect.objectContaining({ status: 'cancelled', supersededAt: at('14:20') })])
        expect(weekSummary(saved, date, clock, 0)).toMatchObject({ started: 1, passed: move ? 2 : 3 })
      }
    })

    for (const reused of ['15:30', '16:00']) {
      for (const early of [false, true]) {
        const choice = early ? 'early' : 'deferred'
        const title = `moving a reused ${reused} from a later calendar: ${choice} ${action}, removal=%s`
        test.each([null, '14:14', '14:32'])(title, async remove => {
          const state = makeDay()
          const { db, versions, slots, sessions, session, clock, reopen, current } = state
          workoutHistory(db)
          const snapshot = calendarExport(state)
          const inspect = () => reservationQuestions(versions, [...slots.values()], sessions as Map<string, Session>, clock)
          const edit = (time: number, change: ScheduleEdit) =>
            editSchedule(db, profile, versions.at(-1)!.id, change, time, null)
          await reopen(at('14:12'))
          const [question] = inspect()
          expect(question).toMatchObject({ plannedAt: at('16:00') })
          if (early) await edit(at('14:13'), { kind: 'resolve', question, action })
          async function detach(time: string) {
            expect(sessions.delete(session.id)).toBe(true)
            await materialize(db, profile, at(time), null, session.slotId)
          }
          if (remove === '14:14') await detach(remove)
          for (const [time, ...times] of [
            ['14:20', '17:00', '18:00'], ['14:25', '18:00', '19:00'], ['14:30', '15:00', reused],
          ]) {
            await edit(at(time), { kind: 'revise', timezone: 'UTC', times: times.map(time => ({ weekday: 4, time })) })
          }
          const pending = early ? [] : [{ ...question, supersededAt: at('14:20') }]
          expect(inspect()).toEqual(pending)
          const target = [...slots.values()].find(slot => slot.plannedAt === at(reused) && slot.status === 'planned')!
          expect(target.scheduleRevisionId).toBe(versions.at(-1)!.id)
          await edit(at('14:31'), { kind: 'move', slot: target, date: '2026-12-12', time: '10:00' })
          expect(inspect()).toEqual(pending)
          if (!early && reused === '16:00' && !remove) {
            // A second candidate or an undocumented later generation
            // still leaves the original source unresolved.
            const rows = [...slots.values()]
            const moved = slots.get(target.id)!
            const live = sessions as Map<string, Session>
            const legacy = structuredClone(versions)
            delete legacy.at(-1)!.generationEligibleAfter
            expect(reservationQuestions(legacy, rows, live, clock)).toEqual([])
            expect(reservationQuestions(versions, [...rows, { ...moved, id: 'duplicate' }], live, clock)).toEqual([])
          }
          if (remove === '14:32') await detach(remove)
          const day = await reopen(clock)
          const before = await snapshot()
          expect(await reopen(clock + 1)).toEqual(day)
          expect(inspect()).toEqual(pending)
          const repeated = await snapshot()
          expect(repeated.scheduleSlots).toEqual(before.scheduleSlots)
          expect(repeated.scheduleRevisions).toEqual(before.scheduleRevisions)
          if (!early) {
            expect(current.reservationDecisions).toBeUndefined()
            expect(day.some(slot => slot.plannedAt === at('16:00'))).toBe(false)
            await edit(clock + 2, { kind: 'resolve', question: inspect()[0], action })
          }
          const saved = await reopen(clock + 3)
          const after = await snapshot()
          expect(await reopen(clock + 4)).toEqual(saved)
          const again = await snapshot()
          expect(again.scheduleSlots).toEqual(after.scheduleSlots)
          expect(again.scheduleRevisions).toEqual(after.scheduleRevisions)
          expect(inspect()).toEqual([])
          expect(after.sessions).toHaveLength(remove ? 0 : 1)
          expect(after.scheduleRevisions[2].reservationDecisions)
            .toEqual([{ originalLocalDate: date, plannedAt: at('16:00'), action }])
          expect(after.scheduleSlots.find(slot => slot.id === target.id)).toEqual({
            ...target, movedFrom: at(reused), plannedAt: Date.parse('2026-12-12T10:00Z'),
          })
          expect(after.scheduleSlots.filter(slot => slot.plannedAt === at('16:00'))).toEqual(action === 'keep' ? [] : [
            expect.objectContaining({ scheduleRevisionId: current.id, status: 'cancelled', supersededAt: at('14:20') }),
          ])
          const times = remove === '14:14' ? ['08:00', '14:00', '15:00'] : ['08:00', '14:00']
          expect(weekSummary(saved, date, clock, 0).passedSlots.map(slot => slot.plannedAt)).toEqual(times.map(at))
        })
      }
    }

    test('deletion before a delayed reused start is moved: ' + action, async () => {
      for (const early of [true, false]) {
        const state = makeDay()
        const { db, sessions, session, versions, slots, clock, reopen, current } = state
        workoutHistory(db)
        const deadline = at('16:30')
        const snapshot = calendarExport(state)
        const inspect = (pending = new Set<string>()) =>
          reservationQuestions(versions, [...slots.values()], sessions as Map<string, Session>, clock, pending)
        const edit = (time: number, change: ScheduleEdit) =>
          editSchedule(db, profile, versions.at(-1)!.id, change, time, deadline)
        await reopen(at('15:58'), deadline)
        expect(sessions.delete(session.id)).toBe(true)
        await materialize(db, profile, at('15:59'), deadline, session.slotId)
        const [question] = inspect()
        expect(question).toMatchObject({ plannedAt: at('16:00') })
        if (early) await edit(at('16:05'), { kind: 'resolve', question, action })
        for (const [time, ...times] of [
          ['16:05', '21:00', '22:00'], ['16:10', '18:00', '19:00', '20:00'], ['20:00', '21:00', '22:00', '23:00'],
        ]) {
          await edit(at(time), { kind: 'revise', timezone: 'UTC', times: times.map(time => ({ weekday: 4, time })) })
        }
        const target = [...slots.values()].find(slot => slot.plannedAt === at('22:00') && slot.status === 'planned')!
        await edit(at('20:02'), { kind: 'move', slot: target, date: '2026-12-12', time: '10:00' })
        const day = await reopen(clock, deadline)
        const before = await snapshot()
        expect(await reopen(clock + 1, deadline)).toEqual(day)
        expect((await snapshot()).scheduleSlots).toEqual(before.scheduleSlots)
        expect(before.sessions).toEqual([])
        expect(slots.get(session.slotId)).toMatchObject({ releasedAt: at('15:59'), linkedSessionId: null })
        const pending = new Set<string>()
        expect(inspect(pending)).toEqual(early ? [] : [question])
        if (!early) {
          expect(current.reservationDecisions).toBeUndefined()
          expect(before.scheduleSlots.filter(slot => pending.has(slot.id)).map(slot => [slot.plannedAt, slot.status]))
            .toEqual([[at('20:00'), 'planned']])
          expect(weekSummary(day, date, clock, 0, deadline, [], pending).passed).toBe(3)
          // Neither a tied release nor a missing recovery snapshot proves
          // that the first 22:00 was occupied at generation.
          for (const tied of [true, false]) {
            const rows = structuredClone([...slots.values()])
            const history = structuredClone(versions)
            if (tied) rows.find(slot => slot.id === session.slotId)!.releasedAt = history[3].effectiveFrom
            else delete history[3].generationEligibleAfter
            const disputed = new Set<string>()
            expect(reservationQuestions(history, rows, new Map(), clock, disputed)).toEqual([question])
            expect(disputed.size).toBe(0)
          }
          await edit(clock + 2, { kind: 'resolve', question, action })
        }
        const saved = await reopen(clock + 3, deadline)
        const after = await snapshot()
        expect(await reopen(clock + 4, deadline)).toEqual(saved)
        const again = await snapshot()
        expect(again.scheduleSlots).toEqual(after.scheduleSlots)
        expect(again.scheduleRevisions).toEqual(after.scheduleRevisions)
        expect(inspect()).toEqual([])
        expect(after.scheduleRevisions[2].reservationDecisions).toEqual([{ originalLocalDate: date, plannedAt: at('16:00'), action }])
        expect(after.scheduleSlots.find(slot => slot.id === target.id)).toEqual({
          ...target, movedFrom: at('22:00'), plannedAt: Date.parse('2026-12-12T10:00Z'),
        })
        const expected = action === 'restore' ? ['16:00', '21:00'] : ['20:00']
        expect(weekSummary(after.scheduleSlots, date, clock, 0, deadline).passedSlots.map(slot => [slot.plannedAt, slot.status]))
          .toEqual(['08:00', '14:00', ...expected, '23:00'].map(time => [at(time), 'missed']))
      }
    })

    for (const extend of [false, true]) {
      const moves = extend ? 'two moves and cancellation' : 'a move'
      for (const early of [false, true]) {
        test(`a reused start after a zone change and ${moves}: ${early ? 'early' : 'deferred'} ${action}`, async () => {
          const { db, versions, slots, current, questions, reopen, clock, session } = makeDay()
          Object.assign(db.sessions, { where: () => ({ equals: () => ({
            filter: (matches: (row: typeof session) => boolean) => ({ first: async () => [session].find(matches) }),
          }) }) })
          const initial = createInitialProfile({
            name: 'Test', timezone: 'UTC', maxReps: 1, goalReps: 10, capabilities: [], equipment: [],
            schedule: [1, 4].map(weekday => ({ weekday, time: '10:00' })),
          }, 0)
          let owner = { ...initial.profile, id: profile.id }
          Object.assign(db.profiles, { put: async (value: Profile) => { owner = value } })
          async function snapshot() {
            const backup = await exportBackup({ readBackupData: () => Dexie.Promise.resolve({
              profiles: [owner], calibrations: [initial.calibration], readinessChecks: [], sessions: [session as Session],
              setLogs: [], timers: [], feedback: [], recommendations: [], scheduleRevisions: versions,
              scheduleSlots: [...slots.values()],
            }) })
            return JSON.parse(JSON.stringify(backup)) as typeof backup
          }
          let deadline: number | null = null
          const edit = (time: number, change: ScheduleEdit) =>
            editSchedule(db, owner, versions.at(-1)!.id, change, time, deadline)
          const revise = (time: string, timezone: string, ...times: string[]) => edit(at(time), {
            kind: 'revise', timezone, times: times.map(time => ({ weekday: 4, time })),
          })
          const history = await reopen(at('15:59'))
          const [question] = questions()
          if (early) await edit(at('16:00'), { kind: 'resolve', question, action })
          await revise('16:00', 'Asia/Dubai', '22:00', '23:00')
          await revise('19:00', 'UTC', '21:00', '22:00')
          await revise('19:01', 'UTC', '20:00', '22:00')
          const target = [...slots.values()].find(slot => slot.plannedAt === at('22:00') && slot.status === 'planned')!
          await edit(at('19:02'), { kind: 'move', slot: target, date: '2026-12-12', time: '10:00' })
          if (extend) {
            await edit(at('19:02:15'), { kind: 'move', slot: slots.get(target.id)!, date: '2026-12-13', time: '11:00' })
            await edit(at('19:02:30'), { kind: 'cancel', slot: slots.get(target.id)! })
          }
          deadline = at('20:30')
          await reopen(at('19:03'), deadline)
          await revise('19:04', 'UTC', '21:00', '22:30', '23:00')
          if (extend) {
            await revise('23:00', 'UTC', '23:10', '23:20')
            await revise('23:20', 'UTC', '23:40', '23:50')
          }
          const day = await reopen(clock, deadline)
          const before = await snapshot()
          expect(await reopen(clock + 1, deadline)).toEqual(day)
          const repeated = await snapshot()
          expect(repeated.scheduleSlots).toEqual(before.scheduleSlots)
          expect(repeated.scheduleRevisions).toEqual(before.scheduleRevisions)
          expect(before.scheduleRevisions.slice(3, 7).map(version => version.generationEligibleAfter))
            .toEqual([null, null, null, deadline])
          const keep = extend ? ['19:00', '23:00', '23:50'] : ['19:00', '23:00']
          const restore = extend ? ['16:00', '23:20'] : ['16:00']
          if (!early) {
            expect(questions()).toEqual([question])
            expect(current.reservationDecisions).toBeUndefined()
            const pending = new Set<string>()
            reservationQuestions(versions, [...slots.values()], new Map([[session.id, session as Session]]), clock, pending)
            expect(before.scheduleSlots.filter(slot => pending.has(slot.id)).map(slot => [slot.plannedAt, slot.status]))
              .toEqual(keep.map(time => [at(time), 'planned']))
            expect(weekSummary(day, date, clock, 0, deadline, [], pending)).toMatchObject({ started: 1, passed: 2 })
            await edit(clock + 2, { kind: 'resolve', question, action })
          }
          const saved = await reopen(clock + 3, deadline)
          const after = await snapshot()
          expect(await reopen(clock + 4, deadline)).toEqual(saved)
          const again = await snapshot()
          expect(again.scheduleSlots).toEqual(after.scheduleSlots)
          expect(again.scheduleRevisions).toEqual(after.scheduleRevisions)
          expect(after.sessions).toEqual(before.sessions)
          expect(after.scheduleRevisions.slice(3)).toEqual(before.scheduleRevisions.slice(3))
          if (!early) {
            for (const prior of before.scheduleSlots.filter(slot => keep.map(at).includes(slot.plannedAt))) {
              expect(after.scheduleSlots.find(slot => slot.id === prior.id)).toEqual({
                ...prior, status: action === 'restore' ? 'cancelled' : 'missed',
              })
            }
          }
          expect(questions()).toEqual([])
          expect(after.scheduleRevisions.find(item => item.id === current.id)?.reservationDecisions)
            .toEqual([{ originalLocalDate: date, plannedAt: at('16:00'), action }])
          expect(after.scheduleSlots.find(slot => slot.id === target.id)).toEqual({
            ...target, movedFrom: at('22:00'), status: 'cancelled',
            plannedAt: Date.parse(extend ? '2026-12-13T11:00Z' : '2026-12-12T10:00Z'),
            ...(extend ? {} : { supersededAt: at('19:04') }),
          })
          expect(saved.slice(0, 2)).toEqual(history)
          expect(weekSummary(after.scheduleSlots, date, clock, 0, deadline).passedSlots.map(slot => slot.plannedAt))
            .toEqual(['08:00', '14:00', ...(action === 'restore' ? restore : keep)].map(at))
        })
      }
    }

    for (const [delay, first, second, extend] of [
      ['16:30', '23:00', '23:30', false], ['16:01', '22:30', '23:00', false], ['18:59', '22:30', '23:00', true],
    ] as const) {
      for (const early of [false, true]) {
        const choice = early ? 'early' : 'deferred'
        test(`a reserved time reused and moved after recovery until ${delay}: ${choice} ${action}`, async () => {
          const source = makeDay()
          const { db, versions, slots, current, questions, reopen, clock, session } = source
          Object.assign(db.sessions, { where: () => ({ equals: () => ({
            filter: (matches: (row: typeof session) => boolean) => ({ first: async () => [session].find(matches) }),
          }) }) })
          const deadline = at(delay)
          await reopen(at('15:59'), deadline)
          const [question] = questions()
          const answer = (time: number) => editSchedule(db, profile, versions.at(-1)!.id,
            { kind: 'resolve', question, action }, time, deadline)
          const revise = (time: string, ...times: string[]) => editSchedule(db, profile, versions.at(-1)!.id, {
            kind: 'revise', timezone: 'UTC', times: times.map(time => ({ weekday: 4, time })),
          }, at(time), deadline)
          if (early) await answer(at('16:00'))
          await revise('16:00', first, second)
          expect([...slots.values()].some(slot => slot.plannedAt === at('23:00'))).toBe(false)
          await revise('16:01', '17:00', '18:00', '19:00')
          await revise('19:00', '20:00', '21:00', '23:00')
          const target = [...slots.values()].find(slot => slot.plannedAt === at('23:00'))!
          await editSchedule(db, profile, versions.at(-1)!.id, {
            kind: 'move', slot: target, date: '2026-12-12', time: '10:00',
          }, at('19:02'), deadline)
          const moved = { ...target, movedFrom: at('23:00'), plannedAt: Date.parse('2026-12-12T10:00Z') }
          expect(slots.get(target.id)).toEqual(moved)
          if (!extend) await checkDeletion(source, action, early, deadline, delay === '16:01')
          if (extend) {
            await revise('21:00', '21:30', '22:00')
            await revise('22:00', '22:30', '23:30')
          }
          const live = delay === '16:30' ? deadline : null
          const day = await reopen(clock, live)
          expect(await reopen(clock + 1, live)).toEqual(day)
          const keep = extend ? ['19:00', '22:00'] : ['19:00']
          const restore = extend ? ['16:00', '21:00', '23:30'] : ['16:00', '21:00']
          if (!early) {
            expect(questions()).toEqual([question])
            expect(current.reservationDecisions).toBeUndefined()
            const pending = new Set<string>()
            reservationQuestions(versions, [...slots.values()], new Map([[session.id, session as Session]]), clock, pending)
            expect(day.filter(slot => pending.has(slot.id)).map(slot => [slot.plannedAt, slot.status]))
              .toEqual(keep.map(time => [at(time), 'planned']))
            expect(weekSummary(day, date, clock, 0, null, [], pending)).toMatchObject({ started: 1, passed: 2 })
            await answer(clock + 2)
          }
          const saved = await reopen(clock + 3, live)
          expect(await reopen(clock + 4, live)).toEqual(saved)
          expect(questions()).toEqual([])
          expect(current.reservationDecisions).toEqual([{ originalLocalDate: date, plannedAt: at('16:00'), action }])
          expect(slots.get(target.id)).toEqual(extend
            ? { ...moved, status: 'cancelled', supersededAt: at('21:00') } : moved)
          expect(weekSummary(saved, date, clock, 0).passedSlots.map(slot => slot.plannedAt))
            .toEqual(['08:00', '14:00', ...(action === 'restore' ? restore : keep)].map(at))
        })
      }
    }

    test('moving a reused time in later revisions preserves the earlier choice: ' + action, async () => {
      for (const early of [false, true]) {
        const { db, versions, slots, current, questions, reopen, clock, session, reservation } = makeDay()
        Object.assign(db.sessions, { where: () => ({ equals: () => ({
          filter: (matches: (row: typeof session) => boolean) => ({ first: async () => [session].find(matches) }),
        }) }) })
        const initial = await reopen(at('15:59'))
        const [question] = questions()
        const answer = (time: number) => editSchedule(db, profile, versions.at(-1)!.id,
          { kind: 'resolve', question, action }, time, null)
        if (early) await answer(at('16:00'))
        for (const [time, first, second] of [
          ['16:00', '18:00', '19:00'], ['19:01', '21:00', '22:00'], ['19:02', '20:00', '21:00'],
        ]) {
          await editSchedule(db, profile, versions.at(-1)!.id, {
            kind: 'revise', timezone: 'UTC', times: [first, second].map(time => ({ weekday: 4, time })),
          }, at(time), null)
        }
        const before = await reopen(at('19:03'))
        const target = before.find(slot => slot.plannedAt === at('21:00'))!
        const dependent = before.find(slot => slot.plannedAt === at('19:00'))
        await editSchedule(db, profile, versions.at(-1)!.id, {
          kind: 'move', slot: target, date: '2026-12-12', time: '10:00',
        }, at('19:03'), null)
        const moved = { ...target, movedFrom: at('21:00'), plannedAt: Date.parse('2026-12-12T10:00Z') }
        expect(questions()).toEqual(early ? [] : [question])
        const day = await reopen(clock)
        expect(day).toEqual(before.map(slot => slot.id === target.id ? moved : slot))
        expect(await reopen(clock + 1)).toEqual(day)
        if (!early) {
          expect(questions()).toEqual([question])
          expect(current.reservationDecisions).toBeUndefined()
          const sessions = new Map([[session.id, session as Session]])
          const pending = new Set<string>()
          reservationQuestions(versions, [...slots.values()], sessions, clock, pending)
          expect(pending).toEqual(new Set([dependent!.id]))
          expect(weekSummary(day, date, clock, 0, null, [], pending)).toMatchObject({ started: 1, passed: 2 })
          // A missing source in an earlier revision still makes the history ambiguous.
          const legacy = versions.map(item => item === reservation ? {
            ...item, weekdays: [...item.weekdays, 4], localTime: [...item.localTime, '21:00'],
          } : item)
          expect(reservationQuestions(legacy, [...slots.values()], sessions, clock)).toEqual([])
          await answer(clock + 2)
        }
        const saved = await reopen(clock + 3)
        expect(await reopen(clock + 4)).toEqual(saved)
        expect(questions()).toEqual([])
        expect(current.reservationDecisions).toEqual([{ originalLocalDate: date, plannedAt: at('16:00'), action }])
        expect(saved.slice(0, 2)).toEqual(initial)
        expect(slots.get(target.id)).toEqual(moved)
        if (dependent) expect(slots.get(dependent.id)).toEqual({
          ...dependent, status: action === 'keep' ? 'missed' : 'cancelled',
        })
        expect(weekSummary(saved, date, clock, 0).passedSlots.map(slot => slot.plannedAt))
          .toEqual(['08:00', '14:00', action === 'keep' ? '19:00' : '16:00'].map(at))
      }
    })

    test('replays alternating starts across five edits with an early or deferred ' + action, async () => {
      for (const early of [true, false]) {
        const { db, versions, slots, current, questions, reopen, clock, session } = makeDay()
        const answer = (time: number) => editSchedule(db, profile, versions.at(-1)!.id,
          { kind: 'resolve', question: questions()[0], action }, time, null)
        const initial = await reopen(at('15:59'))
        const question = questions()[0]
        if (early) await answer(at('16:00'))
        for (const [time, first, second] of [
          ['16:00', '18:00', '19:00'], ['19:00', '21:00', '22:00'], ['22:00', '23:00', '23:30'],
          ['23:30', '23:40', '23:50'], ['23:50', '23:55', '23:59'],
        ]) {
          await editSchedule(db, profile, versions.at(-1)!.id, {
            kind: 'revise', timezone: 'UTC', times: [first, second].map(time => ({ weekday: 4, time })),
          }, at(time), null)
        }
        const day = await reopen(clock)
        expect(await reopen(clock + 1)).toEqual(day)
        expect(day.slice(0, 2)).toEqual(initial)
        if (!early) {
          expect(questions()).toEqual([question])
          const pending = new Set<string>()
          reservationQuestions(versions, [...slots.values()], new Map([[session.id, session as Session]]), clock, pending)
          expect(day.filter(slot => pending.has(slot.id)).map(slot => [slot.plannedAt, slot.status]))
            .toEqual(['19:00', '23:30', '23:59'].map(time => [at(time), 'planned']))
          expect(weekSummary(day, date, clock, 0, null, [], pending)).toMatchObject({ started: 1, passed: 2 })
          await answer(clock + 2)
        }
        const saved = await reopen(clock + 3)
        expect(await reopen(clock + 4)).toEqual(saved)
        expect(questions()).toEqual([])
        expect(current.reservationDecisions).toEqual([{ originalLocalDate: date, plannedAt: at('16:00'), action }])
        const active = saved.filter(slot => slot.status !== 'cancelled')
        expect(active.slice(0, 2)).toEqual(initial)
        const expected = action === 'restore' ? ['16:00', '22:00', '23:50'] : ['19:00', '23:30', '23:59']
        expect(active.slice(2).map(slot => [slot.plannedAt, slot.status])).toEqual(expected.map(time => [at(time), 'missed']))
        expect(weekSummary(saved, date, clock, 0)).toMatchObject({ started: 1, passed: 5 })
      }
    })
  }
}
