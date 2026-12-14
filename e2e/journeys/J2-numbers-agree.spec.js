// J2 - Numbers agree. The same fact must read the same on every screen, every
// total must equal its parts, and a drill-through must total what was clicked.
// Expected values come from the screen or the API, never from fixed rupees.
import { test, expect } from '../fixtures.js'
import { uploadNeftFixtures, uploadTransferFixtures } from '../lib/statement.js'
import {
  PERIOD_WORDS, figureNear, firstRupees, open, rupeeFigures, sectionOf, skipToPayment, visibleSpend, waitForRows,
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
 * The Ledger rows whose payee reads `name` (the payee starts the row header's name: the select checkbox is a cell of its own). A row's accessible name holds every cell,
 * so a name like "Rent" would also match the "Housing > Rent" subcategory of other rows.
 */
const rowsPaidTo = (page, name) =>
  page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: new RegExp(`^${name}(\\s|$)`) }) })

/** The Money Map breakdown card and its top-level rows, one per category or reconciling line. */
async function breakdownRows(page) {
  const card = sectionOf(page, /^Where it went/)
  await expect(card).toBeVisible()
  const items = card.locator(':scope > ul > li')
  await expect(items.first()).toBeVisible()
  const rows = []
  for (const item of await items.all()) rows.push({ item, ...(await readRow(item)) })
  return rows
}

/** The Money Map recurring card: its header total and its rows in the order shown. */
async function recurringPanel(page) {
  const card = sectionOf(page, /Recurring and subscriptions/)
  await expect(card).toBeVisible()
  // An account with nothing committed has no header to read: that is a total of nothing.
  const headerText = card.getByText(/\/mo across/)
  if ((await headerText.count()) === 0) return { header: 0, monthlyRows: [], all: [] }
  const header = firstRupees(await headerText.locator('..').innerText())
  const rows = []
  // Each group is its own table under its own subheading ("not in the monthly total", "Stopped"),
  // so the subheadings and the rows are read together, in the order they are on the page.
  for (const el of await card.locator('h3, tbody > tr').all()) {
    if ((await el.evaluate((node) => node.tagName)) === 'H3') {
      rows.push({ heading: (await el.innerText()).trim() })
      continue
    }
    const cells = await el.locator('td').allInnerTexts()
    // The payee is the row's header cell, so the row's text is read whole.
    rows.push({ amount: firstRupees(cells.at(-1)), text: (await el.innerText()).replace(/\s+/g, ' ') })
  }
  // The header counts the monthly charges that are still running: the rows
  // above the first heading. Everything after a heading is listed for
  // information only. Where there are no headings, every row is counted.
  const firstHeading = rows.findIndex((r) => r.heading !== undefined)
  const counted = rows.slice(0, firstHeading === -1 ? rows.length : firstHeading)
  return { header, monthlyRows: counted, all: rows.filter((r) => r.heading === undefined) }
}

// The identities hold for every account of the demo (Kotak and SBI) and for all of them together:
// choosing an account changes which payments a figure counts, never how it is counted.
const SCOPES = ['All accounts', 'Kotak savings', 'SBI savings']

