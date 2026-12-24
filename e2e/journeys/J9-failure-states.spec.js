// J9 - Failure states. When the API fails, a data block says it could not load,
// with a Retry that works once the API answers again. It never shows its empty
// state, because "No transactions" and "Nothing here yet" tell a person with a
// full ledger that their data is gone.
import { test, expect } from '../fixtures.js'
import { open, openSettingsView, waitForRows, pressShellButton } from '../lib/ui.js'

/**
 * Make every request whose URL matches `pattern` fail with a 503, until `heal()`.
 * The browser reports a 503 as an HTTP error, which this suite fails on unless
 * it is listed, so the test lists it.
 */
async function breakApi(page, tolerate, pattern) {
  let broken = true
  tolerate(pattern, 503)
  await page.route(pattern, (route) =>
    broken ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: 'down for the test' }) }) : route.fallback(),
  )
  return { heal: () => { broken = false } }
}

const alertWith = (page, text) => page.getByRole('alert').filter({ hasText: text })
// The toast area is an alert region that is always on the page, empty until a toast shows.
const failures = (page) => page.getByRole('alert').filter({ hasText: /Couldn't/ })

test.describe('J9 failure states', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  test('This month says it could not load, never "Welcome", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/insights/)
    await page.goto('/#/month')
    await expect(alertWith(page, "Couldn't load your month.")).toBeVisible()
    await expect(page.getByText(/Welcome!/)).toHaveCount(0)
    await expect(page.getByText('Drop your statement here')).toHaveCount(0)

    api.heal()
    await alertWith(page, "Couldn't load your month.").getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByRole('region', { name: 'Spent' })).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  test('the checklist of This month that fails says so in its own place while the figures stay', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/months\/\d{4}-\d{2}$/)
    await open(page, '/month')
    await expect(alertWith(page, "Couldn't load whether this month can be closed.")).toBeVisible()
    await expect(page.getByRole('region', { name: 'Spent' })).toBeVisible()
    await expect(page.getByText('Left', { exact: true }).first()).toBeVisible()
    // With the checklist unknown the month cannot be closed from here.
    await expect(page.getByRole('button', { name: /^Close / })).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(failures(page)).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Check them' })).toBeVisible()
  })

  test('Transactions says the list could not load, never "No payments", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/transactions(\?|$)/)
    // The page waits for the accounts and months before it asks for its list, so
    // it asks once. Hold the accounts back: a page that asked early would have
    // asked, and failed, before they came, and would ask again after them.
    await page.route(/\/api\/accounts$/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 600))
      await route.fallback()
    })
    const lists = []
    page.on('request', (request) => {
      if (/\/api\/transactions\?/.test(request.url())) lists.push(request.url())
    })
    await page.goto('/#/transactions')
    await expect(alertWith(page, "Couldn't load your transactions.")).toBeVisible()
    await expect(page.getByText('No transactions')).toHaveCount(0)
    // One failed ask, not one before the accounts arrived and another after.
    expect(lists).toHaveLength(1)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByRole('row').nth(1)).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
    expect(lists).toHaveLength(2)
  })

  test('Check says the list could not load, never "all done", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/annotations\/review-queue(\?|$)/)
    await page.goto('/#/check')
    await expect(alertWith(page, "Couldn't load your transactions to check.")).toBeVisible()
    await expect(page.getByText('Nothing to check')).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByRole('heading', { level: 1, name: /transactions? to check$/ })).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  // The pages that ask for "the period" used to ask once with no month and again when the
  // ledger (accounts and months) arrived and chose one. The second answer replaced the first, so a
  // person (or a test) holding the error saw its Retry vanish.
  // The last word of each row is what the question asked again must still carry: the period.
  for (const [name, route, text, pattern, period] of [
    ['This month', '/#/month', "Couldn't load your month.", /\/api\/insights/, 'month='],
    ['Money Map', '/#/money-map', "Couldn't load your money map.", /\/api\/insights/, 'months=12'],
    ['Transactions', '/#/transactions', "Couldn't load your transactions.", /\/api\/transactions(\?|$)/, 'month='],
  ]) {
    test(`${name} asks once, so a slow account list never replaces its error`, async ({ page, tolerate }) => {
      const asked = []
      page.on('request', (request) => { if (pattern.test(request.url())) asked.push(request.url()) })
      const api = await breakApi(page, tolerate, pattern)
      await page.route(/\/api\/accounts(\?|$)/, async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        await route.fallback()
      })
      const accountList = page.waitForResponse(/\/api\/accounts(\?|$)/)
      await page.goto(route)
      await expect(alertWith(page, text)).toBeVisible()
      api.heal()
      // The account list arrives and the app settles; nothing may ask again on its own.
      await accountList
      await page.waitForLoadState('networkidle')
      expect(asked).toHaveLength(1)
      await expect(alertWith(page, text)).toBeVisible()
      await alertWith(page, text).getByRole('button', { name: 'Retry' }).click()
      await expect(alertWith(page, text)).toHaveCount(0)
      expect(asked).toHaveLength(2)
      expect(asked[1]).toContain(period)
    })
  }

  test('People says the list could not load, never "No people yet", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/people/)
    await page.goto('/#/people')
    await expect(alertWith(page, "Couldn't load your people.")).toBeVisible()
    await expect(page.getByText('No people yet')).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText('Neha Gupta').first()).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  test('Groups says the list could not load, never "No groups yet", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/groups/)
    await page.goto('/#/people/groups')
    await expect(alertWith(page, "Couldn't load your groups.")).toBeVisible()
    await expect(page.getByText('No groups yet')).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText('Goa trip with Rahul & Neha')).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  test('Statements says the statement list could not load, never "No statements yet", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/statements(\?|$)/)
    await page.goto('/#/statements')
    await expect(alertWith(page, "Couldn't load your statements.")).toBeVisible()
    await expect(page.getByText(/No statements yet/)).toHaveCount(0)
    // One message, not one here and another in the page frame.
    await expect(failures(page)).toHaveCount(1)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(failures(page)).toHaveCount(0)
    await expect(page.getByRole('list', { name: /^Statements in / }).getByRole('listitem').first()).toBeVisible()
  })

  test('Settings says a tab could not load its rules, never "No rules yet", and recovers', async ({ page, tolerate, app }) => {
    // A rule of the user's own, so that the recovered list differs from the empty one.
    await app.api.post('/rules', { pattern: 'bookstore', category: 'Shopping', subcategory: 'General Retail' })
    const api = await breakApi(page, tolerate, /\/api\/rules(\?|$)/)
    await openSettingsView(page, 'Payees and rules')
    await expect(alertWith(page, "Couldn't load your rules.")).toBeVisible()
    await expect(page.getByText(/No rules yet/)).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText('"bookstore"')).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  test('Settings does not show default values when the settings could not load', async ({ page, tolerate }) => {
    const developer = page.getByRole('switch', { name: 'Developer mode' })
    const api = await breakApi(page, tolerate, /\/api\/config$/)
    await page.goto('/#/settings/categorising')
    await expect(alertWith(page, "Couldn't load your settings.")).toBeVisible()
    await expect(developer).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(developer).toBeAttached()
  })

  test('the search says it could not search, quietly, and Retry works', async ({ page, tolerate }) => {
    await open(page, '/month')
    const api = await breakApi(page, tolerate, /\/api\/transactions\?q=/)
    await pressShellButton(page, 'Search')
    await page.getByRole('combobox', { name: 'Search' }).fill('swiggy')
    await expect(page.getByText("Couldn't search just now.")).toBeVisible()
    await expect(page.getByText('No matches.')).toHaveCount(0)

    api.heal()
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByRole('option', { name: /Swiggy/ }).first()).toBeVisible()
  })

  test('an unknown address says the page is not found, and links home', async ({ page }) => {
    await page.goto('/#/nope')
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible()
    await page.getByRole('link', { name: 'Back to This month' }).click()
    await expect(page.getByRole('heading', { level: 1, name: /^(This month|[A-Z][a-z]+)$/ })).toBeVisible()
  })

  test('closing a payment opened from the search waits for a slow list and lands on its row', async ({ page, app }) => {
    // A payment in an older month than the ledger opens on, so the link changes the month and the list reloads.
    const all = await app.api.get('/transactions')
    const oldest = [...all].sort((a, b) => String(a.txn_date).localeCompare(String(b.txn_date)))[0]
    expect(String(oldest.txn_date).slice(0, 7), 'a payment outside the opening month').not.toBe('2026-11')
    let lists = 0
    await page.route(/\/api\/transactions(\?|$)/, async (route) => {
      lists += 1
      // Only the reload after the link is slow: the page has settled on its first list by then.
      if (lists > 1) await new Promise((resolve) => setTimeout(resolve, 2500))
      await route.fallback()
    })
    await open(page, '/transactions')
    await waitForRows(page)
    await page.goto(`/#/transactions?txn=${oldest.id}`)
    const drawer = page.getByRole('dialog')
    await expect(drawer).toBeVisible()
    // Close it while the new month's list is still on its way.
    await page.keyboard.press('Escape')
    await expect(drawer).toHaveCount(0)
    await waitForRows(page)
    await expect(page.locator(`[data-txn-id="${oldest.id}"]`).locator('xpath=ancestor::tr')).toBeFocused()
  })
})

