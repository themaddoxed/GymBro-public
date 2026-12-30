import { expect, test } from 'vitest'
import { weekSummary } from '../workout/schedule'
import type { Profile, Session } from './workoutRepository'
import type { uncertainDay } from './scheduleReservations.test'
import { editSchedule, reservationQuestions } from './scheduleStore'

export function testEditChain(
  makeDay: typeof uncertainDay, profile: Profile, date: string, at: (time: string) => number,
) {
  for (const action of ['keep', 'restore'] as const) {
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
