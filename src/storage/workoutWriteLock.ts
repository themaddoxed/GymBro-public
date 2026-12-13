const prefix = 'gymbro:workout-writer:'

type Grant = { token: string; ready: boolean; release: () => void; released: Promise<unknown> }
const grants = new Map<string, Grant>()
const reloadTokens = new Map<string, string>()

// A fresh navigation can inherit sessionStorage from its opener. Only a reload
// can restore a grant, and the repository checks its token against IndexedDB.
if (typeof window !== 'undefined') {
  try {
    const { navigation } = window as Window & { navigation?: { activation?: NavigationActivation } }
    const timing = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
    const navigationType = navigation?.activation?.navigationType ?? timing?.type
    for (let index = sessionStorage.length - 1; index >= 0; index--) {
      const key = sessionStorage.key(index)
      if (!key?.startsWith(prefix)) continue
      const token = sessionStorage.getItem(key)
      if (navigationType === 'reload' && token) reloadTokens.set(key, token)
      sessionStorage.removeItem(key)
    }
  } catch {
    // Explicit takeover remains available when sessionStorage is blocked.
  }
}

export function workoutLockName(database: string, profileId: string) {
  return `${prefix}${JSON.stringify([database, profileId])}`
}

export function currentWorkoutToken(name: string) {
  const grant = grants.get(name)
  return grant?.ready ? grant.token : undefined
}

export function takeReloadToken(name: string) {
  const token = reloadTokens.get(name)
  reloadTokens.delete(name)
  return token
}

export function releaseWorkoutLock(name: string, token: string) {
  const grant = grants.get(name)
  if (grant?.token !== token) return
  grants.delete(name)
  grant.release()
  return grant.released
}

export async function workoutLockAvailable(name: string) {
  if (currentWorkoutToken(name)) return true
  if (typeof navigator === 'undefined' || !navigator.locks) return false
  const { held } = await navigator.locks.query()
  return !held?.some((lock) => lock.name === name)
}

export function acquireWorkoutLock(name: string, install: (token: string) => Promise<boolean>) {
  const current = currentWorkoutToken(name)
  if (current) return Promise.resolve(current)
  return new Promise<string | undefined>((resolve, reject) => {
    // The browser holds the lock while the document is hidden and releases it
    // when the document is destroyed, including after a renderer crash.
    const released: Promise<unknown> = navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return
      const token = crypto.randomUUID()
      let release!: () => void
      const held = new Promise<void>((complete) => { release = complete })
      const grant: Grant = { token, ready: false, release, released }
      grants.set(name, grant)
      const onPageHide = () => {
        reloadTokens.clear()
        releaseWorkoutLock(name, token)
      }
      window.addEventListener('pagehide', onPageHide, { once: true })
      try {
        if (!await install(token) || grants.get(name) !== grant) return
        grant.ready = true
        try {
          sessionStorage.setItem(name, token)
        } catch {
          // The grant still works for the life of this document.
        }
        resolve(token)
        await held
      } finally {
        window.removeEventListener('pagehide', onPageHide)
        releaseWorkoutLock(name, token)
      }
    })
    // Wait for the browser to release a failed grant before allowing a retry.
    void released.then(() => resolve(undefined), reject)
  })
}
