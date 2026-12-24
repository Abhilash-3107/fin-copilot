// J2 - Numbers agree. The same fact must read the same on every screen, every
// total must equal its parts, and a drill-through must total what was clicked.
// Expected values come from the screen or the API, never from fixed rupees.
import { test, expect } from '../fixtures.js'
import { uploadNeftFixtures, uploadTransferFixtures } from '../lib/statement.js'
import { loadLongLedger } from '../lib/longLedger.js'
import {
  PERIOD_WORDS, figureNear, firstRupees, open, openEveryTotal, rupeeFigures, sectionOf, skipToPayment, visibleSpend, waitForRows,
} from '../lib/ui.js'

// A figure that stands alone on its line, as an amount does in a list row.
// Deltas carry an arrow and notes carry words, so they do not match.
const BARE_AMOUNT = /^[−-]?₹[\d,]+(\.\d+)?$/

const sum = (numbers) => Math.round(numbers.reduce((a, b) => a + b, 0) * 100) / 100

/** Read one list row as the user sees it: its label and the amount on its own line. */
async function readRow(item) {
  const lines = (await item.innerText()).split('\n').map((l) => l.trim()).filter(Boolean)
  const amount = lines.find((l) => BARE_AMOUNT.test(l))
  return { label: lines[0].replace(/^[▸▾]\s*/, ''), amount: amount === undefined ? null : firstRupees(amount) }
}

/**
 * The Transactions page rows whose payee reads `name` (the payee starts the row header's name: the select checkbox is a cell of its own). A row's accessible name holds every cell,
 * so a name like "Rent" would also match the "Housing > Rent" subcategory of other rows.
 */
const rowsPaidTo = (page, name) =>
  page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: new RegExp(`^${name}(\\s|$)`) }) })

/**
 * Money Map's chosen month (the latest unless named), with one of its parts opened: its
 * "Where it went" rows are one per category or reconciling line, then what was spent.
 */
async function monthPart(page, app, title, month) {
  const chosen = month ?? (await latestMonth(app))
  await open(page, `/money-map/${chosen}`)
  const part = page.locator('details').filter({ has: page.getByText(title, { exact: true }) })
  await part.getByText(title, { exact: true }).click()
  return part
}

async function breakdownRows(page, app, month) {
  const items = (await monthPart(page, app, 'Where it went', month)).locator('ul > li')
  await expect(items.first()).toBeVisible()
  const rows = []
  for (const item of await items.all()) rows.push({ item, ...(await readRow(item)) })
  return rows
}

/** What This month says was spent. */
const spentOnThisMonth = (page) => figureNear(page, 'Spent')

const monthName = (month) => new Date(`${month}-15`).toLocaleString('en-GB', { month: 'long' })

/** Money Map's monthly commitments for the latest month: the total it states and its rows. */
async function commitments(page, app) {
  const card = await monthPart(page, app, 'Repeating payments')
  await expect(card.locator('[data-row="commitment"]').first().or(card.getByText('Nothing repeats every month yet.'))).toBeVisible()
  if ((await card.locator('[data-row="commitment"]').count()) === 0) return { header: 0, rows: [], card }
  const header = firstRupees(await card.getByText(/a month, counting what you invest every month/).innerText())
  const rows = []
  for (const item of await card.locator('[data-row="commitment"]').all()) rows.push({ item, ...(await readRow(item)) })
  return { header, rows, card }
}

/** The month This month shows when nothing was picked: the server's latest. */
const latestMonth = async (app) => (await app.api.get('/insights')).month

