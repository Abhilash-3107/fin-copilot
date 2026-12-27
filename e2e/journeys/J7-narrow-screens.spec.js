// J7 - Narrow screens. The suite runs at 1440, 768 and 390 (playwright.config.js), and this
// journey holds what a narrower window must not lose: nothing scrolls sideways at page level,
// every list still shows the amount of each of its rows, and the pieces that sit in a row with
// others (the checkbox, the search box, the menu) are where a person expects them.
// The checks hold at every width, so they run in every project.
import { test, expect } from '../fixtures.js'
import { fewWaiting, goTo, open, openEveryTotal, openMore, sectionOf } from '../lib/ui.js'
import { loadLongLedger } from '../lib/longLedger.js'
import { readyChat } from '../lib/chat.js'

/** The main screens, each with the route that opens it. */
const SCREENS = [
  ['This month', '/month'],
  ['Money Map', '/money-map'],
  ['Transactions', '/transactions'],
  ['Check', '/check'],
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
    ['/upload', '/statements'], ['/more', '/month'], ['/groups?x=1', '/people/groups?x=1'], ['/settings', '/settings/categorising'], ['/settings?tab=ai', '/settings/categorising'],
    ['/settings?tab=general', '/settings/categorising'], ['/settings?tab=teach', '/settings/categorising'],
    ['/settings/model', '/settings/categorising'], ['/settings/sorting', '/settings/categorising'], ['/settings/developer', '/settings/categorising'],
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

  test('Solon does not scroll sideways, with a wide table, a long line of code and a change', async ({ page, app }) => {
    await readyChat(app)
    const head = ['Payee', ...'January February March April May June July August'.split(' ')]
    app.stub.chat.script = ({ turn, question }) => {
      if (turn.length) return { text: 'Done.' }
      if (/move/i.test(question)) return { calls: [['set_category', { transaction_ids: ['demo_202610_033'], category: 'Travel' }]] }
      return {
        text: [`| ${head.join(' | ')} |`, `|${' --- |'.repeat(head.length)}`, `| ${'Averylongpayeename'.repeat(3)} |${' 1,23,456 |'.repeat(head.length - 1)}`,
          '', '```', 'x'.repeat(300), '```', '', `https://example.invalid/${'a'.repeat(200)}`].join('\n'),
      }
    }
    await page.goto('/#/ask')
    const box = page.getByRole('textbox', { name: 'Your message' })
    await box.fill('Show the year')
    await box.press('Enter')
    await expect(page.getByRole('region', { name: 'Table, scrolls sideways' })).toBeVisible()
    await noSidewaysScroll(page)

    // The box sends nothing while the answer is still being drawn.
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
    await box.fill('Move my last Uber ride to Travel')
    await box.press('Enter')
    const change = page.getByRole('region', { name: 'Change', exact: true })
    await expect(change.getByRole('button', { name: 'Decline' })).toBeInViewport({ ratio: 1 })
    await expect(change.getByRole('button', { name: 'Approve' })).toBeInViewport({ ratio: 1 })
    await expect(box).toBeInViewport({ ratio: 1 })
    await noSidewaysScroll(page)
    // A short window, as with a phone's keyboard up: the box stays on it.
    const { width, height } = page.viewportSize()
    await page.setViewportSize({ width, height: 520 })
    await expect(change.getByRole('button', { name: 'Decline' })).toBeInViewport({ ratio: 1 })
    await expect(box).toBeInViewport({ ratio: 1 })
    await page.setViewportSize({ width, height })
  })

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
    await expectAmounts(page.getByRole('region', { name: 'Spent' }).locator('ul > li'), 'Spent')
  })

  test('Money Map shows an amount on every row of its lists', async ({ page, app }) => {
    const { month } = await app.api.get('/insights')
    await open(page, `/money-map/${month}`)
    for (const part of ['Where it went', 'Top payees', 'Repeating payments']) {
      const details = page.locator('details').filter({ has: page.getByText(part, { exact: true }) })
      await details.getByText(part, { exact: true }).click()
      await expectAmounts(details.locator('ul > li'), part)
    }
    for (const list of ['Categories', 'Repeats every month', 'Where you go most']) {
      await expectAmounts(page.getByRole('region', { name: list }).locator('ul > li'), list)
    }
    await noSidewaysScroll(page)
  })

  test('the month summary shows an amount on every row of its lists', async ({ page, app }) => {
    const { month } = await app.api.get('/insights')
    await open(page, `/month/${month}/summary`)
    await expectAmounts(sectionOf(page, /^Where it went/).locator('ul > li'), 'Where it went')
    await expectAmounts(sectionOf(page, /^Spoken for each month/).locator('ul > li'), 'Spoken for each month')
  })

  test('the changes of a month fit the width, on This month and in the summary', async ({ page }) => {
    await open(page, '/month/2026-10')
    const block = page.getByRole('region', { name: 'Since September' })
    await block.getByRole('button', { name: /^Bank fees/ }).click()
    await expectAmounts(block.locator(':scope ul > li'), 'the changes')
    await noSidewaysScroll(page)
    await open(page, '/month/2026-10/summary')
    await expectAmounts(page.getByRole('region', { name: 'Since September' }).locator('ul > li'), 'the changes in the summary')
    await noSidewaysScroll(page)
  })

  test('the year fits the width, with every total for the tax papers open', async ({ page }) => {
    await open(page, '/money-map/year')
    await openEveryTotal(page)
    for (const name of ['Where it went', 'Where you spent most']) {
      await expectAmounts(page.getByRole('region', { name }).locator('ul > li'), name)
    }
    const rows = page.getByRole('region', { name: 'For your tax papers' }).locator('tbody tr').filter({ has: page.locator('td') })
    await expectAmounts(rows, 'the transactions for the tax papers')
    // Every total has one shape: its figure is on its name's line, not some above and some below.
    const uneven = await page.getByRole('region', { name: 'For your tax papers' }).getByRole('heading', { level: 3 }).getByRole('button')
      .evaluateAll((buttons) => buttons.flatMap((b) => {
        const name = b.querySelector('.font-medium').getBoundingClientRect()
        const figure = b.querySelector('.num').getBoundingClientRect()
        return Math.abs(figure.top - name.top) < name.height / 2 ? [] : [b.innerText.replace(/\s+/g, ' ')]
      }))
    expect(uneven, 'totals whose figure left its name\'s line').toEqual([])
    await page.getByText('Show the figures', { exact: true }).click()
    await noSidewaysScroll(page)
  })

  test('Transactions shows the amount of every transaction', async ({ page }) => {
    await open(page, '/transactions')
    const rows = page.getByRole('table', { name: 'Transactions' }).locator('tbody tr')
    await expectAmounts(rows, 'the list')
    expect(await rows.count(), 'the demo has a page of transactions').toBeGreaterThan(20)
  })

  test('Check shows the amount of the payment in the card', async ({ page, app }) => {
    await fewWaiting(app)
    await open(page, '/check')
    await expectAmounts(page.getByRole('group', { name: /^Payment (to|from) / }), 'the card')
  })

  // An amount in the queue is one line at every width, even a lakh or more: it never breaks at a comma.
  for (const width of [1024, 1440, 390]) {
    test(`no amount in the Check queue wraps at ${width}`, async ({ page, app }) => {
      await fewWaiting(app)
      await page.setViewportSize({ width, height: 900 })
      await open(page, '/check')
      const card = page.getByRole('group', { name: /^Payment (to|from) / })
      await expect(card).toBeVisible()
      await page.getByRole('button', { name: 'Queue', exact: true }).click()
      const panel = page.getByRole('dialog')
      const list = panel.getByRole('list', { name: 'Transactions in this session' })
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
    test(`every button of the Check card sits inside the card at ${width}`, async ({ page, app }) => {
      await fewWaiting(app)
      await page.setViewportSize({ width, height: 900 })
      await open(page, '/check')
      const card = page.getByRole('group', { name: /^Payment (to|from) / })
      // Undo is offered once something was answered or put off.
      await expect(card).toBeFocused()
      await page.keyboard.press('s')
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

  test('People shows the totals, and what each person sent and received', async ({ page }) => {
    await open(page, '/people')
    await expect(page.getByRole('heading', { name: 'You are owed' })).toBeVisible()
    const people = page.getByRole('list', { name: 'People' }).getByRole('listitem')
    await expect(people.first()).toBeVisible()
    await people.first().getByRole('button').click()
    await expect(page.getByText(/^Sent ₹[\d,]+ and received ₹[\d,]+/)).toBeVisible()
    await noSidewaysScroll(page)
  })

  test('Statements shows the balance of each account and the moves between them', async ({ page }) => {
    await open(page, '/statements')
    const files = page.getByRole('list', { name: /^Statements in / })
    await files.getByRole('button', { name: 'Details' }).first().click()
    await expect(files).toContainText(/Balance ₹[\d,.]+ on /)
    await page.getByRole('region', { name: 'Months you have added' }).getByRole('button', { name: /^October/ }).click()
    await expectAmounts(sectionOf(page, /^Moved between your accounts/).locator('ul > li'), 'the moves between accounts')
  })

  test('the ledger checkbox sits level with the first line of its payment', async ({ page }) => {
    await open(page, '/transactions')
    await expect(page.getByRole('checkbox', { name: 'Select transaction' }).first()).toBeVisible()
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

  // Search, the month, Best guesses and Filter are all there is above the list: one line from a tablet up.
  test('the search, the month and the filter button sit on one line, and the rest is in the sheet', async ({ page, app }) => {
    await app.api.put('/config', { dev_mode: true }) // so the sheet's Source filter is there to find
    await open(page, '/transactions')
    const filter = page.getByRole('button', { name: /^Filter(,|$)/ })
    if (page.viewportSize().width >= 640) {
      const bar = [page.getByRole('searchbox'), page.getByRole('combobox', { name: 'Period' }), filter]
      // Polled: the three are measured one by one, and the page above them may still be growing.
      await expect.poll(async () => new Set(await Promise.all(bar.map(async (c) => Math.round((await c.boundingBox()).y)))).size, { message: 'the bar is one line' }).toBe(1)
    }
    await filter.click()
    const sheet = page.getByRole('dialog', { name: 'Filter' })
    for (const name of ['Minimum amount', 'Maximum amount']) await expect(sheet.getByLabel(name)).toBeVisible()
    await expect(sheet.getByRole('combobox', { name: 'Account' })).toBeVisible()
    for (const name of ['Source', 'Category']) await expect(sheet.getByText(name, { exact: true }).first()).toBeVisible()
    await sheet.getByRole('button', { name: 'Done' }).click()
    await expect(sheet).toBeHidden()
    await noSidewaysScroll(page)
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
        // Exactly the page's padding, and on a wide window the edge of the centred 72.5rem column.
        const inner = await page.getByRole('main').evaluate((el) => el.clientWidth)
        expect(title.y - main.y, 'space above the title').toBeCloseTo(narrow ? 16 : 28, 0)
        expect(title.x - main.x, 'the title starts on the gutter').toBeCloseTo(gutter + Math.max(0, (inner - 1160) / 2), 0)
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

  // The narrow end of the side menu, where neither the tablet nor the desktop project looks.
  test('at 900px the menu is at the side, with one Search, and nothing scrolls sideways', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 900 })
    for (const [, route] of SCREENS) {
      await open(page, route)
      const main = await page.getByRole('main').boundingBox()
      expect(main.x, `${route}: the page starts right of a 200px menu`).toBe(200)
      await expect(page.getByRole('button', { name: 'Search', exact: true })).toHaveCount(1)
      await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'More' })).toHaveCount(0)
      await noSidewaysScroll(page)
    }
  })

  // The breakpoint is 50rem, so it moves with the person's default font size, the script's
  // choice of menu and the styles' spacing together.
  test('with a 20px default font the menu moves to the bottom below 1000px', async ({ page }) => {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Page.enable')
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: 20 } })
    for (const [width, narrow] of [[900, true], [1000, false]]) {
      await page.setViewportSize({ width, height: 900 })
      await open(page, '/transactions')
      await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'More' })).toHaveCount(narrow ? 1 : 0)
    }
  })

  for (const width of [320, 360]) {
    test(`every item of the bottom bar is inside a ${width}px window, with room to press it`, async ({ page }) => {
      await page.setViewportSize({ width, height: 740 })
      await open(page, '/month')
      const items = page.getByRole('navigation', { name: 'Main' }).locator('a, button')
      await expect(items).toHaveCount(4)
      let left = 0
      for (const item of await items.all()) {
        const box = await item.boundingBox()
        const name = await item.innerText()
        expect(box.x, `${name} starts after the item before it`).toBeGreaterThanOrEqual(left)
        expect(box.x + box.width, `${name} ends inside the window`).toBeLessThanOrEqual(width)
        expect(box.width, `${name} width`).toBeGreaterThanOrEqual(44)
        expect(box.height, `${name} height`).toBeGreaterThanOrEqual(44)
        expect(await item.evaluate((el) => el.scrollWidth - el.clientWidth), `${name} is cut off by`).toBeLessThanOrEqual(0)
        // Two lines of small text still fit in 44px, so the lines themselves are counted.
        const lines = await item.evaluate((el) => {
          const range = document.createRange()
          range.selectNodeContents(el)
          return range.getClientRects().length
        })
        expect(lines, `${name} is on one line`).toBe(1)
        left = box.x + box.width
      }
    })
  }

  test('More is a sheet over the screen: filters stay, and focus goes where a person is', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await open(page, '/transactions')
    const search = page.getByRole('searchbox')
    await search.fill('swiggy')
    const more = page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'More' })

    let sheet = await openMore(page)
    await sheet.getByRole('button', { name: 'Hide amounts' }).click()
    await expect(sheet.getByRole('button', { name: 'Show amounts' })).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await expect(sheet).toBeHidden()
    await expect(more).toBeFocused()
    await expect(search).toHaveValue('swiggy')

    // Search from the sheet takes its place, and gives focus back to More.
    sheet = await openMore(page)
    await sheet.getByRole('button', { name: 'Search' }).click()
    await expect(sheet).toBeHidden()
    await expect(page.getByRole('combobox', { name: /Search/ })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(more).toBeFocused()

    sheet = await openMore(page)
    await sheet.getByRole('link', { name: 'People' }).click()
    await expect(sheet).toBeHidden()
    await expect(page).toHaveURL(/#\/people$/)
    await expect(page.getByRole('main')).toBeFocused()
    await expect(more).toHaveAttribute('aria-current', 'true')
  })

  // Instrument Sans has no rupee or won. The signs come from the app's own font, never the system's.
  test('currency signs are drawn by a font the app ships, and no file is fetched for nothing', async ({ page }) => {
    const fonts = []
    page.on('request', (r) => { if (/\.woff2/.test(r.url())) fonts.push(r.url()) })
    await open(page, '/transactions')
    await expect(page.getByText('₹').first()).toBeVisible()
    await page.evaluate(async () => {
      const probe = document.createElement('p')
      probe.id = 'sign-probe'
      probe.textContent = '₹€₩₦₱₽'
      document.querySelector('main').append(probe)
      await document.fonts.ready
    })
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    await expect.poll(async () => {
      const { root } = await cdp.send('DOM.getDocument')
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#sign-probe' })
      const used = await cdp.send('CSS.getPlatformFontsForNode', { nodeId })
      return used.fonts.filter((f) => !f.isCustomFont).map((f) => f.familyName)
    }, 'system fonts used for currency signs').toEqual([])
    expect(fonts.filter((u) => /instrument-sans-latin-ext/.test(u)), 'latin-ext fetched').toEqual([])
  })

  // Selected, hovered and the small labels on a selected row must each be told apart.
  test('a hovered menu item never looks stronger than the selected one, and a pill shows on a selected row', async ({ page }) => {
    test.skip(page.viewportSize().width < 800, 'the side menu, and a pointer')
    const fill = (locator) => locator.evaluate((el) => getComputedStyle(el).backgroundColor)
    await open(page, '/transactions')
    const nav = page.getByRole('navigation', { name: 'Main' })
    const colour = (locator) => locator.evaluate((el) => getComputedStyle(el).color)
    const people = nav.getByRole('link', { name: 'People' })
    const selectedLink = nav.getByRole('link', { name: 'Transactions' })
    await people.hover()
    // Only the words turn to ink: the fill belongs to the selected item.
    await expect.poll(async () => (await colour(people)) === (await colour(selectedLink))).toBe(true)
    expect(await fill(people), 'a hovered item has no fill').toBe('rgba(0, 0, 0, 0)')
    expect(await fill(selectedLink)).not.toBe('rgba(0, 0, 0, 0)')

    const rows = page.getByRole('table', { name: 'Transactions' }).locator('tbody tr')
    await rows.first().locator('[data-txn-id]').click()
    const current = rows.and(page.locator('[aria-current="true"]'))
    await expect(current).toHaveCount(1)
    // A pill as the kit draws one, put on the open row: the demo's rows carry none of their own.
    await current.locator('th, td').last().evaluate((cell) => cell.insertAdjacentHTML('beforeend', '<span class="rounded-full bg-raised" data-probe>Food</span>'))
    expect(await fill(current.locator('[data-probe]')), 'the pill is filled like its row').not.toBe(await fill(current))
  })

  test('the Transactions column headings sit on one line', async ({ page }) => {
    test.skip(page.viewportSize().width < 1440, 'the stacked list has no headings')
    await open(page, '/transactions')
    await expect(page.getByRole('row').nth(1)).toBeVisible()
    const tops = await page.getByRole('table', { name: 'Transactions' }).locator('thead th').evaluateAll((cells) => cells.flatMap((th) => {
      const walker = document.createTreeWalker(th, NodeFilter.SHOW_TEXT)
      const node = walker.nextNode()
      if (!node) return []
      const range = document.createRange()
      range.selectNodeContents(node)
      return [Math.round(range.getBoundingClientRect().top)]
    }))
    expect(new Set(tops).size, `heading text tops: ${tops.join(', ')}`).toBe(1)
  })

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

