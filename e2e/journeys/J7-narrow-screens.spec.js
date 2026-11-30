// J7 - Narrow screens. The suite runs at 1440, 768 and 390 (playwright.config.js), and this
// journey holds what a narrower window must not lose: nothing scrolls sideways at page level,
// every list still shows the amount of each of its rows, and the pieces that sit in a row with
// others (the checkbox, the search box, the top bar) are where a person expects them.
// The checks hold at every width, so they run in every project.
import { test, expect } from '../fixtures.js'
import { open, sectionOf } from '../lib/ui.js'

/** The main screens, each with the route that opens it. */
const SCREENS = [
  ['Dashboard', '/dashboard'],
  ['Transactions', '/transactions'],
  ['Teach Me', '/review'],
  ['Groups', '/groups'],
  ['People', '/people'],
  ['Add Statement', '/upload'],
  ['Money Map', '/insights'],
  ['Settings', '/settings'],
]

test.describe('J7 narrow screens', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  async function noSidewaysScroll(page) {
    // The window's width is what the page may fill: the shell scrolls inside <main>, so both are checked.
    await expect.poll(() => page.getByRole('main').evaluate((el) => el.scrollWidth - el.clientWidth), 'main scrolls sideways by').toBe(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 'the page scrolls sideways by').toBe(0)
  }

  for (const [name, route] of SCREENS) {
    test(`${name} does not scroll sideways`, async ({ page }) => {
      await open(page, route)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await noSidewaysScroll(page)

      if (name === 'Settings') {
        // Each tab is a screen of its own.
        for (const tab of await page.getByRole('tab').all()) {
          await tab.click()
          await expect(tab).toHaveAttribute('aria-selected', 'true')
          await noSidewaysScroll(page)
        }
      }
      if (name === 'Groups') {
        await page.getByRole('button', { name: /^Expand/ }).first().click()
        await noSidewaysScroll(page)
      }
    })
  }

  /**
   * The rows that show no rupee amount a person can see: none in the row, or one that sits outside
   * the window, or one a scroll box cuts off.
   */
  function rowsWithoutAmount(rows) {
    return rows.evaluateAll((els) => {
      const rupee = /₹\s*\d/
      const shown = (node) => {
        const box = node.getBoundingClientRect()
        if (box.width < 2 || box.height < 2) return false
        if (box.left < -0.5 || box.right > innerWidth + 0.5) return false
        for (let up = node.parentElement; up && up !== document.body; up = up.parentElement) {
          if (getComputedStyle(up).overflowX === 'visible') continue
          const edge = up.getBoundingClientRect()
          if (box.left < edge.left - 0.5 || box.right > edge.right + 0.5) return false
        }
        return true
      }
      return els.flatMap((row, i) => {
        const holders = [...row.querySelectorAll('*')].filter((n) => [...n.childNodes].some((c) => c.nodeType === 3 && rupee.test(c.nodeValue)))
        return holders.some(shown) ? [] : [`row ${i + 1}: ${row.innerText.replace(/\s+/g, ' ').slice(0, 70)}`]
      })
    })
  }

  /** Every row of a list must show its amount, and the list must have rows to judge. */
  async function expectAmounts(rows, what) {
    await expect(rows.first(), `${what} has rows`).toBeVisible()
    expect(await rowsWithoutAmount(rows), `${what}: rows with no amount in view`).toEqual([])
  }

  test('Dashboard shows an amount on every row of its lists', async ({ page }) => {
    await open(page, '/dashboard')
    await expectAmounts(sectionOf(page, /^Spoken for each month/).locator('ul > li'), 'Spoken for each month')
    await expectAmounts(sectionOf(page, /^Where \w+'s money went/).locator('ul > li'), 'Where the money went')
  })

  test('Transactions shows the amount of every payment', async ({ page }) => {
    await open(page, '/transactions')
    const rows = page.getByRole('table', { name: 'Transactions' }).locator('tbody tr')
    await expectAmounts(rows, 'the ledger')
    expect(await rows.count(), 'the demo ledger has a page of payments').toBeGreaterThan(20)
  })

  test('Teach Me shows the amount of the payment in the card', async ({ page }) => {
    await open(page, '/review')
    await expectAmounts(page.getByRole('group', { name: /^Payment (to|from) / }), 'the card')
  })

  test('Groups shows the amounts of a group and of each payment in it', async ({ page }) => {
    await open(page, '/groups')
    const group = page.getByRole('button', { name: /^Expand/ }).first()
    await expect(page.getByText(/Your share ₹/)).toBeVisible()
    await group.click()
    await expectAmounts(page.getByRole('main').locator('ul > li').filter({ has: page.getByRole('button', { name: /^Remove .* from group$/ }) }), 'the payments in a group')
  })

  test('People shows what each person sent and received', async ({ page }) => {
    await open(page, '/people')
    await expectAmounts(page.getByRole('table', { name: 'People' }).locator('tbody tr'), 'People')
  })

  test('Add Statement shows the balance of each account and the moves between them', async ({ page }) => {
    await open(page, '/upload')
    await expectAmounts(page.getByRole('table', { name: 'Your books' }).locator('tbody tr'), 'the books')
    await expectAmounts(sectionOf(page, /^Moved between your accounts/).locator('ul > li'), 'the moves between accounts')
  })

  test('Money Map shows an amount on every row of its lists', async ({ page }) => {
    await open(page, '/insights')
    await expectAmounts(sectionOf(page, /^What changed vs/).locator('ul > li'), 'What changed')
    await expectAmounts(sectionOf(page, /^Where it went/).locator(':scope > ul > li'), 'Where it went')
    await expectAmounts(page.getByRole('table', { name: 'Monthly charges' }).locator('tbody tr'), 'Monthly charges')
    await expectAmounts(page.getByRole('table', { name: /^Top payees/ }).locator('tbody tr'), 'Top payees')
  })

  test('the ledger checkbox sits level with the first line of its payment', async ({ page }) => {
    await open(page, '/transactions')
    await expect(page.getByRole('checkbox', { name: 'Select payment' }).first()).toBeVisible()
    const gaps = await page.getByRole('table', { name: 'Transactions' }).locator('tbody tr').evaluateAll((rows) =>
      rows.slice(0, 6).map((row) => {
        const box = row.querySelector('input[type="checkbox"]').getBoundingClientRect()
        const title = row.querySelector('[data-txn-id]')
        // The first line of the payee's name, not the block that holds the note and the category too.
        const line = document.createRange()
        line.selectNodeContents(title)
        const first = line.getClientRects()[0]
        return Math.abs((box.top + box.bottom) / 2 - (first.top + first.bottom) / 2)
      }))
    expect(Math.max(...gaps), 'pixels between the middle of the checkbox and of the first line').toBeLessThanOrEqual(5)
  })

  test('the search box and the filter button both fit in the window', async ({ page }) => {
    await open(page, '/transactions')
    const width = page.viewportSize().width
    const search = await page.getByRole('searchbox').boundingBox()
    expect(search.x, 'the search box starts inside the window').toBeGreaterThanOrEqual(0)
    expect(search.x + search.width, 'the search box ends inside the window').toBeLessThanOrEqual(width)
    // Wide enough to read what is typed into it.
    expect(search.width).toBeGreaterThanOrEqual(Math.min(160, width / 2))
    // Whatever opens the filters is not pushed out of the window either.
    const refresh = await page.getByRole('button', { name: 'Refresh' }).boundingBox()
    expect(refresh.x + refresh.width, 'the refresh button ends inside the window').toBeLessThanOrEqual(width)
    await noSidewaysScroll(page)
  })

  // At the widest layout the filters are one row, with nothing dropped onto a line of its own (the
  // refresh button once did, when the column was a little narrower than its controls).
  test('the ledger filters sit on one row at 1440', async ({ page }) => {
    test.skip(page.viewportSize().width < 1440, 'the filters live in a sheet below 1024 and may wrap between')
    await open(page, '/transactions')
    const tops = []
    for (const control of [
      page.getByRole('searchbox'),
      page.getByRole('combobox', { name: 'Account' }),
      page.getByRole('combobox', { name: 'Period' }),
      page.getByLabel('Maximum amount'),
      page.getByRole('button', { name: 'Source' }),
      page.getByRole('button', { name: 'Category' }),
      page.getByRole('button', { name: 'Refresh' }),
    ]) tops.push(Math.round((await control.boundingBox()).y))
    expect(new Set(tops).size, `the filter controls start at ${tops}`).toBe(1)
    // Nothing else of the bar hangs below them: the next thing is the table.
    const bottom = (await page.getByRole('button', { name: 'Category' }).boundingBox())
    const table = await page.getByRole('table', { name: 'Transactions' }).boundingBox()
    expect(table.y - (bottom.y + bottom.height), 'space between the filters and the table').toBeLessThan(24)
  })

  // The top bar and the page share one column (Page's COLUMN), so on every screen the bar's last
  // control ends where the page's content ends, and from 1024px the search starts where the title does.
  for (const [name, route] of SCREENS) {
    test(`the top bar lines up with ${name}`, async ({ page }) => {
      await open(page, route)
      const heading = page.getByRole('main').getByRole('heading', { level: 1 })
      const header = await heading.locator('xpath=../..').boundingBox()
      const amounts = await page.getByRole('banner').getByRole('button', { name: /amounts/i }).boundingBox()
      expect(amounts.x + amounts.width, 'the top bar ends where the page content ends').toBeCloseTo(header.x + header.width, 0)
      if (page.viewportSize().width >= 1024) {
        const search = await page.getByRole('banner').getByRole('button', { name: 'Search' }).boundingBox()
        expect(search.x, 'the search starts where the title starts').toBeCloseTo((await heading.boundingBox()).x, 0)
      }
    })
  }
})
