// J9 - Failure states. When the API fails, a data block says it could not load,
// with a Retry that works once the API answers again. It never shows its empty
// state, because "No transactions" and "Nothing here yet" tell a person with a
// full ledger that their data is gone.
import { test, expect } from '../fixtures.js'
import { open, openSettingsTab, waitForRows } from '../lib/ui.js'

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

  test('Dashboard says it could not load, never "Welcome", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/insights/)
    await page.goto('/#/dashboard')
    await expect(alertWith(page, "Couldn't load your dashboard.")).toBeVisible()
    await expect(page.getByText(/Welcome!/)).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Load demo data' })).toHaveCount(0)

    api.heal()
    await alertWith(page, "Couldn't load your dashboard.").getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByRole('heading', { name: 'Your money at a glance' })).toBeVisible()
    await expect(page.getByText('Needs your attention')).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  test('a Dashboard block that fails says so in its own place while the rest stays', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/annotations\/accuracy/)
    await open(page, '/dashboard')
    await expect(alertWith(page, "Couldn't load the accuracy figures.")).toBeVisible()
    await expect(page.getByText('Needs your attention')).toBeVisible()
    await expect(page.getByText(/Not enough answers yet/)).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(failures(page)).toHaveCount(0)
    await expect(page.getByText('Where your help matters most')).toBeVisible()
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
    await expect(alertWith(page, "Couldn't load your payments.")).toBeVisible()
    await expect(page.getByText('No payments')).toHaveCount(0)
    // One failed ask, not one before the accounts arrived and another after.
    expect(lists).toHaveLength(1)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByRole('row').nth(1)).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
    expect(lists).toHaveLength(2)
  })

  test('Teach Me says the list could not load, never "all done", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/annotations\/review-queue(\?|$)/)
    await page.goto('/#/review')
    await expect(alertWith(page, "Couldn't load your review list.")).toBeVisible()
    await expect(page.getByText("You're all done!")).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByRole('group', { name: /^Payment to / })).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  test('Money Map says it could not load, never "Nothing here yet", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/insights/)
    await page.goto('/#/insights')
    await expect(alertWith(page, "Couldn't load your Money Map.")).toBeVisible()
    await expect(page.getByText(/Nothing here yet/)).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText(/Where it went/)).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  // The pages that ask for "the period" used to ask once with no month and again when the
  // ledger (accounts and months) arrived and chose one. The second answer replaced the first, so a
  // person (or a test) holding the error saw its Retry vanish.
  for (const [name, route, text, pattern] of [
    ['Money Map', '/#/insights', "Couldn't load your Money Map.", /\/api\/insights/],
    ['Dashboard', '/#/dashboard', "Couldn't load your dashboard.", /\/api\/insights/],
    ['Transactions', '/#/transactions', "Couldn't load your payments.", /\/api\/transactions(\?|$)/],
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
      expect(asked[1]).toContain('month=')
    })
  }

  test('People says the list could not load, never "No people yet", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/people/)
    await page.goto('/#/people')
    await expect(alertWith(page, "Couldn't load your people.")).toBeVisible()
    await expect(page.getByText('No people yet')).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText('Neha Gupta')).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  test('Groups says the list could not load, never "No groups yet", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/groups/)
    await page.goto('/#/groups')
    await expect(alertWith(page, "Couldn't load your groups.")).toBeVisible()
    await expect(page.getByText('No groups yet')).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText('Goa trip with Rahul & Neha')).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  test('Add Statement says the statement list could not load, never "No statements yet", and recovers', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/statements(\?|$)/)
    await page.goto('/#/upload')
    await expect(alertWith(page, "Couldn't load your statements.")).toBeVisible()
    await expect(page.getByText(/No statements yet/)).toHaveCount(0)
    // One message, not one here and another in the page frame.
    await expect(failures(page)).toHaveCount(1)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(failures(page)).toHaveCount(0)
    // The statements list, not the books above it.
    await expect(page.getByRole('table').filter({ has: page.getByRole('columnheader', { name: 'Balanced' }) })).toBeVisible()
  })

  test('Settings says a tab could not load its rules, never "No rules yet", and recovers', async ({ page, tolerate, app }) => {
    // A rule of the user's own, so that the recovered list differs from the empty one.
    await app.api.post('/rules', { pattern: 'bookstore', category: 'Shopping', subcategory: 'General Retail' })
    const api = await breakApi(page, tolerate, /\/api\/rules(\?|$)/)
    await openSettingsTab(page, 'Rules')
    await expect(alertWith(page, "Couldn't load your rules.")).toBeVisible()
    await expect(page.getByText(/No rules yet/)).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText('"bookstore"')).toBeVisible()
    await expect(failures(page)).toHaveCount(0)
  })

  test('Settings does not show default values when the settings could not load', async ({ page, tolerate }) => {
    const api = await breakApi(page, tolerate, /\/api\/config$/)
    await page.goto('/#/settings')
    await expect(alertWith(page, "Couldn't load your settings.")).toBeVisible()
    await expect(page.getByText('Developer mode')).toHaveCount(0)

    api.heal()
    await failures(page).getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByText('Developer mode')).toBeVisible()
  })

  test('the search says it could not search, quietly, and Retry works', async ({ page, tolerate }) => {
    await open(page, '/dashboard')
    const api = await breakApi(page, tolerate, /\/api\/transactions\?q=/)
    await page.getByRole('button', { name: 'Search' }).click()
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
    await page.getByRole('link', { name: 'Back to the Dashboard' }).click()
    await expect(page.getByRole('heading', { name: 'Your money at a glance' })).toBeVisible()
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
