import type { ScheduleSlot } from './schedule'
import { localClock, scheduleFormatter, toInstant } from './stageA'

function utc(instant: number) {
  return new Date(instant).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z'
}

export function calendarFile(
  slots: readonly Pick<ScheduleSlot, 'id' | 'plannedAt' | 'status'>[], timezone: string, now: number, appUrl: string,
) {
  const formatter = scheduleFormatter(timezone)
  const end = toInstant(formatter, localClock(formatter, now) + 56 * 86_400_000) + now % 1000
  const upcoming = slots.filter(slot =>
    slot.status !== 'cancelled' && slot.plannedAt >= now && slot.plannedAt < end,
  ).sort((a, b) => a.plannedAt - b.plannedAt)
  if (!upcoming.length) return null

  // All fields are ASCII, including the serialized origin and encoded slot identifier.
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//GymBro//Training Calendar//RU']
  for (const slot of upcoming) {
    lines.push(
      'BEGIN:VEVENT',
      'UID:' + encodeURIComponent(slot.id) + '@gymbro',
      'DTSTAMP:' + utc(now),
      'DTSTART:' + utc(slot.plannedAt),
      'DTEND:' + utc(slot.plannedAt + 25 * 60_000),
      'SUMMARY:GymBro',
      'URL:' + appUrl,
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT10M',
      'DESCRIPTION:GymBro',
      'END:VALARM',
      'END:VEVENT',
    )
  }
  lines.push('END:VCALENDAR', '')
  return lines.map(line => line.replace(/(.{74})(?=.)/g, '$1\r\n ')).join('\r\n')
}

export function downloadCalendar(slots: ScheduleSlot[], timezone: string, now: number) {
  const content = calendarFile(slots, timezone, now, new URL('/', window.location.href).href)
  if (!content) return false
  const link = document.createElement('a')
  link.download = 'gymbro.ics'
  link.href = URL.createObjectURL(new Blob([content], { type: 'text/calendar;charset=utf-8' }))
  try {
    link.click()
    return true
  } finally {
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
  }
}
