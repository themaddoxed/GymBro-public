import { defineConfig } from '@playwright/test'

const baseURL = 'http://127.0.0.1:4173'

export default defineConfig({
  testDir: './e2e',
  workers: process.env.GITHUB_ACTIONS === 'true' ? 3 : undefined,
  use: {
    baseURL,
    channel: process.env.GITHUB_ACTIONS === 'true' ? 'chrome' : undefined,
    viewport: { width: 360, height: 800 },
  },
  webServer: {
    command: 'npm run preview -- --host 127.0.0.1 --strictPort',
    url: baseURL,
    reuseExistingServer: false,
    timeout: 15_000,
  },
})
