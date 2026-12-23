// J4 - A toast that shows while a dialog is open. A modal dialog makes the rest of the
// page inert, so a toast drawn in the page would be visible but dead: its Undo could not
// be clicked or reached with Tab, and a click on it would land on the dialog's backdrop.
// The toast stack moves into the open dialog, so it stays usable.
import { test, expect } from '../fixtures.js'
import { open } from '../lib/ui.js'

const toasts = (page) => page.locator('[data-toast-stack]')

/** What is on top at the middle of this element: the element itself or one of its own, and the dialog's name if the dialog is what answers. */
async function hitAt(locator) {
  return locator.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
    return { ownsPoint: el.contains(hit), hit: hit ? hit.tagName.toLowerCase() : null }
  })
}

// Beside the list on a wide window, over it on a narrow one.
const openFirstPerson = (page) => page.getByRole('list', { name: 'People' }).getByRole('button').first().click()

test.describe('J4 toast over a dialog', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  // An Undo toast from Check outlives the screen: the provider is above the router.
  // Walk to People and open its confirm dialog (a native modal) with the toast on screen.
  async function undoToastUnderConfirm(page) {
    await open(page, '/check')
    // The page's keys work once the first card has focus.
    await expect(page.getByRole('group', { name: /^Payment to / })).toBeFocused()
    await page.keyboard.press('s')
    const undo = toasts(page).getByRole('button', { name: 'Undo' })
    await expect(undo).toBeVisible()
    await open(page, '/people')
    await openFirstPerson(page)
    await page.getByRole('button', { name: /^Delete / }).first().click()
    const dialog = page.getByRole('dialog', { name: 'Delete person?' })
    await expect(dialog).toBeVisible()
    return { undo, dialog }
  }

  test('Undo on a toast under a dialog can be clicked, and the dialog stays open', async ({ page }) => {
    const undone = []
    page.on('request', (r) => { if (r.method() === 'POST' && /review-queue\/undo$/.test(r.url())) undone.push(r.url()) })
    const { undo, dialog } = await undoToastUnderConfirm(page)
    // The toast moved into the dialog and is what answers a click on it.
    await expect(dialog.locator('[data-toast-stack]')).toHaveCount(1)
    expect((await hitAt(undo)).ownsPoint).toBe(true)

    await undo.click()
    await expect.poll(() => undone.length).toBe(1)
    await expect(undo).toHaveCount(0)
    await expect(dialog).toBeVisible()

    // Closing the dialogs hands the stack back to the page: below 1024px the person is one too.
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    if (page.viewportSize().width < 1024) await page.keyboard.press('Escape')
    await expect(page.locator('body > [data-toast-stack]')).toHaveCount(1)
  })

  test('Tab reaches the buttons of a toast under a dialog', async ({ page }) => {
    const { dialog } = await undoToastUnderConfirm(page)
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