// This month looks at every account together; the Transactions page keeps the account filter.
test.describe('J2 numbers agree', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  test('Left on This month is the figure of the month summary and of the server', async ({ page, app }) => {
    await open(page, '/month')
    const onMonth = await figureNear(page, 'Left')
    await open(page, `/month/${await latestMonth(app)}/summary`)
    await expect(page.getByRole('heading', { name: 'Where it went' })).toBeVisible()
    const summary = await figureNear(page, 'Left')
    const { verdict } = await app.api.get('/insights')
    // Left is what remains of the other three as shown, so the four add up on the screen.
    const shown = Math.round(verdict.money_in) - Math.round(verdict.money_out) - Math.round(verdict.invested)
    expect({ onMonth, summary }).toEqual({ onMonth: shown, summary: shown })
  })

  test('the category breakdown on Money Map sums to the Spent of This month', async ({ page, app }) => {
    await open(page, '/month')
    const out = await spentOnThisMonth(page)

    const rows = await breakdownRows(page, app)
    const total = rows.filter((r) => /^(spent|went out)$/i.test(r.label))
    expect(total, 'a closing "Went out" row').toHaveLength(1)
    const parts = rows.filter((r) => !total.includes(r))
    expect(parts.length, 'category rows found').toBeGreaterThanOrEqual(3)
    expect(parts.filter((r) => r.amount === null), 'rows without an amount').toEqual([])

    expect(sum(parts.map((r) => r.amount))).toBe(out)
    expect(total[0].amount).toBe(out)
  })

  test('the summary breakdown is the same rows as Money Map', async ({ page, app }) => {
    // The total is the same figure under each screen's name for it.
    const named = ({ label, amount }) => ({ label: label === 'Went out' ? 'Spent' : label, amount })
    const onPage = (await breakdownRows(page, app)).map(named)
    await open(page, `/month/${await latestMonth(app)}/summary`)
    await expect(page.getByRole('heading', { name: 'Where it went' })).toBeVisible()
    const card = sectionOf(page, /^Where it went/)
    await expect(card.locator('ul > li').nth(2)).toBeVisible()
    const onSummary = []
    for (const item of await card.locator('ul > li').all()) onSummary.push(named(await readRow(item)))
    expect(onSummary).toEqual(onPage)
  })

  test('the commitments header equals the sum of its rows, and the summary says the same', async ({ page, app }) => {
    const { header, rows } = await commitments(page, app)
    expect(rows.length, 'commitment rows found').toBeGreaterThanOrEqual(3)
    expect(sum(rows.map((r) => r.amount))).toBe(header)

    await open(page, `/month/${await latestMonth(app)}/summary`)
    const card = sectionOf(page, /^Spoken for each month/)
    const total = firstRupees(await card.locator('div').filter({ hasText: /^Spoken for each month/ }).first().innerText())
    expect(total).toBe(header)
  })

  test('each commitment says paid with its date or still to come', async ({ page, app }) => {
    const { rows, card } = await commitments(page, app)
    expect(rows.length).toBeGreaterThan(0)
    for (const item of await card.locator('ul > li').filter({ has: page.locator('[data-row="commitment"]') }).all()) {
      await expect(item).toContainText(/Paid \d{1,2}\s[A-Z][a-z]{2}|Still to come, around the \d+(st|nd|rd|th)|\d+ of \d+ paid/)
    }
  })

  test('the No category row equals the unsorted figure and the payments behind it', async ({ page, app }) => {
    const unexplained = (await app.api.get('/insights')).unexplained.total
    const row = (await breakdownRows(page, app)).find((r) => /^no category$/i.test(r.label))
    if (unexplained === 0 && !row) return // everything sorted: nothing unsorted anywhere
    expect(row, 'a No category row on This month').toBeDefined()
    await row.item.getByRole('link').click()

    await expect(page).toHaveURL(/#\/transactions/)
    await waitForRows(page)
    const listed = await visibleSpend(page)
    // The Transactions summary line states money out when the page has one.
    const summary = page.getByText(/transactions? · ₹[\d,]+ out/)
    const summaryOut = (await summary.count()) > 0 ? rupeeFigures(await summary.first().innerText())[0] : listed

    expect({ api: unexplained, month: row.amount, summaryOut }).toEqual({ api: listed, month: listed, summaryOut: listed })
  })

  test('a category drill-through from Money Map lists rows that sum to the figure clicked', async ({ page, app }) => {
    const rows = await breakdownRows(page, app)
    const row = rows.find((r) => r.label === 'Food & Dining')
    expect(row, 'Food & Dining among the rows').toBeDefined()
    await row.item.getByRole('link').click()

    await expect(page).toHaveURL(/#\/transactions/)
    await waitForRows(page)
    expect(await visibleSpend(page)).toBe(row.amount)
  })

  test('the first top payee of Money Map opens a Transactions page whose money out is its amount', async ({ page, app }) => {
    const card = await monthPart(page, app, 'Top payees')
    const first = card.locator('[data-row="payee"]').first()
    await expect(first).toBeVisible()
    const row = await readRow(first)
    expect(row.amount, 'an amount on the first payee row').not.toBeNull()
    await first.click()

    await expect(page).toHaveURL(/#\/transactions/)
    await waitForRows(page)
    expect(await visibleSpend(page)).toBe(row.amount)
  })

  test("This month's rows are Money Map's, names and amounts, and add up to Spent", async ({ page, app }) => {
    await open(page, '/month')
    const spent = page.getByRole('region', { name: 'Spent' })
    await expect(spent.locator('[data-row="category"]').first()).toBeVisible()
    const listed = []
    for (const item of await spent.locator('[data-row="category"]').all()) listed.push(await readRow(item))
    const rest = []
    for (const item of await spent.locator('[data-row="rest"]').all()) rest.push(await readRow(item))
    expect(listed.length, 'rows on This month').toBeGreaterThanOrEqual(4)
    expect(sum([...listed, ...rest].map((r) => r.amount))).toBe(await figureNear(page, 'Spent'))

    const onMap = await breakdownRows(page, app)
    for (const row of listed) {
      const label = row.label
      const same = onMap.find((r) => r.label.replace(/\s*×.*$/, '') === label)
      expect({ label, amount: same?.amount }).toEqual({ label, amount: row.amount })
    }
  })

  test('Spent on This month and the API say the same', async ({ page, app }) => {
    await open(page, '/month')
    const out = await figureNear(page, 'Spent')
    const verdict = (await app.api.get('/insights')).verdict
    expect(out).toBe(Math.round(verdict.money_out))
  })
})

// Money Map over a year of statements: the same month reads the same there as on This month,
// and everything it says can be opened.
test.describe('J2 numbers agree over a year on Money Map', () => {
  test.use({ modelMode: 'none' })

  test.beforeEach(async ({ app }) => {
    await loadLongLedger(app.api)
  })

  test('a month reads the same in its column, its panel, its rows and on This month', async ({ page, app }) => {
    for (const month of ['2026-10', '2026-02']) {
      await open(page, `/month/${month}`)
      const spent = await spentOnThisMonth(page)
      const rows = await breakdownRows(page, app, month)
      const panel = page.getByRole('region', { name: monthName(month) })
      const column = page.getByRole('button', { name: new RegExp(`^${monthName(month)}, ₹`) })
      expect({
        column: firstRupees(await column.getAttribute('aria-label')),
        panel: firstRupees(await panel.innerText()),
        total: rows.at(-1).amount,
        parts: sum(rows.slice(0, -1).map((r) => r.amount)),
      }).toEqual({ column: spent, panel: spent, total: spent, parts: spent })
    }
  })

  test('each finding shows its evidence, and the address keeps what was chosen', async ({ page }) => {
    await open(page, '/money-map')
    const findings = page.getByRole('group', { name: 'What stands out' }).getByRole('button')
    await expect(findings).toHaveCount(3)

    await findings.filter({ hasText: 'Food & Dining has gone up' }).click()
    await expect(page).toHaveURL(/#\/money-map\?category=Food\+%26\+Dining$/)
    await expect(page.getByRole('region', { name: 'Food & Dining', exact: true })).toContainText('Going back would free up about')

    await findings.filter({ hasText: 'above average' }).click()
    await expect(page).toHaveURL(/#\/money-map\/2026-10$/)
    await expect(page.getByRole('region', { name: 'October' })).toContainText('What was different')

    await page.goBack()
    await expect(page.getByRole('region', { name: 'Food & Dining', exact: true })).toBeVisible()
    await page.goBack()
    await expect(page.getByRole('region', { name: 'An average month' })).toBeVisible()

    await findings.filter({ hasText: 'repeats every month' }).click()
    await expect(page.getByRole('region', { name: 'Repeats every month' })).toBeInViewport()
  })

  test('a finding takes the focus to its evidence', async ({ page }) => {
    await open(page, '/money-map')
    const findings = page.getByRole('group', { name: 'What stands out' }).getByRole('button')
    const focused = page.locator(':focus')
    for (const [finding, evidence] of [
      ['has gone up', 'Food & Dining'],
      ['above average', 'October'],
      ['repeats every month', 'Repeats every month'],
    ]) {
      await findings.filter({ hasText: finding }).focus()
      await page.keyboard.press('Enter')
      await expect(focused).toContainText(evidence)
      await expect(focused.getByRole('heading', { name: evidence, exact: true }).first()).toBeInViewport()
      await expect(findings.filter({ hasText: finding })).toHaveAttribute('aria-current', 'true')
    }
  })

  test('with one account chosen, the month reads as the server has it for that account', async ({ page, app }) => {
    const [account] = await app.api.get('/accounts')
    await uploadTransferFixtures(app.api)
    await page.addInitScript((id) => localStorage.setItem('fc_account_id', id), account.id)
    const { verdict } = await app.api.get(`/insights?month=2026-10&account_id=${account.id}`)
    const rows = await breakdownRows(page, app, '2026-10')
    const panel = page.getByRole('region', { name: 'October' })
    await expect(panel).toContainText(`${account.account_label} only`)
    await expect(panel.getByRole('link', { name: 'See October, all accounts' })).toBeVisible()
    expect({ panel: firstRupees(await panel.locator('p').filter({ hasText: '₹' }).first().innerText()), total: rows.at(-1).amount })
      .toEqual({ panel: Math.round(verdict.money_out), total: Math.round(verdict.money_out) })
  })

  test('a category linked by its key opens, and its transactions add up to what they were listed as', async ({ page, app }) => {
    await open(page, `/money-map?category=${encodeURIComponent('Food & Dining')}`)
    const panel = page.getByRole('region', { name: 'Food & Dining', exact: true })
    const payee = panel.getByRole('link', { name: /^Noodle House/ })
    // A payee opens every month added, and the panel says so when some are older than what it counts.
    await expect(panel.getByText('Opening one shows every month you have added.')).toBeVisible()
    const older = (await app.api.get('/transactions?limit=1000'))
      .filter((r) => r.raw_description.startsWith('UPI/NOODLE HOUSE/') && r.txn_date < '2025-12')
    const listed = sum([rupeeFigures(await payee.innerText()).at(-1), ...older.map((r) => r.amount)])
    await payee.click()
    await expect(page).toHaveURL(/#\/transactions/)
    await waitForRows(page)
    await expect(page.getByText(/transactions? · ₹[\d,]+ out/).first()).toContainText(listed.toLocaleString('en-IN'))

    await open(page, '/money-map?category=Nothing')
    await expect(page.getByRole('region', { name: 'An average month' })).toBeVisible()
  })
})

test.describe('J2 Money Map before there is a year to show', () => {
  test.use({ modelMode: 'none' })

  test('two whole months are compared, without trends', async ({ page, app }) => {
    await loadLongLedger(app.api, { months: 3 })
    await open(page, '/money-map')
    const categories = page.getByRole('region', { name: 'Categories' })
    await expect(categories).toContainText('September and October side by side')
    await expect(categories.locator('polyline')).toHaveCount(0)
  })

  test('one whole month says what is coming and offers to add statements', async ({ page, app }) => {
    await loadLongLedger(app.api, { months: 2 })
    await open(page, '/money-map')
    await expect(page.getByRole('heading', { name: 'Your habits show up after four months' })).toBeVisible()
    // The four steps read as one row or two, each name on one line, also beside the side card.
    const viewport = page.viewportSize()
    for (const width of [1024, viewport.width]) {
      await page.setViewportSize({ ...viewport, width })
      const names = page.locator('[data-step-name]')
      await expect(names).toHaveCount(4)
      // Polled: just after a resize the card can still have the wider window's columns.
      await expect.poll(
        async () => Math.max(...await names.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))),
        { message: `every step name is one line at ${width}` },
      ).toBeLessThan(30)
    }
    await page.getByRole('link', { name: 'Add statements' }).click()
    await expect(page).toHaveURL(/#\/add$/)
  })
})

// What no account changes: the words around a per-person or group figure.
test.describe('J2 numbers agree', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  test('People says what each per-person figure counts and over what period', async ({ page }) => {
    await open(page, '/people')
    await expect(page.getByRole('list', { name: 'People' }).getByRole('listitem').first()).toBeVisible()
    await expect(page.getByRole('main')).toContainText(PERIOD_WORDS, { useInnerText: true })
  })

  test('a group says what its figure is, and does not call gross outflow "net"', async ({ page, app }) => {
    const [group] = await app.api.get('/groups')
    await open(page, '/people/groups')
    const header = page.getByRole('button', { name: `Expand ${group.name}` }).locator('..')
    await expect(header).toBeVisible()
    // The group's own note can say anything. Judge only what the app wrote.
    const text = (await header.innerText()).replace(group.note, '')

    expect(text).not.toMatch(/\bnet\b/i)
    expect(text).toMatch(/your share|settled/i)
  })

  test('one balance per person: the People list, the person view and the group cards agree', async ({ page, app }) => {
    const signed = (text) => (/you owe/i.test(text) ? -1 : 1) * Math.abs(firstRupees(text))
    // The demo's one trip is settled, so more groups give Rahul a balance in two groups, a part under
    // half a rupee that no card shows, and Neha a debt. A payment is in one group, so each group has its own.
    const all = await app.api.get('/people')
    const rahul = all.find((p) => p.name.startsWith('Rahul'))
    const neha = all.find((p) => p.name.startsWith('Neha'))
    const rows = await app.api.get('/transactions?limit=200')
    const debits = rows.filter((r) => r.debit_credit === 'debit' && r.amount >= 1000)
    const credit = rows.find((r) => r.debit_credit === 'credit')
    const tiny = rows.find((r) => r.debit_credit === 'debit' && r.amount <= 0.9) ?? null
    const plan = [['Weekend', debits[0], rahul, 'split'], ['Cab home', debits[1], rahul, 'transfer'], ['Paid back', credit, neha, 'refund']]
    for (const [name, txn, person, type] of plan) {
      const group = await app.api.post('/groups', { name })
      await app.api.post(`/groups/${group.id}/members`, { transaction_id: txn.id, people: [person.id], txn_type: type })
    }
    if (tiny) {
      const group = await app.api.post('/groups', { name: 'Loose change' })
      await app.api.post(`/groups/${group.id}/members`, { transaction_id: tiny.id, people: [rahul.id], txn_type: 'transfer' })
    }
    const people = (await app.api.get('/people')).filter((p) => p.balance !== 0 || p.name === rahul.name)
    expect(people.map((p) => p.name), 'a balance each way').toEqual(expect.arrayContaining([rahul.name, neha.name]))
    const groups = await app.api.get('/groups')
    const fromCards = {}
    for (const g of groups) {
      await open(page, `/people/groups?group=${g.id}`)
      const card = page.locator(`[data-group-id="${g.id}"]`)
      await expect(card.getByRole('heading', { name: 'Settle up' }).or(card.getByText('No transactions yet'))).toBeVisible()
      for (const chip of await card.getByRole('listitem').filter({ hasText: /in this group/ }).all()) {
        const text = await chip.innerText()
        const name = text.split('\n')[0].trim()
        fromCards[name] = sum([fromCards[name] ?? 0, signed(text)])
      }
    }
    for (const p of people) {
      await open(page, '/people')
      const opener = page.getByRole('button', { name: `Open ${p.name}` })
      const listed = signed(await opener.getByText(/owes you|you owe/i).innerText())
      await opener.click()
      // Beside the list on a wide window, over it on a narrow one.
      const detail = page.getByRole(page.viewportSize().width >= 1024 ? 'region' : 'dialog', { name: p.name })
      await expect(detail.getByRole('listitem').first()).toBeVisible()
      const viewed = signed(await detail.locator('p').first().innerText())
      const parts = sum((await detail.locator('li').allInnerTexts()).map(signed))
      expect({ listed, viewed, parts, cards: fromCards[p.name] }).toEqual({ listed: p.balance, viewed: p.balance, parts: p.balance, cards: p.balance })
    }
  })
})

// A name is a label: renaming a payee or a payment changes what rows are
// called, on every screen, and moves no figure.
test.describe('J2 renaming', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  /** Open a payment's panel from the Transactions page and start renaming it. */
  async function startRename(page, rowName) {
    await open(page, '/transactions')
    await waitForRows(page)
    await page.getByRole('row', { name: rowName }).first().click()
    await expect(page.getByText('As printed on the statement')).toBeVisible()
    await page.getByRole('button', { name: 'Rename' }).click()
  }

  test('a payee renamed to Rent reads Rent on the Transactions page and Money Map, and no figure moves', async ({ page, app }) => {
    const before = await commitments(page, app)
    await expect(before.card).toContainText('Amit Kumar')

    await open(page, '/transactions')
    await waitForRows(page)
    // Two lines: the payee, then the note. How it was paid and the bank line are not on the row.
    const row = page.getByRole('row', { name: /Amit Kumar/ }).first()
    await expect(row).toContainText('November rent')
    await expect(row).not.toContainText(/·\s*UPI/)
    await expect(row).not.toContainText('AMIT.LANDLORD@OKSBI')

    await row.click()
    await expect(page.getByText('As printed on the statement')).toBeVisible()
    await expect(page.getByText(/UPI\/AMIT\.LANDLORD@OKSBI\//)).toBeVisible()
    await page.getByRole('button', { name: 'Rename' }).click()
    await expect(page.getByRole('radio', { name: 'Every transaction with Amit Kumar' })).toBeChecked()
    await page.getByRole('textbox', { name: 'Name' }).fill('Rent')
    await page.getByRole('button', { name: 'Save name' }).click()
    await expect(page.getByRole('heading', { name: 'Rent' })).toBeVisible()
    await page.keyboard.press('Escape')

    await expect(rowsPaidTo(page, 'Rent').first()).toBeVisible()
    await expect(rowsPaidTo(page, 'Amit Kumar')).toHaveCount(0)
    await expect(rowsPaidTo(page, 'Rent').first()).toContainText('November rent')

    // Every payment to the payee, past ones too, and nothing else changed.
    const payments = (await app.api.get('/transactions?include=annotation')).filter((t) => t.counterparty_key === 'AMIT.LANDLORD@OKSBI')
    expect(payments.length).toBeGreaterThan(1)
    for (const t of payments) {
      expect(t.payee).toBe('Rent')
      expect(t.raw_description).toMatch(/^UPI\/AMIT\.LANDLORD@OKSBI\//)
      expect(t.merchant).toBe('Amit Kumar')
    }

    const after = await commitments(page, app)
    await expect(after.card).toContainText('Rent')
    await expect(after.card).not.toContainText('Amit Kumar')
    expect({ header: after.header, amounts: after.rows.map((r) => r.amount).sort() }).toEqual({
      header: before.header, amounts: before.rows.map((r) => r.amount).sort(),
    })
    await expect(page.getByRole('main')).not.toContainText('Amit Kumar')

    // The name is searchable: every row the search finds is paid to Rent (the header row is the one extra).
    await open(page, '/transactions?q=Rent')
    await waitForRows(page)
    const found = await page.getByRole('row').count()
    expect(found).toBeGreaterThan(1)
    await expect(rowsPaidTo(page, 'Rent')).toHaveCount(found - 1)
  })

  test('the Rent row on Money Map opens exactly the landlord\'s payments, even when another payment is also called Rent', async ({ page, app }) => {
    const month = await latestMonth(app)
    const all = await app.api.get('/transactions?include=annotation')
    const landlord = all.filter((t) => t.counterparty_key === 'AMIT.LANDLORD@OKSBI')
    const swiggy = all.find((t) => t.payee === 'Swiggy' && t.txn_date.startsWith(month))
    await app.api.put(`/transactions/${landlord[0].id}/payee-name`, { name: 'Rent' })
    await app.api.put(`/transactions/${swiggy.id}/name`, { name: 'Rent' })

    const { card } = await commitments(page, app)
    await card.getByRole('link', { name: /^Rent/ }).first().click()

    // The row opens the landlord's payments of the month shown: by key, never by the name.
    const inMonth = landlord.filter((t) => t.txn_date.startsWith(month))
    expect(inMonth.length).toBeGreaterThan(0)
    await expect(page).toHaveURL(/payee_key=AMIT\.LANDLORD%40OKSBI/)
    await waitForRows(page)
    await expect(page.getByRole('button', { name: /Payee: Rent/ })).toBeVisible()
    await expect(page.getByRole('row')).toHaveCount(inMonth.length + 1)
    await expect(rowsPaidTo(page, 'Rent')).toHaveCount(inMonth.length)
  })

  test('a single payment renamed changes that payment and no other', async ({ page, app }) => {
    const swiggy = (await app.api.get('/transactions?include=annotation')).filter((t) => t.payee === 'Swiggy')
    expect(swiggy.length).toBeGreaterThan(2)

    await startRename(page, /Swiggy/)
    await page.getByRole('radio', { name: 'Just this transaction' }).check()
    await page.getByRole('textbox', { name: 'Name' }).fill('Office lunch')
    await page.getByRole('button', { name: 'Save name' }).click()
    await expect(page.getByRole('heading', { name: 'Office lunch' })).toBeVisible()
    await page.keyboard.press('Escape')

    await expect(page.getByRole('row', { name: /Office lunch/ })).toHaveCount(1)
    const now = await app.api.get('/transactions?include=annotation')
    const renamed = now.filter((t) => t.payee === 'Office lunch')
    expect(renamed).toHaveLength(1)
    expect(now.filter((t) => t.payee === 'Swiggy')).toHaveLength(swiggy.length - 1)
    // The key and the printed line are untouched, so insights still group it with Swiggy.
    const original = swiggy.find((t) => t.id === renamed[0].id)
    expect(renamed[0].counterparty_key).toBe(original.counterparty_key)
    expect(renamed[0].raw_description).toBe(original.raw_description)
  })

  // A note is a label too: the person's own words replace the UPI note on the
  // row, the search finds them, clearing brings the UPI note back, and no
  // figure and no printed line moves.
  test('a note on a payment shows on its row, is found by search, and clearing it brings the UPI note back', async ({ page, app }) => {
    const [swiggy] = (await app.api.get('/transactions?include=annotation')).filter((t) => t.payee === 'Swiggy')
    const upiNote = swiggy.note
    expect(upiNote, 'a Swiggy payment with a UPI note').toBeTruthy()
    const figures = () => app.api.get('/transactions/summary')
    const before = await figures()

    await startRename(page, /Swiggy/)
    // Opening the note form closes the rename form, and starts from the note the row shows.
    await page.getByRole('button', { name: 'Edit note' }).click()
    await expect(page.getByRole('textbox', { name: 'Name' })).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: 'Your note' })).toHaveValue(upiNote)
    await page.getByRole('textbox', { name: 'Your note' }).fill('Zebra crossing party')
    await page.keyboard.press('Enter')
    const panel = page.getByRole('dialog').filter({ hasText: 'As printed on the statement' })
    await expect(panel).toContainText('Your noteZebra crossing party')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('row', { name: /Swiggy.*Zebra crossing party/ })).toHaveCount(1)

    // The line as printed, the key and the figures are as they were.
    const noted = await app.api.get(`/transactions/${swiggy.id}`)
    expect(noted.note).toBe('Zebra crossing party')
    expect(noted.raw_description).toBe(swiggy.raw_description)
    expect(noted.counterparty_key).toBe(swiggy.counterparty_key)
    expect(await figures()).toEqual(before)

    // The palette finds the payment by the note, and the Transactions page search lists it.
    await open(page, '/month')
    await page.keyboard.press('Control+K')
    await page.getByRole('combobox', { name: 'Search' }).fill('zebra crossing')
    await page.getByRole('option', { name: /Swiggy/ }).click()
    await expect(page.getByText('As printed on the statement')).toBeVisible()
    await expect(panel).toContainText(swiggy.raw_description)
    await expect(panel).toContainText('Zebra crossing party')
    await page.keyboard.press('Escape')
    await open(page, '/transactions?q=zebra')
    await waitForRows(page)
    await expect(page.getByRole('row')).toHaveCount(2)

    // Clear it: the UPI note is back on the row, and the search no longer finds it.
    await page.getByRole('row', { name: /Zebra crossing party/ }).click()
    await page.getByRole('button', { name: 'Edit note' }).click()
    await page.getByRole('button', { name: 'Clear note' }).click()
    await expect(page.getByRole('button', { name: 'Edit note' })).toBeVisible()
    await expect(panel).toContainText(upiNote)
    expect((await app.api.get(`/transactions/${swiggy.id}`)).note).toBe(upiNote)
    expect(await app.api.get('/transactions?q=zebra')).toEqual([])
  })
})

// Two accounts with a same-amount pair that nothing says is the user's own money: it waits for an
// answer in Check, and until then it is not sorted, in every figure and every list. The same
// holds looking at all accounts and at each account alone: the debit's account loses the amount
// from its unsorted money and its Out, the credit's account loses it from its In, and the screens
// agree with each other before and after.
const WHICH = [['all accounts', null], ['the account that paid', 'debit'], ['the account that received', 'credit']]

for (const [title, side] of WHICH) {
  test.describe(`J2 numbers agree while a transfer waits for an answer (${title})`, () => {
    test.use({ modelMode: 'none' })

    /** The unsorted money as the API, the No category row of This month and the Transactions page list behind it state it. */
    async function unsortedEverywhere(page, app, view) {
      // The screens round to the rupee. Money Map follows the account filter, so the API is asked for the same account.
      const account = view.accountId ? `&account_id=${view.accountId}` : ''
      const api = Math.round((await app.api.get(`/insights?month=2026-10${account}`)).unexplained.total)
      const row = (await breakdownRows(page, app, '2026-10')).find((r) => /^no category$/i.test(r.label))
      let month = 0
      let behind = 0
      if (row) {
        month = row.amount
        await row.item.getByRole('link').click()
        await expect(page).toHaveURL(/#\/transactions/)
        await waitForRows(page)
        const summary = page.getByText(/transactions? · ₹[\d,]+ out/)
        await expect(summary).toBeVisible()
        behind = rupeeFigures(await summary.first().innerText())[0]
      }
      return { api, month, behind }
    }

    /** Look at one account (or all) from the first page on, and read what the server says of the month. */
    async function lookAt(page, app, payment) {
      const accountId = side === null ? null : payment.account_id
      if (accountId) {
        await page.addInitScript((id) => localStorage.setItem('fc_account_id', id), accountId)
        // A page that is already open keeps the filter it has until it is read again.
        if (page.url() !== 'about:blank') {
          await page.evaluate((id) => localStorage.setItem('fc_account_id', id), accountId)
          await page.reload()
        }
      }
      return {
        accountId,
        insights: async () => (await app.api.get(`/insights?month=2026-10${accountId ? `&account_id=${accountId}` : ''}`)).verdict,
      }
    }

    /** What pairing a transfer of `amount` takes out of this view. */
    function drops(amount) {
      const holdsDebit = side === null || side === 'debit'
      const holdsCredit = side === null || side === 'credit'
      return { unsorted: holdsDebit ? amount : 0, out: holdsDebit ? amount : 0, in: holdsCredit ? amount : 0 }
    }

    async function answer(page, app, amount, payee, held, view) {
      const before = await unsortedEverywhere(page, app, view)
      expect(before, 'the three screens agree before the answer').toEqual({ api: before.api, month: before.api, behind: before.api })
      const drop = drops(amount)
      expect(before.api, `the ${amount} waits for an answer, so it is unsorted where it was paid from`).toBeGreaterThanOrEqual(drop.unsorted)

      await open(page, '/check')
      await skipToPayment(page, payee)
      await page.keyboard.press('1')
      await page.keyboard.press('Enter')
      await expect(page.getByRole('status').filter({ hasText: 'Paired, so neither counts as spending or income.' })).toBeVisible()

      const after = await unsortedEverywhere(page, app, view)
      expect(after, 'the three screens agree after it').toEqual({ api: after.api, month: after.api, behind: after.api })
      // Money Map counts the account looked at, so only a view that holds the debit loses it from the unsorted money.
      expect(after.api, 'the pair takes its amount out of the unsorted figure').toBe(Math.round(before.api - drop.unsorted))
      // And out of In and Out, which add up to what they did before around it.
      const verdict = await view.insights()
      expect(verdict.money_out).toBeCloseTo(held.money_out - drop.out, 2)
      expect(verdict.money_in).toBeCloseTo(held.money_in - drop.in, 2)
      expect(verdict.kept).toBeCloseTo(held.kept + drop.out - drop.in, 2)
    }

    test('This month, the API and the payments behind it agree before and after the pair is made', async ({ page, app }) => {
      await uploadTransferFixtures(app.api)
      const all = await app.api.get('/transactions?include=annotation&limit=1000')
      const lone = all.find((t) => t.debit_credit === 'debit' && t.amount === 7000)
      const arrived = all.find((t) => t.debit_credit === 'credit' && t.amount === 7000)
      expect(lone.transfer, 'nothing pairs without a sign').toBeNull()
      expect(lone.account_id).not.toBe(arrived.account_id)

      const view = await lookAt(page, app, side === 'credit' ? arrived : lone)
      const held = await view.insights()
      await answer(page, app, 7000, /^Payment to .*quartz infra/i, held, view)
    })

    // The catalog's own label is what the reviewer found disagreeing: a NEFT line is Transfers / Peer
    // Transfer by rule, and an open own-account candidate must still count as not sorted yet.
    test('a NEFT pair the merchant catalog has labelled counts as not sorted until it is answered', async ({ page, app }) => {
      await uploadNeftFixtures(app.api)
      const all = await app.api.get('/transactions?include=annotation&limit=1000')
      const lone = all.find((t) => t.debit_credit === 'debit' && t.amount === 25000)
      const arrived = all.find((t) => t.debit_credit === 'credit' && t.amount === 25000)
      expect([lone.category, lone.subcategory, arrived.category, arrived.subcategory]).toEqual(['Transfers', 'Peer Transfer', 'Transfers', 'Peer Transfer'])
      expect([lone.transfer, arrived.transfer], 'nothing pairs without a sign').toEqual([null, null])
      expect([lone.waiting_on_pair, arrived.waiting_on_pair], 'the guess is held back').toEqual([true, true])
      expect((await app.api.get('/transactions/facets?month=2026-10')).categories, 'a filter offers only what it can return').not.toContain('Transfers')
      await open(page, '/transactions?month=2026-10&category=Uncategorized')
      // This link names no account, so it shows every account whichever the filter was: both sides of the pair.
      const waiting = page.getByRole('row').filter({ hasText: 'No category - maybe a move between your accounts' })
      await expect(waiting).toHaveCount(2)
      // The guess that is held back is on the transaction's own panel, not on the row.
      await waiting.first().click()
      await expect(page.getByRole('dialog').getByText('The guess was Transfers › Peer Transfer.', { exact: false })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog')).toHaveCount(0)

      // That link cleared the account filter: look at the account this run is about from here on,
      // from a page whose address no longer names a slice (a reload would read the link again).
      await open(page, '/month')
      const view = await lookAt(page, app, side === 'credit' ? arrived : lone)
      const held = await view.insights()
      await answer(page, app, 25000, /^Payment to .*abhi b/i, held, view)
    })
  })
}

// The year page is made of the months and of the transactions: it says nothing of its own.
// The demo's year is April 2026 to March 2027, so far up to the pinned day.
test.describe('J2 numbers agree on the year', () => {
  const YEAR = '2026-27'
  const RANGE = 'date_from=2026-04-01&date_to=2027-03-31'

  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  const cents = (value) => Math.round(value * 100)

  test('the year is the sum of its months, and each month is what This month says', async ({ page, app }) => {
    const year = await app.api.get(`/years/${YEAR}`)
    for (const key of ['money_in', 'money_out', 'invested']) {
      expect(cents(year.months.reduce((sum, m) => sum + m[key], 0)), `${key}, month by month`).toBe(cents(year.verdict[key]))
    }
    for (const month of year.months) {
      const { verdict } = await app.api.get(`/insights?month=${month.month}`)
      expect([month.money_in, month.money_out, month.invested], month.month)
        .toEqual([verdict.money_in, verdict.money_out, verdict.invested])
    }

    await open(page, '/money-map/year')
    const inAndOut = page.getByRole('region', { name: 'In and out' })
    await expect(inAndOut).toBeVisible()
    for (const [label, key] of [['Came in', 'money_in'], ['Spent', 'money_out'], ['Saved', 'invested']]) {
      expect(await figureNear(page, label), label).toBe(Math.round(year.verdict[key]))
    }

    await page.getByText('Show the figures', { exact: true }).click()
    const table = page.getByRole('table', { name: 'What came in and what was spent' })
    const row = table.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'October' }) })
    const inTable = rupeeFigures(await row.innerText())
    await open(page, '/month/2026-10')
    await expect(page.getByRole('region', { name: 'Spent' })).toBeVisible()
    const onMonth = []
    for (const label of ['Came in', 'Spent', 'Saved', 'Left']) onMonth.push(await figureNear(page, label))
    expect(inTable).toEqual(onMonth)
  })

  test('each total for the tax papers is the sum of its rows and what Transactions totals', async ({ page, app }) => {
    const { evidence } = await app.api.get(`/years/${YEAR}`)
    // Investments is a whole category; the other totals are subcategories of one.
    const filterOf = (group) => (item) => `category=${encodeURIComponent(item.category)}`
      + (group.key === 'investments' ? '' : `&subcategory=${encodeURIComponent(item.subcategory)}`)
    expect(evidence.map((g) => g.key)).toEqual(expect.arrayContaining(['rent', 'health_insurance', 'investments', 'donations', 'tax', 'salary']))

    await open(page, `/money-map/year/${YEAR}`)
    await openEveryTotal(page)
    for (const group of evidence) {
      // One request for each category and subcategory the group's rows carry.
      let listed = 0
      let rows = 0
      for (const filter of new Set(group.items.map(filterOf(group)))) {
        const summary = await app.api.get(`/transactions/summary?${RANGE}&${filter}&direction=${group.direction === 'debit' ? 'out' : 'in'}`)
        listed += group.direction === 'debit' ? summary.money_out : summary.money_in
        rows += summary.count
      }
      expect([cents(listed), rows], `${group.label} against Transactions`).toEqual([cents(group.total), group.count])

      const table = page.getByRole('table', { name: group.label, exact: true })
      const amounts = await table.locator('tbody').first().locator('tr td:last-child').allInnerTexts()
      expect(amounts.length, `${group.label} rows`).toBe(group.count)
      expect(amounts.reduce((sum, text) => sum + cents(firstRupees(text)), 0), `${group.label} on screen`).toBe(cents(group.total))
      const heading = page.getByRole('button', { name: new RegExp(`^${group.label} `) })
      expect(cents(firstRupees(await heading.innerText())), `${group.label} heading`).toBe(cents(group.total))
    }
  })

  test('a new price is the amounts of the payments it opens', async ({ page }) => {
    await open(page, '/month/2026-10')
    const block = page.getByRole('region', { name: 'Since September' })
    const line = block.getByRole('link', { name: /^Netflix charged/ })
    const [after, before] = rupeeFigures(await line.innerText())
    await line.click()
    await expect(page).toHaveURL(/#\/transactions/)
    await waitForRows(page)
    // Newest first: this month, then the one it is compared with. November's is at the new price too.
    const paid = (await page.getByRole('row').locator('td[data-label="Amount"]').allInnerTexts()).map((t) => Math.abs(firstRupees(t)))
    expect(paid.slice(0, 3)).toEqual([after, after, before])
    expect(new Set(paid.slice(2))).toEqual(new Set([before]))
  })

  test('Money Map opens the year, and Back returns from a year and from a month', async ({ page }) => {
    await open(page, '/money-map')
    await page.getByRole('link', { name: 'Year', exact: true }).click()
    await expect(page).toHaveURL(/#\/money-map\/year$/)
    await expect(page.getByRole('heading', { level: 1, name: 'April 2026 to March 2027' })).toBeVisible()
    await page.getByRole('combobox', { name: 'Year' }).selectOption('2026')
    await expect(page).toHaveURL(/#\/money-map\/year\/2026$/)
    await expect(page.getByRole('heading', { level: 1, name: '2026', exact: true })).toBeVisible()
    await page.goBack()
    await expect(page.getByRole('heading', { level: 1, name: 'April 2026 to March 2027' })).toBeVisible()
    await page.getByRole('button', { name: /^October/ }).click()
    await expect(page).toHaveURL(/#\/money-map\/2026-10$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Money Map', exact: true })).toBeVisible()
    await page.goBack()
    await expect(page.getByRole('heading', { level: 1, name: 'April 2026 to March 2027' })).toBeVisible()
    await page.goBack()
    await expect(page).toHaveURL(/#\/money-map$/)
  })
})
