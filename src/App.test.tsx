import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { expect, test } from 'vitest'
import { App } from './App'

test.each([
  ['/', 'Сегодня'],
  ['/progress', 'Прогресс'],
  ['/exercises', 'Упражнения'],
])('renders %s and marks the current section', (path, title) => {
  const html = renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  )

  expect(html).toContain(`<h1>${title}</h1>`)
  expect(html).toMatch(new RegExp(`<a [^>]*aria-current="page"[^>]*>${title}</a>`))
  expect(html.match(/aria-current="page"/g)).toHaveLength(1)
})
