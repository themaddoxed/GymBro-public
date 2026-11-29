import { execFileSync } from 'node:child_process'
import { test } from 'node:test'

const cwd = new URL('../', import.meta.url)

function npm(...args) {
  execFileSync('npm', args, { cwd, stdio: 'inherit' })
}

test('application installs, builds and passes route checks', () => {
  if (process.env.GITHUB_ACTIONS === 'true') {
    npm('ci', '--no-audit', '--no-fund')
  }

  npm('run', 'test')
  npm('run', 'test:e2e')
})
