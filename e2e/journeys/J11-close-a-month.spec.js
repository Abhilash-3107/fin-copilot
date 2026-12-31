// J11 - Close a month. The last full month of the demo gets its one missing category from the
// month page's own line, is closed with best guesses still open, read on its summary, found locked in the payment drawer, reopened (the
// event is listed) and closed again. Expected values come from the screen or the API.
import { test, expect } from '../fixtures.js'
import { figureNear, firstRupees, open, skipToPayment, waitForRows } from '../lib/ui.js'
import { printed } from '../lib/pdf.js'
import { sortedByServer, uploadFixture } from '../lib/statement.js'

const MONTH = '2026-10'
const NAME = 'October'

/** Leave one debit of the month with no category, so there is something to sort; return it. */
async function leaveOneUnsorted(app) {
  const rows = await app.api.get(`/transactions?month=${MONTH}&include=annotation&limit=1000`)
  const row = rows.find((t) => t.debit_credit === 'debit' && t.annotation_id && !['Self Transfers', 'Transfers', 'Investments'].includes(t.category))
  expect(row, 'a sorted debit in the last full month').toBeDefined()
  await app.api.patch(`/annotations/${row.annotation_id}`, { category: 'Uncategorized' })
  return row
}

const closeButtons = (page) => page.getByRole('button', { name: `Close ${NAME}`, exact: true })

async function closeFromTheFoot(page) {
  await closeButtons(page).click()
  const dialog = page.getByRole('dialog', { name: `Close ${NAME}?` })
  await expect(dialog).toContainText('locks its figures')
  await expect(dialog).toContainText('Renames and notes still work')
  await expect(dialog).toContainText('reopen it any time')
  await dialog.getByRole('button', { name: `Close ${NAME}`, exact: true }).click()
  await expect(page.getByText(`${NAME} is closed. Reopen it from the menu`)).toBeVisible()
  // The toast of an earlier close can still be up, so the page itself says when this one landed.
  await expect(page.getByRole('heading', { level: 1, name: /Closed/ })).toBeVisible()
}

async function reopenFromTheMenu(page) {
  await page.getByRole('button', { name: `Actions for ${NAME}` }).click()
  await page.getByRole('menuitem', { name: `Reopen ${NAME}` }).click()
  const dialog = page.getByRole('dialog', { name: `Reopen ${NAME}?` })
  await expect(dialog).toContainText('deletes its saved summary')
  await dialog.getByRole('button', { name: `Reopen ${NAME}`, exact: true }).click()
  await expect(page.getByText(`${NAME} is open again.`)).toBeVisible()
}

