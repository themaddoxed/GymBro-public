import { expect, test } from '@playwright/test'

const sections = [
  { path: '/', title: 'Сегодня' },
  { path: '/progress', title: 'Прогресс' },
  { path: '/exercises', title: 'Упражнения' },
]

for (const { path, title } of sections) {
  test(`opens ${path} directly from the production build`, async ({ page }) => {
    const response = await page.goto(path)
    expect(response?.status()).toBe(200)
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible()
    await expect(page.getByRole('link', { name: title })).toHaveAttribute('aria-current', 'page')
  })
}

test('switches sections and restores browser history', async ({ page }) => {
  await page.goto('/')
  const navigation = page.getByRole('navigation', { name: 'Основные разделы' })

  for (const { path, title } of [sections[1], sections[2], sections[0]]) {
    await navigation.getByRole('link', { name: title }).click()
    await expect(page).toHaveURL(path)
    await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible()
    await expect(navigation.locator('[aria-current="page"]')).toHaveText(title)
  }

  await page.goBack()
  await expect(page).toHaveURL('/exercises')
  await expect(page.getByRole('heading', { level: 1, name: 'Упражнения' })).toBeVisible()
})
