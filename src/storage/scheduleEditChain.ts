import { expect, test } from 'vitest'
import { weekSummary } from '../workout/schedule'
import type { Profile, Session } from './workoutRepository'
import type { uncertainDay } from './scheduleReservations.test'
import { editSchedule, reservationQuestions } from './scheduleStore'

export function testEditChain(
  makeDay: typeof uncertainDay, profile: Profile, date: string, at: (time: string) => number,
) {
  for (const action of ['keep', 'restore'] as const) {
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
