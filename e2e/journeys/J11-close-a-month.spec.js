// J11 - Close a month. The last full month of the demo is sorted from the checklist's own
// doorway, closed, read on its summary, found locked in the payment drawer, reopened (the
// event is listed) and closed again. Expected values come from the screen or the API.
import { test, expect } from '../fixtures.js'
import { figureNear, firstRupees, open, waitForRows } from '../lib/ui.js'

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

async function closeFromTheTitle(page) {
  await closeButtons(page).first().click()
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
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  test('sort what is left, close, read the summary, find it locked, reopen, close again', async ({ page, app }) => {
    const unsorted = await leaveOneUnsorted(app)

    // The checklist says what is left, and Close waits with the reason in words.
    await open(page, `/month/${MONTH}`)
    await expect(page.getByText(/^3 of 4 done: /)).toBeVisible()
    await expect(page.getByText('1 payment has no category')).toBeVisible()
    await expect(closeButtons(page)).toHaveCount(1)
    await expect(closeButtons(page)).toBeDisabled()
    await expect(page.getByText('Sort the 1 payment with no category to close it.')).toBeVisible()

    // The one primary action is to sort it, and the doorway leads to Check.
    await page.getByRole('link', { name: 'Sort 1 payment', exact: true }).click()
    await expect(page).toHaveURL(/#\/check/)
    // The queue sits beside the card from 1280px; below that it is a sheet behind the Queue button.
    await expect(page.getByRole('group', { name: /^Payment (to|from) / })).toBeVisible()
    const aside = page.getByRole('complementary', { name: 'Queue' })
    const queue = (await aside.isVisible()) ? aside : null
    if (!queue) await page.getByRole('button', { name: 'Queue', exact: true }).click()
    const lines = (queue ?? page.getByRole('dialog', { name: /^Queue/ })).getByRole('list', { name: 'Payments in this session' })
    await lines.getByRole('button', { name: new RegExp(unsorted.payee ?? unsorted.raw_description, 'i') }).click()
    await expect(page.getByRole('group', { name: new RegExp(unsorted.payee ?? unsorted.raw_description, 'i') })).toBeVisible()
    await page.getByRole('combobox', { name: 'Another category' }).click()
    await page.getByRole('combobox', { name: 'Another category' }).fill('shop')
    await page.getByRole('option').first().click()
    await page.getByRole('button', { name: /^Confirm/ }).click()
    await expect.poll(async () => (await app.api.get(`/months/${MONTH}`)).checklist.uncategorised.count).toBe(0)

    // Four of four: the month is ready, with one primary action.
    await open(page, `/month/${MONTH}`)
    await expect(page.getByText(/^4 of 4 done: /)).toBeVisible()
    await expect(closeButtons(page)).toHaveCount(1)
    await expect(closeButtons(page)).toBeEnabled()
    await expect(page.getByRole('link', { name: /^Sort \d+/ })).toHaveCount(0)
    const keptBefore = await figureNear(page, 'Kept')

    await closeFromTheTitle(page)

    // The closed month: marked, the same Kept, what was learned, the way to the summary, no primary action.
    await expect(page.getByRole('heading', { level: 1, name: /October 2026.*Closed \d+ \w+/ })).toBeVisible()
    expect(await figureNear(page, 'Kept')).toBe(keptBefore)
    await expect(page.getByText('Payees remembered this month')).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Open the October summary' })).toBeVisible()
    await expect(page.getByText(/(\d+ payees will sort themselves|1 payee will sort itself) from now on\.|No payee needed teaching this month\./)).toBeVisible()
    await expect(closeButtons(page)).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: 'Period' }).locator('option', { hasText: `Oct 2026 (closed)` })).toHaveCount(1)
    const state = await app.api.get(`/months/${MONTH}`)
    expect(state.state).toBe('closed')
    expect(Math.round(state.summary.figures.verdict.kept)).toBe(keptBefore)
    // The saved page and the live figures say the same: all four strip figures and the breakdown total.
    const live = await app.api.get(`/insights?month=${MONTH}`)
    for (const [label, key] of [['Kept', 'kept'], ['Came in', 'money_in'], ['Went out', 'money_out'], ['Invested', 'invested']]) {
      expect(await figureNear(page, label), `${label} on the closed page`).toBe(Math.round(live.verdict[key]))
    }
    expect(Math.round(state.summary.figures.breakdown.total)).toBe(Math.round(live.verdict.money_out))

    // The summary shows the same Kept as the page, and says when it closed.
    await page.getByRole('link', { name: 'Summary', exact: true }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'October 2026 summary' })).toBeVisible()
    expect(await figureNear(page, 'Kept')).toBe(keptBefore)
    await expect(page.getByText(/^Closed\s\d+\s\w+\s2026/).first()).toBeVisible()
    await expect(page.getByRole('region', { name: 'History' })).toContainText(/^History\s*Closed\s\d+\s\w+\s2026/)

    // Statements marks the closed month.
    await open(page, '/statements')
    const months = page.getByRole('region', { name: 'Months you have added' })
    await expect(months.getByRole('button', { name: /^October/ })).toContainText('Closed')
    await expect(months.getByRole('button', { name: /^November/ })).not.toContainText('Closed')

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
    await closeFromTheTitle(page)
    expect(await figureNear(page, 'Kept')).toBe(keptBefore)
    expect((await app.api.get(`/months/${MONTH}`)).events.map((e) => e.event)).toEqual(['close', 'reopen', 'close'])
    await open(page, `/month/${MONTH}/summary`)
    await expect(page.getByRole('region', { name: 'History' })).toContainText(/Closed .* · Reopened .* · Closed /)
    expect(firstRupees(await page.getByText('Kept', { exact: true }).first().locator('..').innerText())).toBe(keptBefore)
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
    await expect(page.getByText('Where it landed')).toBeVisible()
    // A dark screen prints on white: no near-black frame round the sheet.
    await page.emulateMedia({ media: 'print', colorScheme: 'dark' })
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('light')
    expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(255, 255, 255)')
    const pdf = await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true })
    const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length
    expect(pages, `pages in the printed ${fullest.month} summary`).toBe(1)
  })

  test('a month that is not over cannot be closed, and says why', async ({ page }) => {
    await open(page, '/month/2026-11')
  
    await expect(page.getByRole('button', { name: 'Close November', exact: true })).toBeDisabled()
    await expect(page.getByText(/Add the missing statements|Every account needs statements|Sort the \d+ payments?|Check the \d+ guess|not over yet/).first()).toBeVisible()
  })
})