test.describe('J7 narrow screens, while categorising runs', () => {
  test.use({ modelMode: 'none' })

  for (const width of [320, 390]) {
    test(`at ${width} the progress is one line on the bottom bar, covering neither the page nor a toast`, async ({ page, app }) => {
      await app.loadDemo()
      const job = { id: 'job-1', status: 'running', kind: 'annotate', processed: 12, total: 40, statement_id: null }
      await page.route('**/api/annotations/jobs?active=1', (route) => route.fulfill({ json: [job] }))
      await page.route('**/api/annotations/jobs/job-1', (route) => route.fulfill({ json: job }))
      await page.setViewportSize({ width, height: 780 })
      await open(page, '/check')

      const line = page.getByRole('link', { name: /Categorising your transactions/ })
      const box = async (locator) => {
        const { y, height } = await locator.boundingBox()
        return { top: y, bottom: y + height, height }
      }
      await expect(line).toContainText('12 of 40')
      const [at, main, bar] = [await box(line), await box(page.getByRole('main')), await box(page.getByRole('navigation', { name: 'Main' }))]
      expect(at.height, 'one line').toBeLessThanOrEqual(48)
      expect(Math.abs(at.bottom - bar.top), 'directly above the bar').toBeLessThanOrEqual(1)
      expect(main.bottom, 'the page ends where the line begins').toBeLessThanOrEqual(at.top + 1)

      await page.getByRole('button', { name: 'Yes', exact: true }).first().click()
      const toast = page.getByRole('button', { name: 'Dismiss notification' }).first().locator('..')
      await expect(toast).toBeVisible()
      await expect.poll(async () => (await box(toast)).bottom, 'a toast sits above the line').toBeLessThanOrEqual(at.top)
    })
  }
})