for (const scope of SCOPES) {
  const one = scope !== 'All accounts'
  // One account has fewer rows than all of them; the identities are the same.
  const MIN_ROWS = one ? 1 : 3

  test.describe(`J2 numbers agree (${scope})`, () => {
    test.beforeEach(async ({ app, page }) => {
      await app.loadDemo()
      if (one) {
        const account = (await app.api.get('/accounts')).find((a) => a.account_label === scope)
        expect(account, `the demo has ${scope}`).toBeDefined()
        await page.addInitScript((id) => localStorage.setItem('fc_account_id', id), account.id)
      }
    })

    test('the screens are looking at the account chosen', async ({ page }) => {
      await open(page, '/insights')
      const filter = page.getByRole('combobox', { name: 'Account' })
      await expect(filter.locator('option:checked')).toHaveText(scope)
    })

    test('Kept is one figure on the Dashboard headline, the Dashboard tile and Money Map', async ({ page }) => {
      await open(page, '/month')
      const sentence = await page.getByText(/you (kept|went over by)|spent\s+₹[\d,]+\s+more than came in|No money came in/).first().innerText()
      // The headline words a shortfall as a positive amount; the tiles show it as a negative.
      // With nothing in, it says where the money went and states no Kept figure of its own.
      const headline = /No money came in/.test(sentence) ? null
        : /went over by|more than came in/.test(sentence) ? -firstRupees(sentence) : firstRupees(sentence)
      const tile = await figureNear(page, 'Kept')
      await open(page, '/insights')
      const moneyMap = await figureNear(page, 'Kept')

      expect({ headline: headline ?? tile, tile, moneyMap }).toEqual({ headline: tile, tile, moneyMap: tile })
    })

    test('the Money Map category breakdown sums to Out', async ({ page }) => {
      await open(page, '/insights')
      const out = await figureNear(page, 'Out')

      const rows = await breakdownRows(page)
      const total = rows.filter((r) => /^total( out)?$/i.test(r.label))
      expect(total, 'a closing "Total out" row').toHaveLength(1)
      const parts = rows.filter((r) => !total.includes(r))
      expect(parts.length, 'category rows found').toBeGreaterThanOrEqual(MIN_ROWS)
      expect(parts.filter((r) => r.amount === null), 'rows without an amount').toEqual([])

      expect(sum(parts.map((r) => r.amount))).toBe(out)
      expect(total[0].amount).toBe(out)
    })

    test('the recurring header total equals the sum of its rows', async ({ page }) => {
      await open(page, '/insights')
      const { header, monthlyRows } = await recurringPanel(page)
      if (scope !== 'SBI savings') expect(monthlyRows.length, 'monthly recurring rows found').toBeGreaterThanOrEqual(MIN_ROWS)

      expect(sum(monthlyRows.map((r) => r.amount))).toBe(header)
    })

    test('the recurring header total equals what the Dashboard says is committed each month', async ({ page }) => {
      await open(page, '/insights')
      const { header, monthlyRows } = await recurringPanel(page)
      await open(page, '/month')
      // The figures arrive after the heading: wait for the headline before judging the card.
      await expect(page.getByText(/you (kept|went over by)|spent\s+₹[\d,]+\s+more than came in|No money came in/).first()).toBeVisible()
      const committed = (await page.getByText('No monthly commitments spotted yet').count()) === 0
      const dashboard = committed ? await figureNear(page, 'Spoken for each month') : 0

      // One commitment, three places: the Money Map header, its rows, the Dashboard.
      expect({ dashboard, header, rows: sum(monthlyRows.map((r) => r.amount)) }).toEqual({ dashboard: header, header, rows: header })
    })

    test('the Dashboard uncategorised figure equals the Money Map row and the transactions behind it', async ({ page }) => {
      await open(page, '/month')
      // Where this link goes is not judged here, only the figure it states.
      const item = page.getByRole('link', { name: /(aren't|isn't) sorted yet/i })
      // The headline arrives with the figures: wait for it before judging the link absent.
      await expect(page.getByText(/you (kept|went over by)|spent\s+₹[\d,]+\s+more than came in|No money came in/).first()).toBeVisible()
      const dashboard = (await item.count()) > 0 ? firstRupees(await item.innerText()) : 0

      await open(page, '/insights')
      const row = (await breakdownRows(page)).find((r) => /^uncategori[sz]ed$/i.test(r.label))
      if (dashboard === 0 && !row) return // an account with everything sorted: nothing unsorted anywhere
      expect(row, 'an Uncategorized row on Money Map').toBeDefined()
      await row.item.getByRole('button').click()
      await row.item.getByRole('link', { name: /View payments/ }).click()

      await expect(page).toHaveURL(/#\/ledger/)
      await waitForRows(page)
      const listed = await visibleSpend(page)
      // The Transactions summary line states money out when the page has one.
      const summary = page.getByText(/payments? · ₹[\d,]+ out/)
      const summaryOut = (await summary.count()) > 0 ? rupeeFigures(await summary.first().innerText())[0] : listed

      expect({ dashboard, moneyMap: row.amount, summaryOut }).toEqual({ dashboard: listed, moneyMap: listed, summaryOut: listed })
    })

    test('a category drill-through from Money Map lists rows that sum to the figure clicked', async ({ page }) => {
      await open(page, '/insights')
      // Food & Dining is Kotak's; an account of its own takes the first category it has.
      const row = one && scope !== 'Kotak savings'
        ? (await breakdownRows(page)).find((r) => r.label && !/^total/i.test(r.label) && r.amount > 0).item.getByRole('button')
        : page.getByRole('button', { name: /Food & Dining/ })
      const claimed = firstRupees(await row.locator('..').innerText())
      await row.click()
      await page.getByRole('link', { name: /View payments/ }).first().click()

      await expect(page).toHaveURL(/#\/ledger/)
      await waitForRows(page)
      expect(await visibleSpend(page)).toBe(claimed)
    })
  })

}

// What no account changes: the words around a per-person or group figure.
test.describe('J2 numbers agree', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  test('Money Map says what each per-person figure counts and over what period', async ({ page }) => {
    await open(page, '/insights')
    // Found by what it holds, so a retitled panel is still the panel.
    const person = page.getByRole('main').getByRole('listitem').filter({ hasText: /sent\s+₹[\d,]+\s*·\s*received\s+₹/ }).first()
    await expect(person, 'a person row with sent and received figures').toBeVisible()
    const panel = person.locator('xpath=ancestor::ul[1]/parent::*')

    expect(rupeeFigures(await panel.innerText()).length, 'person figures found').toBeGreaterThan(0)
    await expect(panel).toContainText(PERIOD_WORDS, { useInnerText: true })
  })

  test('People says what each per-person figure counts and over what period', async ({ page }) => {
    await open(page, '/people')
    await expect(page.getByRole('row').nth(1)).toBeVisible()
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
      await expect(card.getByRole('heading', { name: 'Settle up' }).or(card.getByText('No payments yet'))).toBeVisible()
      for (const chip of await card.getByRole('listitem').filter({ hasText: /in this group/ }).all()) {
        const text = await chip.innerText()
        const name = text.split('\n')[0].trim()
        fromCards[name] = sum([fromCards[name] ?? 0, signed(text)])
      }
    }
    for (const p of people) {
      await open(page, '/people')
      const row = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: p.name }) })
      const listed = signed(await row.getByText(/owes you|You owe/).first().innerText())
      await row.getByRole('button', { name: `Open ${p.name}` }).click()
      const dialog = page.getByRole('dialog', { name: p.name })
      await expect(dialog.getByRole('listitem').first()).toBeVisible()
      const viewed = signed(await dialog.locator('p').first().innerText())
      const parts = sum((await dialog.locator('li').allInnerTexts()).map(signed))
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

  /** Open a payment's panel from the Ledger and start renaming it. */
  async function startRename(page, rowName) {
    await open(page, '/ledger')
    await waitForRows(page)
    await page.getByRole('row', { name: rowName }).first().click()
    await expect(page.getByText('As printed on the statement')).toBeVisible()
    await page.getByRole('button', { name: 'Rename' }).click()
  }

  test('a payee renamed to Rent reads Rent on the Ledger, Money Map and Dashboard, and no figure moves', async ({ page, app }) => {
    await open(page, '/insights')
    const before = await recurringPanel(page)
    expect(before.all.some((r) => r.text.includes('Amit Kumar')), 'the landlord among the recurring rows').toBe(true)

    await open(page, '/ledger')
    await waitForRows(page)
    // Two lines: the payee, then the note and the channel. The bank line is not on the row.
    const row = page.getByRole('row', { name: /Amit Kumar/ }).first()
    await expect(row).toContainText(/November rent\s*·\s*UPI/)
    await expect(row).not.toContainText('AMIT.LANDLORD@OKSBI')

    await row.click()
    await expect(page.getByText('As printed on the statement')).toBeVisible()
    await expect(page.getByText(/UPI\/AMIT\.LANDLORD@OKSBI\//)).toBeVisible()
    await page.getByRole('button', { name: 'Rename' }).click()
    await expect(page.getByRole('radio', { name: 'Every payment to Amit Kumar' })).toBeChecked()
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

    await open(page, '/insights')
    const after = await recurringPanel(page)
    expect(after.all.some((r) => r.text.includes('Rent'))).toBe(true)
    expect(after.all.some((r) => r.text.includes('Amit Kumar'))).toBe(false)
    expect({ header: after.header, amounts: after.all.map((r) => r.amount) }).toEqual({
      header: before.header, amounts: before.all.map((r) => r.amount),
    })

    await open(page, '/month')
    await expect(page.getByRole('main')).toContainText('Rent')
    await expect(page.getByRole('main')).not.toContainText('Amit Kumar')

    // The name is searchable: every row the search finds is paid to Rent (the header row is the one extra).
    await open(page, '/ledger?q=Rent')
    await waitForRows(page)
    const found = await page.getByRole('row').count()
    expect(found).toBeGreaterThan(1)
    await expect(rowsPaidTo(page, 'Rent')).toHaveCount(found - 1)
  })

  test('the Rent row on Money Map opens exactly the landlord\'s payments, even when another payment is also called Rent', async ({ page, app }) => {
    const all = await app.api.get('/transactions?include=annotation')
    const landlord = all.filter((t) => t.counterparty_key === 'AMIT.LANDLORD@OKSBI')
    const swiggy = all.find((t) => t.payee === 'Swiggy')
    await app.api.put(`/transactions/${landlord[0].id}/payee-name`, { name: 'Rent' })
    await app.api.put(`/transactions/${swiggy.id}/name`, { name: 'Rent' })

    // A recurring row spans months, so look at all of them rather than the one the period picks.
    await page.addInitScript(() => localStorage.setItem('fc_period_month', 'all'))
    await open(page, '/insights')
    const card = sectionOf(page, /Recurring and subscriptions/)
    await card.getByRole('row', { name: /Rent/ }).first().click()

    await expect(page).toHaveURL(/payee_key=AMIT\.LANDLORD%40OKSBI/)
    await waitForRows(page)
    await expect(page.getByRole('button', { name: /Payee: Rent/ })).toBeVisible()
    await expect(page.getByRole('row')).toHaveCount(landlord.length + 1)
    await expect(rowsPaidTo(page, 'Rent')).toHaveCount(landlord.length)
    // The one count the page states agrees with the rows the API says were paid to the landlord.
    await expect(page.getByText(new RegExp(`${landlord.length} payments?`)).first()).toBeVisible()
  })

  test('a single payment renamed changes that payment and no other', async ({ page, app }) => {
    const swiggy = (await app.api.get('/transactions?include=annotation')).filter((t) => t.payee === 'Swiggy')
    expect(swiggy.length).toBeGreaterThan(2)

    await startRename(page, /Swiggy/)
    await page.getByRole('radio', { name: 'Just this payment' }).check()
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
    await expect(page.getByRole('row', { name: /Swiggy.*Zebra crossing party\s*·\s*UPI/ })).toHaveCount(1)

    // The line as printed, the key and the figures are as they were.
    const noted = await app.api.get(`/transactions/${swiggy.id}`)
    expect(noted.note).toBe('Zebra crossing party')
    expect(noted.raw_description).toBe(swiggy.raw_description)
    expect(noted.counterparty_key).toBe(swiggy.counterparty_key)
    expect(await figures()).toEqual(before)

    // The palette finds the payment by the note, and the Ledger search lists it.
    await open(page, '/month')
    await page.keyboard.press('Control+K')
    await page.getByRole('combobox', { name: 'Search' }).fill('zebra crossing')
    await page.getByRole('option', { name: /Swiggy/ }).click()
    await expect(page.getByText('As printed on the statement')).toBeVisible()
    await expect(panel).toContainText(swiggy.raw_description)
    await expect(panel).toContainText('Zebra crossing party')
    await page.keyboard.press('Escape')
    await open(page, '/ledger?q=zebra')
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
// answer in To sort, and until then it is not sorted, in every figure and every list. The same
// holds looking at all accounts and at each account alone: the debit's account loses the amount
// from its unsorted money and its Out, the credit's account loses it from its In, and the screens
// agree with each other before and after.
const WHICH = [['all accounts', null], ['the account that paid', 'debit'], ['the account that received', 'credit']]

for (const [title, side] of WHICH) {
  test.describe(`J2 numbers agree while a transfer waits for an answer (${title})`, () => {
    test.use({ modelMode: 'none' })

    /** The unsorted money as the Dashboard, the Money Map row and the Transactions list behind it state it. */
    async function unsortedEverywhere(page) {
      await open(page, '/month')
      // The figures arrive after the heading: wait for the headline before judging a link absent.
      await expect(page.getByText(/you (kept|went over by)|spent\s+₹[\d,]+\s+more than came in|No money came in/).first()).toBeVisible()
      const link = page.getByRole('link', { name: /(aren't|isn't) sorted yet/i })
      const dashboard = (await link.count()) > 0 ? firstRupees(await link.innerText()) : 0

      await open(page, '/insights')
      const row = (await breakdownRows(page)).find((r) => /^uncategori[sz]ed$/i.test(r.label))
      let moneyMap = 0
      let behind = 0
      if (row) {
        moneyMap = row.amount
        await row.item.getByRole('button').click()
        await row.item.getByRole('link', { name: /View payments/ }).click()
        await expect(page).toHaveURL(/#\/ledger/)
        await waitForRows(page)
        const summary = page.getByText(/payments? · ₹[\d,]+ out/)
        await expect(summary).toBeVisible()
        behind = rupeeFigures(await summary.first().innerText())[0]
      }
      return { dashboard, moneyMap, behind }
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

    async function answer(page, amount, payee, held, view) {
      const before = await unsortedEverywhere(page)
      expect(before, 'the three screens agree before the answer').toEqual({ dashboard: before.dashboard, moneyMap: before.dashboard, behind: before.dashboard })
      const drop = drops(amount)
      if (drop.unsorted) expect(before.dashboard, `the ${amount} waits for an answer, so it is unsorted`).toBeGreaterThanOrEqual(amount)

      await open(page, '/sort')
      await skipToPayment(page, payee)
      await page.keyboard.press('1')
      await page.keyboard.press('Enter')
      await expect(page.getByRole('status').filter({ hasText: 'Paired, so neither counts as spending or income.' })).toBeVisible()

      const after = await unsortedEverywhere(page)
      expect(after, 'the three screens agree after it').toEqual({ dashboard: after.dashboard, moneyMap: after.dashboard, behind: after.dashboard })
      expect(after.dashboard, 'the pair takes its amount out of the unsorted figure of the account that paid').toBe(before.dashboard - drop.unsorted)
      // And out of In and Out, which add up to what they did before around it.
      const verdict = await view.insights()
      expect(verdict.money_out).toBeCloseTo(held.money_out - drop.out, 2)
      expect(verdict.money_in).toBeCloseTo(held.money_in - drop.in, 2)
      expect(verdict.kept).toBeCloseTo(held.kept + drop.out - drop.in, 2)
    }

    test('the Dashboard, Money Map and the payments behind it agree before and after the pair is made', async ({ page, app }) => {
      await uploadTransferFixtures(app.api)
      const all = await app.api.get('/transactions?include=annotation&limit=1000')
      const lone = all.find((t) => t.debit_credit === 'debit' && t.amount === 7000)
      const arrived = all.find((t) => t.debit_credit === 'credit' && t.amount === 7000)
      expect(lone.transfer, 'nothing pairs without a sign').toBeNull()
      expect(lone.account_id).not.toBe(arrived.account_id)

      const view = await lookAt(page, app, side === 'credit' ? arrived : lone)
      const held = await view.insights()
      await answer(page, 7000, /^Payment to .*quartz infra/i, held, view)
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
      await open(page, '/ledger?month=2026-10&category=Uncategorized')
      // This link names no account, so it shows every account whichever the filter was: both sides of the pair.
      const waiting = page.getByRole('row').filter({ hasText: 'Not sorted - maybe a move between your accounts' })
      await expect(waiting).toHaveCount(2)
      await expect(waiting.filter({ hasText: 'Guess was Transfers › Peer Transfer' })).toHaveCount(2)

      // That link cleared the account filter: look at the account this run is about from here on,
      // from a page whose address no longer names a slice (a reload would read the link again).
      await open(page, '/month')
      const view = await lookAt(page, app, side === 'credit' ? arrived : lone)
      const held = await view.insights()
      await answer(page, 25000, /^Payment to .*abhi b/i, held, view)
    })
  })
}
