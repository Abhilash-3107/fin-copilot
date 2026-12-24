// J4 - A toast that shows while a dialog is open. A modal dialog makes the rest of the
// page inert, so a toast drawn in the page would be visible but dead: its Undo could not
// be clicked or reached with Tab, and a click on it would land on the dialog's backdrop.
// The toast stack moves into the open dialog, so it stays usable.
import { test, expect } from '../fixtures.js'
import { fewWaiting, open } from '../lib/ui.js'

const toasts = (page) => page.locator('[data-toast-stack]')

/** What is on top at the middle of this element: the element itself or one of its own, and the dialog's name if the dialog is what answers. */
async function hitAt(locator) {
  return locator.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
    return { ownsPoint: el.contains(hit), hit: hit ? hit.tagName.toLowerCase() : null }
  })
}

test.describe('J4 toast over a dialog', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  // Set a card aside in Check and open a sheet (a native modal) with the Undo toast on screen.
  // A dialog that asks a question, and leaving Check, clear the toast; a sheet does not.
  async function undoToastUnderDialog(page, app) {
    await fewWaiting(app)
    await open(page, '/check')
    // The page's keys work once the first card has focus.
    await expect(page.getByRole('group', { name: /^Payment to / })).toBeFocused()
    await page.keyboard.press('s')
    const undo = toasts(page).getByRole('button', { name: 'Undo' })
    await expect(undo).toBeVisible()
    await page.keyboard.press('?')
    const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
    await expect(dialog).toBeVisible()
    return { undo, dialog }
  }

  test('Undo on a toast under a dialog can be clicked, and the dialog stays open', async ({ page, app }) => {
    const undone = []
    page.on('request', (r) => { if (r.method() === 'POST' && /changes\/[^/]+\/undo$/.test(r.url())) undone.push(r.url()) })
    const { undo, dialog } = await undoToastUnderDialog(page, app)
    // The toast moved into the dialog and is what answers a click on it.
    await expect(dialog.locator('[data-toast-stack]')).toHaveCount(1)
    expect((await hitAt(undo)).ownsPoint).toBe(true)

    await undo.click()
    await expect.poll(() => undone.length).toBe(1)
    await expect(undo).toHaveCount(0)
    await expect(dialog).toBeVisible()

    // Closing the dialog hands the stack back to the page.
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('body > [data-toast-stack]')).toHaveCount(1)
  })

  test('Tab reaches the buttons of a toast under a dialog', async ({ page, app }) => {
    const { dialog } = await undoToastUnderDialog(page, app)
    const seen = new Set()
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab')
      seen.add(await page.evaluate(() => {
        const el = document.activeElement
        return `${el.closest('dialog') ? 'in' : 'OUT'}:${el.getAttribute('aria-label') || el.textContent.trim().slice(0, 20)}`
      }))
    }
    expect([...seen]).toEqual(expect.arrayContaining(['in:Undo', 'in:Dismiss notification']))
    expect([...seen].filter((s) => s.startsWith('OUT'))).toEqual([])
    await expect(dialog).toBeVisible()
  })

  test('an error raised while a confirm dialog is open can be dismissed with the mouse', async ({ page, app, tolerate }) => {
    const person = await app.api.post('/people', { name: 'Toast Test', upi: 'toast.test@upi', relationship: 'friend' })
    tolerate(new RegExp(`/api/people/${person.id}$`), 500)
    await page.route(new RegExp(`/api/people/${person.id}$`), (route) =>
      route.request().method() === 'DELETE'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'down for the test' }) })
        : route.fallback(),
    )
    await open(page, '/people')
    await page.getByRole('button', { name: 'Open Toast Test' }).click()
    await page.getByRole('button', { name: 'Delete Toast Test' }).click()
    const dialog = page.getByRole('dialog', { name: 'Delete person?' })
    await dialog.getByRole('button', { name: 'Delete' }).click()

    const alert = dialog.getByRole('alert').filter({ hasText: /Couldn't delete/ })
    await expect(alert).toBeVisible()
    const dismiss = alert.getByRole('button', { name: 'Dismiss notification' })
    expect((await hitAt(dismiss)).ownsPoint).toBe(true)
    await dismiss.click()
    await expect(alert).toHaveCount(0)
    await expect(dialog).toBeVisible()
  })
})

// A request from an assistant waits in a card at the foot of the screen. The page and the
// toast stack both leave room for it, so it covers neither.
test.describe('J4 toast and the waiting card', () => {
  test('neither the page nor a toast goes under the card', async ({ page, app }) => {
    await app.loadDemo()
    await fewWaiting(app)
    await page.route('**/api/changes/waiting', (route) => route.fulfill({
      json: [{ id: 'w1', actor: 'Codex', summary: 'Added a person', request: 'Add a person', count: 0 }],
    }))
    await open(page, '/check')
    const card = page.getByRole('region', { name: 'Waiting for your approval' })
    await expect(card).toBeVisible()
    await expect(page.getByRole('group', { name: /^Payment to / })).toBeFocused()
    await page.keyboard.press('s')
    const toast = toasts(page).getByRole('button', { name: 'Undo' })
    await expect(toast).toBeVisible()

    // Above it, or beside it where the window is wide enough for both.
    const over = await card.boundingBox()
    await expect.poll(async () => {
      // Its last button is the toast's right-hand end.
      const box = await toasts(page).getByRole('button').last().boundingBox()
      return box.y + box.height <= over.y || box.x + box.width <= over.x
    }).toBe(true)
    const usable = await page.getByRole('main').evaluate(
      (el) => el.getBoundingClientRect().bottom - parseFloat(getComputedStyle(el).paddingBottom))
    expect(usable).toBeLessThanOrEqual(over.y)
  })
})
