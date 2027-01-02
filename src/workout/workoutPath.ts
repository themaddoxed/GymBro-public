const specialPath = '/workouts/id/selected'
const fragmentLimit = 100_000

async function longHash(id: string) {
  // JSON escapes unpaired surrogates before UTF-8 conversion, keeping them
  // distinct from each other and from a literal replacement character.
  const bytes = new TextEncoder().encode(JSON.stringify(id))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return '#sha256-' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function workoutPath(id: string) {
  // Keep every ID out of request URLs and referrers. Bound large fragments.
  if (id.length > fragmentLimit) return specialPath + await longHash(id)
  return specialPath + '#' + encodeURIComponent(JSON.stringify(id))
}

export async function workoutId(pathname: string, hash = '', sessionIds?: () => Promise<string[]>) {
  if (pathname === specialPath && /^#sha256-[a-f0-9]{64}$/.test(hash) && sessionIds) {
    let match: string | undefined
    for (const id of await sessionIds()) {
      if (id.length <= fragmentLimit || await longHash(id) !== hash) continue
      if (match !== undefined) return undefined
      match = id
    }
    return match
  }
  try {
    if (pathname === specialPath) {
      const id: unknown = JSON.parse(decodeURIComponent(hash.slice(1)))
      return typeof id === 'string' && id.trim() ? id : undefined
    }
    // Read the original segment once. Router params can merge literal "%2F" and "/".
    const match = /^\/workouts\/([^/]+)\/*$/i.exec(pathname)
    if (!match) return undefined
    const id = decodeURIComponent(match[1])
    return id.trim() ? id : undefined
  } catch {
    return undefined
  }
}
