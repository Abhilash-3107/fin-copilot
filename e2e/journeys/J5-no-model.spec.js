// J5 - No model connected. With both providers off, rows the rules cannot
// sort must still reach the user, and no screen may say "all done" while rows
// are unsorted or before anything has been uploaded.
import { test, expect } from '../fixtures.js'
import { open, openSettingsView } from '../lib/ui.js'
import { sortedByServer, uploadFixture } from '../lib/statement.js'

test.use({ modelMode: 'none' })

async function openTeachMe(page) {
  await open(page, '/check')
  await expect(page.getByText('Getting your payments to sort')).toBeHidden()
}

test.describe('J5 no model connected', () => {
  test("a fresh install's Check does not say all done before anything is uploaded", async ({ page }) => {
    await openTeachMe(page)
    await expect(page.getByText(/all done|all caught up/i)).toHaveCount(0)
  })

  test('Settings says plainly that sorting uses your rules and remembered payees only', async ({ page }) => {
    await openSettingsView(page, 'Categorising')
    await expect(page.getByRole('status').filter({ hasText: /^Only your rules/ })).toContainText('rules and remembered payees')
  })

  test('Update now is disabled, with the reason, when matching is off', async ({ page, app }) => {
    await app.loadDemo()
    const { unavailable, ready, total } = await app.api.get('/embeddings/coverage')
    expect(unavailable).toContain('turned off')
    expect(ready, 'transactions ready to match with matching off').toBeLessThan(total)
    await openSettingsView(page, 'Categorising')
    await page.getByRole('button', { name: 'Advanced' }).click()
    const update = page.getByRole('button', { name: 'Update now' })
    await expect(update).toBeDisabled()
    await expect(page.getByText(/Matching similar transactions is turned off/)).toBeVisible()
    // And the server agrees: it refuses with that reason instead of failing.
    const refused = await fetch(`${app.url}/api/embeddings/generate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    expect(refused.status).toBe(409)
  })

  test.describe('after a statement is sorted without a model', () => {
    let unsorted
    test.beforeEach(async ({ app }) => {
      const statement = await uploadFixture(app.api)
      const result = await sortedByServer(app.api, statement.id)
      expect(result.ai_active, 'the model must be off for this journey').toBe(false)
      unsorted = await app.api.get('/transactions?unannotated=true')
      expect(unsorted.length, 'rows the rules could not sort').toBeGreaterThan(0)
    })

    test('rows that got no category appear in Check', async ({ page }) => {
      await openTeachMe(page)
      const progress = page.getByRole('progressbar', { name: 'Check progress' })
      await expect(progress, 'Check should show a queue').toBeVisible({ timeout: 3000 })
      const total = Number(await progress.getAttribute('aria-valuemax'))
      expect(total).toBeGreaterThanOrEqual(unsorted.length)
    })

    test('Check does not say all done while rows are unsorted', async ({ page }) => {
      await openTeachMe(page)
      await expect(page.getByText(/all done|all caught up/i)).toHaveCount(0)
    })
  })
})