test.describe('J9 failure states of the changes and the year', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  for (const [name, route] of [['This month', '/month/2026-10'], ['the summary', '/month/2026-10/summary']]) {
    test(`${name} says it could not load what changed, keeps its figures, and recovers`, async ({ page, tolerate }) => {
      const api = await breakApi(page, tolerate, /\/api\/months\/\d{4}-\d{2}\/changes/)
      await page.goto(`/#${route}`)
      await expect(alertWith(page, "Couldn't load what changed.")).toBeVisible()
      await expect(page.getByRole('region', { name: /^(Since |Worth a look)/ })).toHaveCount(0)
      await expect(page.getByText('Spent', { exact: true }).first()).toBeVisible()

      api.heal()
      await alertWith(page, "Couldn't load what changed.").getByRole('button', { name: 'Retry' }).click()
      await expect(page.getByRole('region', { name: 'Since September' })).toBeVisible()
      await expect(failures(page)).toHaveCount(0)
    })
  }

  for (const [name, text, pattern] of [
    ['the list of years', "Couldn't load your years.", /\/api\/years$/],
    ['one year', "Couldn't load that year.", /\/api\/years\/2026-27$/],
  ]) {
    test(`the year page without ${name} says so, never that there is no year, and recovers`, async ({ page, tolerate }) => {
      const api = await breakApi(page, tolerate, pattern)
      await page.goto('/#/money-map/year')
      await expect(alertWith(page, text)).toBeVisible()
      await expect(page.getByText(/No year to show yet|There are no transactions for that year/)).toHaveCount(0)

      api.heal()
      await alertWith(page, text).getByRole('button', { name: 'Retry' }).click()
      await expect(page.getByRole('region', { name: 'For your tax papers' })).toBeVisible()
      await expect(failures(page)).toHaveCount(0)
    })
  }
})