test.describe('J11 close a month', () => {
  test.beforeEach(async ({ app }, testInfo) => {
    // The one about open guesses brings its own statement, so it starts with an empty ledger.
    if (!testInfo.title.startsWith('best guesses')) await app.loadDemo()
  })

  test('sort what is left, close, read the summary, find it locked, reopen, close again', async ({ page, app }) => {
    const unsorted = await leaveOneUnsorted(app)

    // One line says what stops the close, with the way to deal with it; there is no button yet.
    await open(page, `/month/${MONTH}`)
    await expect(page.getByText(`${NAME} can close once 1 transaction has a category.`)).toBeVisible()
    await expect(closeButtons(page)).toHaveCount(0)

    await page.getByRole('link', { name: 'Categorise it', exact: true }).click()
    await expect(page).toHaveURL(/#\/check/)
    const who = new RegExp(unsorted.payee ?? unsorted.raw_description, 'i')
    await skipToPayment(page, who)
    const another = page.getByRole('combobox', { name: /^(Another|Choose a) category$/ })
    // A card with a suggestion keeps the list of categories behind Change.
    if (!(await another.isVisible())) await page.getByRole('group', { name: who }).getByRole('button', { name: 'Change', exact: true }).click()
    await another.click()
    await another.fill('shop')
    // On a card with nothing to suggest, choosing is the answer.
    const atOnce = (await another.getAttribute('aria-label')) === 'Choose a category'
    await page.getByRole('listbox').getByRole('option').first().click()
    if (!atOnce) await page.getByRole('button', { name: /^(Yes,|Save as) / }).click()
    await expect.poll(async () => (await app.api.get(`/months/${MONTH}`)).checklist.uncategorised.count).toBe(0)

    // Ready to close: one quiet line, at the foot of the month.
    await open(page, `/month/${MONTH}`)
    await expect(page.getByText(/can close once/)).toHaveCount(0)
    await expect(closeButtons(page)).toBeEnabled()
    const keptBefore = await figureNear(page, 'Left')

    await closeFromTheFoot(page)

    // The closed month: marked, the same Kept, what was learned, the way to the summary, no primary action.
    await expect(page.getByRole('heading', { level: 1, name: /October.*Closed \d+ \w+/ })).toBeVisible()
    expect(await figureNear(page, 'Left')).toBe(keptBefore)
    await expect(page.getByText('Payees remembered this month')).toHaveCount(0)
    await expect(page.getByText(/(\d+ payees will be categorised on their own|1 payee will be categorised on its own) from now on\.|No new payee to remember this month\./)).toBeVisible()
    await expect(closeButtons(page)).toHaveCount(0)
    // The month's name opens the year: all of it on screen, October marked closed, and another month one press away.
    await page.getByRole('button', { name: 'October', exact: true }).click()
    const calendar = page.getByRole('dialog', { name: 'Choose a month' })
    await expect(calendar).toBeInViewport({ ratio: 1 })
    await expect(calendar.getByRole('button', { name: 'October 2026, closed' })).toBeFocused()
    await calendar.getByRole('button', { name: 'September 2026' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'September', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Go to October 2026' }).click()
    await expect(page.getByRole('heading', { level: 1, name: /October.*Closed/ })).toBeVisible()
    const state = await app.api.get(`/months/${MONTH}`)
    expect(state.state).toBe('closed')
    // Left as shown: what remains of the other three, each rounded.
    const left = (v) => Math.round(v.money_in) - Math.round(v.money_out) - Math.round(v.invested)
    expect(left(state.summary.figures.verdict)).toBe(keptBefore)
    // The saved page and the live figures say the same: all four strip figures and the breakdown total.
    const live = await app.api.get(`/insights?month=${MONTH}`)
    for (const [label, key] of [['Left', 'kept'], ['Came in', 'money_in'], ['Spent', 'money_out'], ['Saved', 'invested']]) {
      expect(await figureNear(page, label), `${label} on the closed page`).toBe(key === 'kept' ? left(live.verdict) : Math.round(live.verdict[key]))
    }
    expect(Math.round(state.summary.figures.breakdown.total)).toBe(Math.round(live.verdict.money_out))

    // The summary shows the same Left as the page, and says when it closed.
    await page.getByRole('link', { name: 'Summary', exact: true }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'October 2026 summary' })).toBeVisible()
    expect(await figureNear(page, 'Left')).toBe(keptBefore)
    // The app stamps a close with the real clock, not the day the journeys run on, so any year will do.
    await expect(page.getByText(/^Closed\s\d+\s\w+\s\d{4}/).first()).toBeVisible()
    await expect(page.getByRole('region', { name: 'History' })).toContainText(/^History\s*Closed\s\d+\s\w+\s\d{4}/)

    // Statements marks the closed month.
    await open(page, '/statements')
    const months = page.getByRole('region', { name: 'Months you have added' })
    await expect(months.getByRole('button', { name: /^October/ })).toContainText('Closed')
    await expect(months.getByRole('button', { name: /^November(?! \d{4})/ })).not.toContainText('Closed')

    // A payment of the closed month cannot change category in the drawer, and the server agrees.
    await open(page, `/transactions?month=${MONTH}`)
    await waitForRows(page)
    await page.getByRole('row', { name: new RegExp(unsorted.payee ?? unsorted.raw_description) }).first().click()
    const drawer = page.getByRole('dialog')
    await expect(drawer.getByText('October is closed. Reopen it to change this.')).toBeVisible()
    await expect(drawer.getByRole('combobox', { name: 'Category', exact: true })).toBeDisabled()
    await expect(drawer.getByRole('button', { name: 'Update' })).toBeDisabled()
    // The name still works: a rename is words, not figures.
    await drawer.getByRole('button', { name: 'Rename' }).click()
    await expect(drawer.getByRole('textbox', { name: 'Name' })).toBeEnabled()
    await page.keyboard.press('Escape')
    const refused = await fetch(`${app.url}/api/annotations/${unsorted.annotation_id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ category: 'Travel' }),
    })
    expect(refused.status).toBe(409)
    expect((await refused.json()).code).toBe('month_closed')

    // Reopen from the menu: logged, and the month is ready again.
    await open(page, `/month/${MONTH}`)
    await reopenFromTheMenu(page)
    await expect(page.getByRole('heading', { level: 1, name: /Closed/ })).toHaveCount(0)
    await expect(closeButtons(page)).toBeEnabled()
    expect((await app.api.get(`/months/${MONTH}`)).events.map((e) => e.event)).toEqual(['close', 'reopen'])
    await open(page, `/month/${MONTH}/summary`)
    await expect(page.getByText('Not closed yet. These are live figures.')).toBeVisible()
    const history = page.getByRole('region', { name: 'History' })
    await expect(history).toContainText(/Closed .* · Reopened /)

    // Close it again: a new snapshot, and the history has all three events.
    await open(page, `/month/${MONTH}`)
    await closeFromTheFoot(page)
    // Left reads the same before and after, so only the title says the close has landed.
    await expect(page.getByRole('heading', { level: 1, name: /October.*Closed \d+ \w+/ })).toBeVisible()
    expect(await figureNear(page, 'Left')).toBe(keptBefore)
    expect((await app.api.get(`/months/${MONTH}`)).events.map((e) => e.event)).toEqual(['close', 'reopen', 'close'])
    await open(page, `/month/${MONTH}/summary`)
    await expect(page.getByRole('region', { name: 'History' })).toContainText(/Closed .* · Reopened .* · Closed /)
    expect(firstRupees(await page.getByText('Left', { exact: true }).first().locator('..').innerText())).toBe(keptBefore)
  })

  test('the summary keeps what changed, and closing again writes it anew', async ({ page, app }) => {
    const changes = () => app.api.get(`/months/${MONTH}/changes`)
    const kept = async () => (await app.api.get(`/months/${MONTH}`)).summary.changes
    const lines = [
      /^Possibly paid twice: BigBasket, ₹346\.50 on 12\sOctober/, /^Netflix charged ₹799, was ₹649/,
      /^YouTube Premium now repeats every month, ₹149/, /^Bank fees: ₹234\.82 in 2 charges/,
    ]
    const block = page.getByRole('region', { name: 'Since September' })
    const expectLines = async (expected) => {
      await expect(block.locator(':scope ul > li')).toHaveCount(expected.length)
      for (const [at, line] of expected.entries()) await expect(block.locator(':scope ul > li').nth(at)).toContainText(line)
    }

    await open(page, `/month/${MONTH}`)
    await expectLines(lines)
    const live = await changes()
    await closeFromTheFoot(page)
    expect(await kept()).toEqual(live)
    await expectLines(lines)
    await open(page, `/month/${MONTH}/summary`)
    await expect(block).toContainText(/Possibly paid twice[\s\S]*Netflix charged[\s\S]*YouTube Premium[\s\S]*Bank fees[\s\S]*GST ON DEBIT CARD ANNUAL FEE/)
    // The month with every kind of finding still prints on one sheet.
    expect((await printed(page)).sheets, 'sheets of the closed summary').toBe(1)

    // Open again, one of the two BigBasket payments turns out to be a move between own accounts.
    await open(page, `/month/${MONTH}`)
    await reopenFromTheMenu(page)
    const [{ payments }] = live.paid_twice
    const rows = await app.api.get(`/transactions?month=${MONTH}&include=annotation&limit=1000`)
    await app.api.patch(`/annotations/${rows.find((t) => t.id === payments[1].id).annotation_id}`, { category: 'Self Transfers' })
    await open(page, `/month/${MONTH}`)
    await expectLines(lines.slice(1))
    await closeFromTheFoot(page)
    expect((await kept()).paid_twice).toEqual([])
    await open(page, `/month/${MONTH}/summary`)
    await expect(block).toContainText('Netflix charged')
    await expect(block).not.toContainText('Possibly paid')

    // Undoing a reopen from its message brings the kept changes back, with no reload.
    const closedWith = await kept()
    await open(page, `/month/${MONTH}`)
    await reopenFromTheMenu(page)
    await page.getByRole('button', { name: 'Undo', exact: true }).click()
    await expect(page.getByRole('heading', { level: 1, name: /Closed/ })).toBeVisible()
    await expectLines(lines.slice(1))
    expect(await kept()).toEqual(closedWith)
  })

  test('best guesses never block the close: the dialog says how many, and they stay', async ({ page, app }) => {
    const statement = await uploadFixture(app.api)
    await sortedByServer(app.api, statement.id)
    // What no one could categorise gets a category; the best guesses are left open.
    for (const row of await app.api.get(`/transactions?month=${MONTH}&include=annotation&limit=1000`)) {
      if (!row.category || row.category === 'Uncategorized') await app.api.patch(`/annotations/${row.annotation_id}`, { category: 'Shopping' })
    }
    const { checklist } = await app.api.get(`/months/${MONTH}`)
    const guesses = checklist.to_confirm.count
    expect(guesses, 'best guesses still open').toBeGreaterThan(0)

    await open(page, `/month/${MONTH}`)
    await expect(page.getByText(new RegExp(`^${guesses} transactions? (is|are) our best guess$`))).toBeVisible()
    await closeButtons(page).click()
    const dialog = page.getByRole('dialog', { name: `Close ${NAME}?` })
    await expect(dialog).toContainText(new RegExp(`${guesses} transactions? (is|are) still our best guess\\.`))
    await dialog.getByRole('button', { name: `Close ${NAME}`, exact: true }).click()
    await expect(page.getByRole('heading', { level: 1, name: /Closed/ })).toBeVisible()
    const after = await app.api.get(`/months/${MONTH}`)
    expect([after.state, after.checklist.to_confirm.count]).toEqual(['closed', guesses])
  })

  test('the summary prints on one A4 page, for the fullest month of the demo', async ({ page, app }) => {
    // The month with the most rows: the one most likely to spill over.
    const { months } = await app.api.get('/insights')
    let fullest = null
    for (const m of months) {
      const i = await app.api.get(`/insights?month=${m}`)
      const rows = i.categories.length + i.breakdown.extras.length + i.recurring.filter((r) => r.active && r.cadence === 'monthly').length
      if (!fullest || rows > fullest.rows) fullest = { month: m, rows }
    }
    await open(page, `/month/${fullest.month}/summary`)
    await expect(page.getByText('Where it went')).toBeVisible()
    // A dark screen prints on white: no near-black frame round the sheet.
    await page.emulateMedia({ media: 'print', colorScheme: 'dark' })
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('light')
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(255, 255, 255)')
    const pdf = await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true })
    const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length
    expect(pages, `pages in the printed ${fullest.month} summary`).toBe(1)
  })

  test('a month that is not over is not offered for closing', async ({ page }) => {
    await open(page, '/month/2026-11')
    await expect(page.getByRole('region', { name: 'Spent' })).toBeVisible()
    await expect(page.getByRole('button', { name: /^Close / })).toHaveCount(0)
  })
})