// A year on Money Map is the widest thing it draws: twelve columns, three findings and the lists.
test.describe('J7 narrow screens, a year on Money Map', () => {
  test.use({ modelMode: 'none' })

  test('the columns fit, can each be chosen, and nothing scrolls sideways', async ({ page, app }) => {
    await loadLongLedger(app.api)
    await open(page, '/money-map')
    const chart = page.getByRole('region', { name: 'Spending each month' })
    const columns = chart.getByRole('button', { name: /, ₹/ })
    await expect(columns).toHaveCount(11)
    for (const column of await columns.all()) {
      const box = await column.boundingBox()
      expect(box.width, 'a column is wide enough to press').toBeGreaterThanOrEqual(20)
    }
    const sideways = () => page.getByRole('main').evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(await sideways(), 'main scrolls sideways by').toBe(0)

    const october = chart.getByRole('button', { name: /^October, / })
    // A finger on a phone, a pointer elsewhere.
    if (test.info().project.use.hasTouch) await october.tap()
    else await october.click()
    await expect(page.getByRole('region', { name: 'October' })).toContainText('What was different')
    await expect(october).toHaveAttribute('aria-pressed', 'true')
    expect(await sideways(), 'with a month chosen, main scrolls sideways by').toBe(0)

    // The figure over the last column ends with it, and does not run past the edge of the chart.
    const last = chart.getByRole('button', { name: /^November so far, / })
    await last.click()
    const column = await last.boundingBox()
    const figure = await last.getByText(/^₹[\d,]+$/).first().boundingBox()
    expect(figure.x + figure.width).toBeLessThanOrEqual(column.x + column.width + 1)

    // Every category row keeps its figures inside the window.
    for (const row of await page.getByRole('region', { name: 'Categories' }).locator('ul > li').all()) {
      const box = await row.boundingBox()
      expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width)
    }
  })

  test('a column says its figure to a pointer, a finger and the keyboard', async ({ page, app }) => {
    await loadLongLedger(app.api)
    await open(page, '/money-map')
    const column = page.getByRole('button', { name: /^December 2025, / })
    const tip = column.locator('[data-tip]')
    await expect(tip).toBeHidden()
    if (test.info().project.use.hasTouch) {
      // A finger has no hover: a tap chooses the month, and its figure is written over the column.
      await column.tap()
      await expect(column).toHaveAttribute('aria-pressed', 'true')
      await expect(column.getByText(/^₹[\d,]+$/).first()).toBeVisible()
      await column.tap()
      await expect(column).toHaveAttribute('aria-pressed', 'false')
    } else {
      await column.hover()
      await expect(tip).toBeVisible()
      await page.mouse.move(0, 0)
      await expect(tip).toBeHidden()
    }
    // Focus by the keyboard, which is what draws the tooltip.
    await column.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(column).toBeFocused()
    await expect(tip).toBeVisible()
  })

  test('no category name is cut and no amount leaves the window, at any width', async ({ page, app }) => {
    test.skip(test.info().project.name !== 'desktop-1440', 'sets its own widths')
    await loadLongLedger(app.api)
    // A payee with a very long name, which must not widen the column it is listed in.
    const rows = await app.api.get('/transactions?limit=1000')
    const long = 'Venkatanarasimharajuvaripeta International Residential Properties Private Limited'
    // And a rent and an income in crores, the widest figures a row can carry.
    const crores = 'Date,Narration,Withdrawal Amt.,Deposit Amt.\n' + ['08', '09', '10']
      .map((m) => `05/${m}/2026,UPI/LANDMARK TOWERS/9900${m},"4,56,78,912.00",\n06/${m}/2026,NEFT/LANDMARK HOLDINGS/88${m},,"15,00,00,000.00"`).join('\n')
    await app.api.upload('/statements/upload', 'towers.csv', Buffer.from(
      `Example Bank - fictional test data\nAccount Number,XXXX7788\nStatement Period,01/08/2026 - 31/10/2026\n\n${crores}\n`,
    ), 'text/csv', { new_account_name: 'Towers account', date_order: 'dmy' })
    await app.api.post('/annotations/bulk-label', {
      transaction_ids: rows.filter((r) => r.raw_description.startsWith('UPI/OAK RENTALS/')).map((r) => r.id),
      label: { category: 'Housing', merchant: long },
    })
    for (const width of [320, 390, 1024, 1180, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      for (const route of ['/money-map', '/money-map/2026-10']) {
        await open(page, route)
        const categories = page.getByRole('region', { name: 'Categories' })
        await expect(categories.getByRole('button', { name: /^Food & Dining/ })).toBeVisible()
        for (const name of ['Housing', 'Food & Dining', 'Bills & Utilities', 'Entertainment', 'Transport', 'Shopping']) {
          const text = categories.getByText(name, { exact: true })
          const box = await text.evaluate((el) => ({ shown: el.clientWidth, needed: el.scrollWidth }))
          expect(box.shown, `${name} has room at ${width}`).toBeGreaterThan(40)
          expect(box.needed, `${name} is whole at ${width}`).toBeLessThanOrEqual(box.shown)
        }
        // The name sits beside its icon, whatever the columns after it.
        for (const row of await categories.locator('ul > li > button').all()) {
          const [icon, name] = [await row.locator('svg').first().boundingBox(), await row.locator('span').first().boundingBox()]
          expect(name.x - (icon.x + icon.width), `a category name follows its icon at ${width}`).toBeLessThan(20)
        }
        // A large amount moves under the name; it is never written over the words beside it.
        for (const row of await page.locator('[data-row="repeat"]').all()) {
          const spilling = await row.evaluate((el) => [...el.querySelectorAll('span.block')].filter((s) => !s.matches('.truncate') && s.scrollWidth > s.clientWidth).length)
          expect(spilling, `words spill out of a row at ${width}`).toBe(0)
        }
        // An ordinary amount stays on its name's line.
        const fibre = page.locator('[data-row="repeat"]').filter({ hasText: 'Fibre Net' })
        const [called, figure] = [await fibre.getByText('Fibre Net').boundingBox(), await fibre.locator('.num').last().boundingBox()]
        expect(figure.y, `an ordinary amount sits beside its name at ${width}`).toBeLessThan(called.y + called.height)
        const over = await page.getByRole('main').evaluate((el) => el.scrollWidth - el.clientWidth)
        expect(over, `main scrolls sideways at ${width} on ${route}`).toBe(0)
        const amounts = page.locator('main [data-row="repeat"] .num, main [data-row="frequent"] .num')
        for (const amount of await amounts.all()) {
          const box = await amount.boundingBox()
          expect(box.x + box.width, `an amount at ${width}`).toBeLessThanOrEqual(width)
        }
      }
      await open(page, '/money-map')
      // Twelve months named under their columns, none running into the next.
      const gap = await page.locator('[data-month-label]').evaluateAll((labels) => {
        const boxes = labels.map((label) => label.getBoundingClientRect())
        return Math.min(...boxes.slice(1).map((box, i) => box.left - boxes[i].right))
      })
      expect(gap, `room between month names at ${width}`).toBeGreaterThanOrEqual(4)
      const table = page.getByRole('table', { name: 'What came in and what was spent' })
      if (!(await table.isVisible())) await page.getByText('Show the figures').click()
      const out = await table.evaluate((el) => {
        const card = el.closest('section').getBoundingClientRect()
        return Math.max(...[...el.querySelectorAll('tbody th, tbody td')].map((cell) => cell.getBoundingClientRect().right)) - card.right
      })
      expect(out, `the figures stay inside their card at ${width}`).toBeLessThanOrEqual(0)
      await open(page, '/money-map?category=Food%20%26%20Dining')
      const all = page.getByRole('link', { name: 'See all Food & Dining transactions' })
      expect(await all.evaluate((el) => el.scrollWidth - el.clientWidth), `the button holds its words at ${width}`).toBeLessThanOrEqual(0)
    }
  })
})
