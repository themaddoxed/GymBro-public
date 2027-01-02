import { execFileSync, spawn } from 'node:child_process'
import { test } from 'node:test'

const options = { cwd: new URL('../', import.meta.url), stdio: 'inherit' }

function run(script) {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', script], options)
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0 && !signal) resolve()
      else reject(new Error(`npm run ${script} failed (${signal ?? code})`))
    })
  })
}

test('application installs, builds and passes route checks', async () => {
  if (process.env.GITHUB_ACTIONS === 'true') {
    execFileSync('npm', ['ci', '--no-audit', '--no-fund'], options)
  }

  // Vitest runs against src. Only test:e2e builds and serves dist.
  const results = await Promise.allSettled([run('test'), run('test:e2e')])
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
  if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join(', '))
})
