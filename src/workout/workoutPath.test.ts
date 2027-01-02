import { expect, test } from 'vitest'
import { workoutId, workoutPath } from './workoutPath'

test.each([
  'part', 'part#2', 'part?2', 'part/2', 'part%2F2', 'part%252F2', '%', '%ZZ',
  '.', '..', '"."', 'id', 'id/..', 'a\\b', ' сессия 🏋️ ', '\ud800', '\udfff', '\u0000',
])('round trips the exact workout ID %j through a browser URL', async id => {
  const url = new URL(await workoutPath(id), 'https://gymbro.test')
  expect(url.pathname).toBe('/workouts/id/selected')
  expect(url.hash).toBe('#' + encodeURIComponent(JSON.stringify(id)))
  expect(url.search).toBe('')
  expect(await workoutId(url.pathname, url.hash)).toBe(id)
})

test('keeps existing links and decodes each escape only once', async () => {
  expect(await workoutId('/workouts/session-1')).toBe('session-1')
  expect(await workoutId('/workouts/part%232')).toBe('part#2')
  expect(await workoutId('/workouts/part%252F2')).toBe('part%2F2')
  expect(await workoutId('/workouts/a%2Fb/')).toBe('a/b')
  expect(await workoutId('/workouts/a%252Fb')).toBe('a%2Fb')
})

test.each(['part%', '%FF', 'part%2', 'part/2', 'id/null', 'id/1', 'id/%22', '%20'])(
  'rejects malformed or ambiguous workout path %s', async part => {
    expect(await workoutId('/workouts/' + part)).toBeUndefined()
  },
)

test('keeps long IDs out of requests and oversized strings out of browser URLs', async () => {
  for (const id of ['#'.repeat(6000), 'x'.repeat(100_001)]) {
    const to = await workoutPath(id)
    const url = new URL(to, 'https://gymbro.test')
    expect(url.pathname).toBe('/workouts/id/selected')
    expect(await workoutId(url.pathname, url.hash, async () => [id])).toBe(id)
    expect(await workoutId(url.pathname)).toBeUndefined()
    expect(await workoutId(url.pathname, '#%FF', async () => [id])).toBeUndefined()
  }
})

test('keeps both sides of the old segment limit private and bounds large fragments', async () => {
  for (const id of ['a'.repeat(1024), '#'.repeat(341) + 'a']) {
    expect(await workoutId('/workouts/' + encodeURIComponent(id))).toBe(id)
    for (const value of [id, id + 'a']) {
      expect(await workoutPath(value)).toBe('/workouts/id/selected#' + encodeURIComponent(JSON.stringify(value)))
    }
  }
  const boundary = '\uD800'.repeat(100_000)
  const url = new URL(await workoutPath(boundary), 'https://gymbro.test')
  expect(await workoutId(url.pathname, url.hash)).toBe(boundary)
  for (const id of [boundary + 'x', 'a'.repeat(10 * 1024 * 1024)]) {
    const link = new URL(await workoutPath(id), 'https://gymbro.test')
    expect(link.hash).toMatch(/^#sha256-[a-f0-9]{64}$/)
    expect(await workoutId(link.pathname, link.hash, async () => [id])).toBe(id)
  }
})

test('long links identify one exact local string independent of order', async () => {
  const ids = ['\ud800', '\udfff', '\ufffd', '🏋️'].map(end => 'x'.repeat(100_000) + end)
  for (const id of ids) {
    const { pathname, hash } = new URL(await workoutPath(id), 'https://gymbro.test')
    expect(await workoutId(pathname, hash, async () => ids)).toBe(id)
    expect(await workoutId(pathname, hash, async () => [...ids].reverse())).toBe(id)
    expect(await workoutId(pathname, hash, async () => ids.filter(other => other !== id))).toBeUndefined()
    expect(await workoutId(pathname, hash, async () => [...ids, id])).toBeUndefined()
    expect(await workoutId(pathname, hash + '0', async () => ids)).toBeUndefined()
  }
})
