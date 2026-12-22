// J7 - Narrow screens. The suite runs at 1440, 768 and 390 (playwright.config.js), and this
// journey holds what a narrower window must not lose: nothing scrolls sideways at page level,
// every list still shows the amount of each of its rows, and the pieces that sit in a row with
// others (the checkbox, the search box, the menu) are where a person expects them.
// The checks hold at every width, so they run in every project.
import { test, expect } from '../fixtures.js'
import { goTo, open, sectionOf } from '../lib/ui.js'

/** The main screens, each with the route that opens it. */
const SCREENS = [
  ['This month', '/month'],
  ['Money Map', '/money-map'],
  ['Transactions', '/transactions'],
  ['Check', '/check'],
  ['More', '/more'],
  ['Groups', '/people/groups'],
  ['People', '/people'],
  ['Statements', '/statements'],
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

  // Every route a bookmark or an older version may hold still arrives, with its query.
  for (const [from, to] of [
    ['/dashboard', '/month'], ['/insights?month=2026-10', '/money-map/2026-10'], ['/review', '/check'], ['/sort', '/check'],
    ['/transactions?month=2026-10', '/transactions?month=2026-10'], ['/ledger?month=2026-10&category=Uncategorized', '/transactions?month=2026-10&category=Uncategorized'],
    ['/upload', '/statements'], ['/groups?x=1', '/people/groups?x=1'], ['/settings', '/settings/model'], ['/settings?tab=ai', '/settings/model'],
    ['/settings?tab=general', '/settings/developer'], ['/settings?tab=teach', '/settings/sorting'],
  ]) {
    test(`the old route ${from} opens ${to}`, async ({ page }) => {
      await page.goto(`/#${from}`)
      await expect(page).toHaveURL(new RegExp(`#${to.replace(/[?/]/g, '\\$&')}$`))
      await expect(page.getByRole('main')).toBeVisible()
    })
  }

  for (const [name, route] of SCREENS) {
    test(`${name} does not scroll sideways`, async ({ page }) => {
      await open(page, route)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await noSidewaysScroll(page)

      if (name === 'Settings') {
        // Each view is a screen of its own.
        const list = page.getByRole('navigation', { name: 'Settings' })
        for (const view of await list.getByRole('link').all()) {
          await view.click()
          await expect(view).toHaveAttribute('aria-current', 'page')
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

  test('This month shows an amount on every row of its lists', async ({ page }) => {
    await open(page, '/month')
    await expectAmounts(sectionOf(page, /^Spoken for each month/).locator(':scope > ul > li'), 'Spoken for each month')
    await expectAmounts(sectionOf(page, /^Where it went/).locator(':scope > ul > li'), 'Where it went')
  })

  test('Money Map shows an amount on every row of its lists', async ({ page }) => {
    await open(page, '/money-map')
    await expectAmounts(sectionOf(page, /^Where it went/).locator(':scope > ul > li'), 'Where it went')
    await expectAmounts(sectionOf(page, /^Top payees/).locator(':scope > ul > li'), 'Top payees')
    await expectAmounts(sectionOf(page, /^Kept each month/).locator(':scope > ul > li'), 'Kept each month')
  })

  test('the month summary shows an amount on every row of its lists', async ({ page, app }) => {
    const { month } = await app.api.get('/insights')
    await open(page, `/month/${month}/summary`)
    await expectAmounts(sectionOf(page, /^Where it went/).locator('ul > li'), 'Where it went')
    await expectAmounts(sectionOf(page, /^Spoken for each month/).locator('ul > li'), 'Spoken for each month')
  })

  test('Transactions shows the amount of every payment', async ({ page }) => {
    await open(page, '/transactions')
    const rows = page.getByRole('table', { name: 'Payments' }).locator('tbody tr')
    await expectAmounts(rows, 'the ledger')
    expect(await rows.count(), 'the demo ledger has a page of payments').toBeGreaterThan(20)
  })

  test('Check shows the amount of the payment in the card', async ({ page }) => {
    await open(page, '/check')
    await expectAmounts(page.getByRole('group', { name: /^Payment (to|from) / }), 'the card')
  })

  // An amount in the queue is one line at every width, even a lakh or more: it never breaks at a comma.
  for (const width of [1024, 1440, 390]) {
    test(`no amount in the Check queue wraps at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await open(page, '/check')
      const card = page.getByRole('group', { name: /^Payment (to|from) / })
      await expect(card).toBeVisible()
      let panel = page.getByRole('complementary', { name: 'Queue' })
      if (width < 1024) {
        await page.getByRole('button', { name: 'Queue' }).click()
        panel = page.getByRole('dialog')
      }
      const list = panel.getByRole('list', { name: 'Payments in this session' })
      await expect(list.getByRole('button').first()).toBeVisible()
      const wrapped = await list.getByRole('button').evaluateAll((buttons) => buttons.flatMap((b) => {
        const el = [...b.querySelectorAll('span')].reverse().find((n) => /₹/.test(n.textContent) && !n.querySelector('span'))
        if (!el) return []
        const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || el.getBoundingClientRect().height
        const box = el.getBoundingClientRect()
        const row = b.getBoundingClientRect()
        return box.height > lineHeight * 1.2 || box.right > row.right + 0.5 ? [el.textContent] : []
      }))
      expect(wrapped, 'queue amounts that wrap or leave their row').toEqual([])
    })
  }

  for (const width of [1024, 1100]) {
    test(`every button of the Check card sits inside the card at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await open(page, '/check')
      const card = page.getByRole('group', { name: /^Payment (to|from) / })
      await expect(card.getByRole('button', { name: /^Undo/ })).toBeVisible()
      const outside = await card.evaluate((root) => {
        const frame = root.getBoundingClientRect()
        return [...root.querySelectorAll('button')].filter((b) => b.getClientRects().length > 0).flatMap((b) => {
          const box = b.getBoundingClientRect()
          return box.left < frame.left - 0.5 || box.right > frame.right + 0.5 ? [`${b.getAttribute('aria-label') || b.textContent.trim()} ${Math.round(box.left)}-${Math.round(box.right)} vs ${Math.round(frame.left)}-${Math.round(frame.right)}`] : []
        })
      })
      expect(outside, 'buttons past the card edge').toEqual([])
    })
  }

  test('Groups shows the amounts of a group and of each payment in it', async ({ page }) => {
    await open(page, '/people/groups')
    const group = page.getByRole('button', { name: /^Expand/ }).first()
    await expect(page.getByText(/Your share ₹/)).toBeVisible()
    await group.click()
    await expectAmounts(page.getByRole('main').locator('ul > li').filter({ has: page.getByRole('button', { name: /^Remove .* from group$/ }) }), 'the payments in a group')
  })

  test('People shows what each person sent and received', async ({ page }) => {
    await open(page, '/people')
    await expectAmounts(page.getByRole('table', { name: 'People' }).locator('tbody tr'), 'People')
  })

  test('Statements shows the balance of each account and the moves between them', async ({ page }) => {
    await open(page, '/statements')
    await expectAmounts(page.getByRole('table', { name: 'Your books' }).locator('tbody tr'), 'the books')
    await expectAmounts(sectionOf(page, /^Moved between your accounts/).locator('ul > li'), 'the moves between accounts')
  })

  test('the ledger checkbox sits level with the first line of its payment', async ({ page }) => {
    await open(page, '/transactions')
    await expect(page.getByRole('checkbox', { name: 'Select payment' }).first()).toBeVisible()
    const gaps = await page.getByRole('table', { name: 'Payments' }).locator('tbody tr').evaluateAll((rows) =>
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

  // The filters are one row from 1280px up, with nothing dropped onto a line of its own (the
  // refresh button once did, and at 1280 the category filter did). The desktop project resizes its
  // window to each width, so the three widths a laptop and a monitor have are all held.
  const rowOf = async (controls) => Promise.all(controls.map(async (control) => Math.round((await control.boundingBox()).y)))

  test('the ledger filters sit on one row at 1440, 1366 and 1280, with and without the source filter', async ({ page, app }) => {
    test.skip(page.viewportSize().width < 1440, 'the filters live in a sheet below 1024 and the desktop project covers the wide widths')
    // The source filter is dev mode only: the widest bar (dev mode on) and the usual one (off) both keep to one row.
    for (const [width, devMode] of [1440, 1366, 1280].flatMap((w) => [[w, true], [w, false]])) {
      await app.api.put('/config', { dev_mode: devMode })
      await page.setViewportSize({ width, height: 900 })
      await open(page, '/transactions')
      const controls = [
        page.getByRole('searchbox'),
        page.getByRole('combobox', { name: 'Account' }),
        page.getByRole('combobox', { name: 'Period' }),
        page.getByLabel('Minimum amount'),
        page.getByLabel('Maximum amount'),
        ...(devMode ? [page.getByRole('button', { name: 'Source' })] : []),
        page.getByRole('button', { name: 'Category' }),
        page.getByRole('button', { name: 'Refresh' }),
      ]
      if (!devMode) await expect(page.getByRole('button', { name: 'Source' })).toHaveCount(0)
      await expect.poll(async () => new Set(await rowOf(controls)).size, `at ${width} (dev mode ${devMode ? 'on' : 'off'}) the filter controls start on one line`).toBe(1)
      // Nothing else of the bar hangs below them: the next thing is the table.
      const bottom = await page.getByRole('button', { name: 'Category' }).boundingBox()
      const table = await page.getByRole('table', { name: 'Payments' }).boundingBox()
      expect(table.y - (bottom.y + bottom.height), `at ${width}, space between the filters and the table`).toBeLessThan(24)
      // And the bar ends inside the page's column, so nothing is pushed out.
      const refresh = await controls.at(-1).boundingBox()
      expect(refresh.x + refresh.width, `at ${width} the refresh button ends inside the window`).toBeLessThanOrEqual(width)
      await noSidewaysScroll(page)
    }
  })

  // From 1024 to 1279 the bar has room for the search, the account, the period and a button for the
  // rest: the amount range, the sources and the categories move into the same sheet a tablet has.
  test('between 1024 and 1279 the ledger filters keep one row and the rest are in the sheet', async ({ page, app }) => {
    await app.api.put('/config', { dev_mode: true }) // so the sheet's Source filter is there to find
    test.skip(page.viewportSize().width < 1440, 'the desktop project resizes its window to a laptop width')
    for (const width of [1024, 1100, 1279]) {
      await page.setViewportSize({ width, height: 900 })
      await open(page, '/transactions')
      const controls = [
        page.getByRole('searchbox'),
        page.getByRole('combobox', { name: 'Account' }),
        page.getByRole('combobox', { name: 'Period' }),
        page.getByRole('button', { name: /^Filters/ }),
        page.getByRole('button', { name: 'Refresh' }),
      ]
      await expect.poll(async () => new Set(await rowOf(controls)).size, `at ${width} the bar is one line`).toBe(1)
      await expect(page.getByRole('button', { name: 'Source' })).toHaveCount(0)
      // The table has room for every column too: it does not scroll inside its own box (the category
      // column was cut off at the left edge of 1024).
      const table = page.getByRole('region', { name: 'Payments' })
      await expect(table.getByRole('columnheader', { name: 'Category' })).toBeVisible()
      expect(await table.evaluate((el) => el.scrollWidth - el.clientWidth), `at ${width} the table scrolls inside by`).toBe(0)
      await page.getByRole('button', { name: /^Filters/ }).click()
      const sheet = page.getByRole('dialog', { name: 'Filters' })
      for (const name of ['Minimum amount', 'Maximum amount']) await expect(sheet.getByLabel(name)).toBeVisible()
      for (const name of ['Source', 'Category']) await expect(sheet.getByText(name, { exact: true }).first()).toBeVisible()
      await sheet.getByRole('button', { name: 'Done' }).click()
      await expect(sheet).toBeHidden()
      await noSidewaysScroll(page)
    }
  })

  // There is no bar above a page: every title starts at the top, on the same left edge, and the
  // menu is at the side from 800px and along the bottom below it.
  for (const [name, route] of SCREENS) {
    test(`${name} starts at the top of the page, with the menu where the width puts it`, async ({ page }) => {
      await open(page, route)
      const narrow = page.viewportSize().width < 800
      const gutter = narrow ? 16 : 40
      // A page that shows "getting ready" first draws its title again once it has loaded, so a measure
      // taken in between finds nothing: measure again until the page holds still.
      await expect(async () => {
        const main = await page.getByRole('main').boundingBox()
        const title = await page.getByRole('main').getByRole('heading', { level: 1 }).boundingBox({ timeout: 2000 })
        expect(title.y - main.y, 'space above the title').toBeLessThanOrEqual(narrow ? 16 : 28)
        expect(title.x - main.x, 'the title starts on the gutter').toBeGreaterThanOrEqual(gutter - 1)
        const menu = await page.getByRole('navigation', { name: 'Main' }).boundingBox({ timeout: 2000 })
        if (narrow) {
          expect(menu.y, 'the bar is under the page').toBeGreaterThanOrEqual(main.y + main.height - 1)
          expect(menu.y + menu.height, 'the bar ends inside the window').toBeLessThanOrEqual(page.viewportSize().height)
        } else {
          expect(menu.x + menu.width, 'the menu is left of the page').toBeLessThanOrEqual(main.x)
        }
      }).toPass()
    })
  }

  test('the menu leads to every screen, and This month stays current on Check', async ({ page }) => {
    await open(page, '/month')
    for (const [name, url] of [['Transactions', 'transactions'], ['Statements', 'statements'], ['Money Map', 'money-map'], ['People', 'people'], ['Settings', 'settings'], ['This month', 'month']]) {
      await goTo(page, name)
      await expect(page).toHaveURL(new RegExp(`#/${url}`))
    }
    await open(page, '/check')
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'This month' })).toHaveAttribute('aria-current', 'true')
  })
})
