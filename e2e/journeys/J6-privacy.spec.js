// J6 - Privacy mode. With amounts hidden, no screen may show a rupee amount or
// a percentage of money: not in the text, a tooltip, a toast, the command
// palette, a chart, a field, the accessibility tree, or a title or aria-label.
import { test, expect } from '../fixtures.js'
import { accessibleMoneyLeaks, moneyLeaks, open, openSettingsView, skipToPayment, withFilters } from '../lib/ui.js'
import { sortedByServer, uploadFixture } from '../lib/statement.js'
import { CLEAN_REASON } from '../stub-model.js'

const hideWithButton = async (page) => {
  await page.getByRole('button', { name: 'Hide amounts' }).click()
  await expect(page.getByRole('button', { name: 'Show amounts' })).toBeVisible()
}

// Figures arrive after the heading does; blurred ones still hold their rupee sign.
const figuresLoaded = (page) => expect(page.getByText('₹').first()).toBeVisible()

// A policy limit ("small payments to people up to 500") is a rule setting, not
// a money figure, so it stays readable with amounts hidden: in its fields, in
// the toast that confirms it, and in To sort's offer of a policy. Nothing else
// is excused, and the allowance names exactly these.
const POLICY_LIMIT = {
  fields: ['Amount limit', 'Payments to people up to'],
  text: [/Limit set to ₹[\d,]+\./, /Sort small payments \(up to ₹[\d,]+\)/],
}

async function expectNoLeaks(page, where) {
  expect(await moneyLeaks(page, POLICY_LIMIT), `money showing on ${where} with amounts hidden`).toEqual([])
}

async function addPolicy(app) {
  const [category] = await app.api.get('/categories')
  await app.api.post('/policies', { max_amount: 500, category: category.category ?? category.name })
}

// What proves each screen has its content, so it is read after it has loaded and not before.
const CONTENT = {
  '/ledger': (page) => figuresLoaded(page),
  '/people': (page) => figuresLoaded(page),
  '/people/groups': (page) => figuresLoaded(page),
  '/sort': (page) => expect(page.getByRole('combobox', { name: 'Another category' })).toBeVisible(),
  // A statement row, under the table's header row.
  '/statements': (page) => expect(page.getByRole('row').nth(1)).toBeVisible(),
}

// Every Settings tab, and a line that shows it has loaded.
const SETTINGS_TABS = {
  Developer: (page) => expect(page.getByText('Developer mode', { exact: true })).toBeVisible(),
  Model: (page) => expect(page.getByRole('heading', { name: 'AI model' })).toBeVisible(),
  Sorting: (page) => expect(page.getByRole('heading', { name: 'When to ask you' })).toBeVisible(),
  Categories: (page) => expect(page.getByRole('heading', { name: 'Categories', exact: true })).toBeVisible(),
  // The policy row is the only one whose figure is a field.
  Rules: (page) => expect(page.getByLabel('Amount limit')).toBeVisible(),
  Data: (page) => expect(page.getByRole('heading', { name: 'Sample data' })).toBeVisible(),
}

test.describe('J6 privacy mode', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  test('the screens show no amount once hidden', async ({ page, app }) => {
    const { month } = await app.api.get('/insights')
    await open(page, '/month')
    await figuresLoaded(page)
    // Before hiding, the check must see the figures it is meant to catch.
    expect((await moneyLeaks(page)).length, 'figures on This month with amounts shown').toBeGreaterThan(0)
    await hideWithButton(page)

    await expectNoLeaks(page, 'This month')

    for (const [route, name] of [
      ['/money-map', 'Money Map'],
      [`/month/${month}/summary`, 'the month summary'],
      ['/ledger', 'Ledger'],
      ['/sort', 'To sort'],
      ['/people', 'People'],
      ['/people/groups', 'Groups'],
      ['/statements', 'Statements'],
    ]) {
      await open(page, route)
      await (CONTENT[route] ?? figuresLoaded)(page)
      await expectNoLeaks(page, name)
    }
  })

  test('every Settings tab shows no amount once hidden, bar the policy limit', async ({ page, app }) => {
    await addPolicy(app)
    await openSettingsView(page, 'Rules')
    await SETTINGS_TABS.Rules(page)
    // The check reads fields: without the allowance it must see the limit.
    expect(await moneyLeaks(page), 'the policy limit field with amounts shown').not.toEqual([])
    await hideWithButton(page)

    for (const [tab, loaded] of Object.entries(SETTINGS_TABS)) {
      await openSettingsView(page, tab)
      await loaded(page)
      await expectNoLeaks(page, `Settings > ${tab}`)
    }
    // The limit is still there to read.
    await openSettingsView(page, 'Rules')
    await expect(page.getByLabel('Amount limit')).toHaveValue('500')
  })

  test('a screen reader is told a figure is hidden, and never given it', async ({ page, app }) => {
    const { month } = await app.api.get('/insights')
    await open(page, '/month')
    await figuresLoaded(page)
    expect((await accessibleMoneyLeaks(page)).length, 'figures in the accessibility tree with amounts shown').toBeGreaterThan(0)
    await hideWithButton(page)

    for (const route of ['/month', '/money-map', `/month/${month}/summary`, '/ledger']) {
      await open(page, route)
      await figuresLoaded(page)
      expect(await accessibleMoneyLeaks(page), `money read out on ${route} with amounts hidden`).toEqual([])
    }
    await expect(page.locator('body')).toContainText('Amount hidden')
  })

  test('Shift+P hides and shows them, and the choice survives a reload', async ({ page }) => {
    await open(page, '/month')
    await figuresLoaded(page)
    await page.keyboard.press('Shift+P')
    await expect(page.getByRole('button', { name: 'Show amounts' })).toBeVisible()
    await expectNoLeaks(page, 'This month')
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: /\d{4}/ })).toBeVisible()
    await figuresLoaded(page)
    await expectNoLeaks(page, 'This month after a reload')
    await page.keyboard.press('Shift+P')
    await expect(page.getByRole('button', { name: 'Hide amounts' })).toBeVisible()
    expect((await moneyLeaks(page)).length).toBeGreaterThan(0)
  })

  test('the command palette hides the amount of a payment it finds', async ({ page }) => {
    await open(page, '/month')
    await hideWithButton(page)
    await page.keyboard.press('ControlOrMeta+k')
    const search = page.getByPlaceholder(/Search payments/)
    await search.fill('swiggy')
    await expect(page.getByRole('option', { name: /Swiggy/ }).first()).toBeVisible()
    await expectNoLeaks(page, 'the command palette')
  })

  // A chart is drawn on a canvas, so its tick labels and tooltip are not in the
  // page's text. Every string the canvas is asked to draw is recorded instead.
  test('a chart draws no amount on its ticks or in its tooltip once hidden', async ({ page }) => {
    await page.addInitScript(() => {
      window.__canvasText = []
      const original = CanvasRenderingContext2D.prototype.fillText
      CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
        window.__canvasText.push(String(text))
        return original.call(this, text, ...rest)
      }
    })
    const drawn = () => page.evaluate(() => window.__canvasText)
    const hover = async () => {
      // On a phone the chart is below the fold, where a mouse move reaches nothing.
      await page.locator('canvas').first().scrollIntoViewIfNeeded()
      const box = await page.locator('canvas').first().boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.move(box.x + box.width / 2 + 5, box.y + box.height / 2)
    }
    const MONEY = /₹\s*[-−]?\d/
    const TOOLTIP_TITLE = /^Day \d{1,2}$/
    // A chart animates for about a second after its options change; wait for that to end.
    const settled = () => expect.poll(async () => {
      const before = (await drawn()).length
      await page.waitForTimeout(300)
      return (await drawn()).length === before
    }, 'chart settled').toBe(true)

    // The spending pace chart is on Money Map.
    await open(page, '/money-map')
    await figuresLoaded(page)
    await expect(page.locator('canvas').first()).toBeVisible()
    // The fixture holds Date.now still, and Chart.js times its animations with it,
    // so a tooltip would never fade in. Let it run again on this page.
    await page.evaluate(() => {
      const start = performance.now()
      const base = Date.now()
      Date.now = () => base + (performance.now() - start)
    })
    await settled()
    // Shown: the tooltip carries a rupee amount, so the recording sees what it must catch.
    await hover()
    await expect.poll(async () => (await drawn()).some((t) => TOOLTIP_TITLE.test(t)), 'tooltip drawn while shown').toBe(true)
    expect((await drawn()).filter((t) => /^₹[\d,]+$/.test(t)).length, 'tooltip amount drawn while shown').toBeGreaterThan(0)

    await hideWithButton(page)
    await settled()
    await page.evaluate(() => { window.__canvasText = [] })
    await hover()
    // The day heading of the tooltip is there, so it was drawn.
    await expect.poll(async () => (await drawn()).some((t) => TOOLTIP_TITLE.test(t)), 'tooltip drawn while hidden').toBe(true)
    const texts = await drawn()
    expect(texts.filter((t) => MONEY.test(t)), 'amounts drawn on the chart while hidden').toEqual([])
    expect(texts.filter((t) => t.includes('••')).length, 'masked ticks and tooltip drawn').toBeGreaterThanOrEqual(5)
  })

  // The amounts a toast can carry come from the server (an upload's balance
  // warnings, masked by the toast and covered in ToastContext.test.jsx), or are
  // a policy limit, which stays readable. So this is the one toast to trigger.
  test('the toast that confirms a policy limit keeps the limit and adds no other amount', async ({ page, app }) => {
    await addPolicy(app)
    await openSettingsView(page, 'Rules')
    await hideWithButton(page)
    const limit = page.getByLabel('Amount limit')
    await limit.fill('700')
    await limit.press('Enter')
    await expect(page.getByText(/^Limit set to ₹700\./)).toBeVisible()
    await expectNoLeaks(page, 'the toast')
  })

  // The amount range on Transactions takes figures the user types, so with amounts hidden they
  // are blurred like any other figure. The range sits in the bar from 1280px and in the filter
  // sheet below that, so the journey meets whichever the width gives it.
  test('an amount typed in the range filter is blurred, and stays editable', async ({ page }) => {
    await open(page, '/ledger')
    await figuresLoaded(page)
    await withFilters(page, async (where) => {
      await where.getByLabel('Minimum amount').fill('500')
      // Shown: the check sees the typed amount, so it can catch it hidden.
      expect((await moneyLeaks(page)).length, 'the range field with amounts shown').toBeGreaterThan(0)
    })
    await hideWithButton(page)
    await withFilters(page, async (where) => {
      const min = where.getByLabel('Minimum amount')
      await expectNoLeaks(page, 'the amount range')
      await expect(min).toHaveValue('500')
      await min.fill('600')
      await expect(min).toHaveValue('600')
      await expectNoLeaks(page, 'the amount range after typing')
      const max = where.getByLabel('Maximum amount')
      await max.fill('900')
      await expectNoLeaks(page, 'the other end of the amount range')
      await expect(max).toHaveValue('900')
    })
  })

  test('the toggle tooltip stays inside the window and in one piece', async ({ page }) => {
    await open(page, '/month')
    const button = page.getByRole('button', { name: 'Hide amounts' })
    // The sample-data banner arrives after the page and moves the button down; a hover that
    // began before that sits on empty space and never sees the pointer enter the button.
    await expect(page.getByText("You're looking at sample data")).toBeVisible()
    const tip = page.getByText('Hide all amounts (Shift+P)')
    let buttonBox
    await expect(async () => {
      buttonBox = await button.boundingBox()
      await button.hover()
      await expect(tip).toBeVisible({ timeout: 2000 })
    }).toPass()
    const box = await tip.boundingBox()
    const { width } = page.viewportSize()
    expect(box.x + box.width, 'tooltip right edge').toBeLessThanOrEqual(width)
    expect(box.height, 'tooltip height, one line').toBeLessThan(40)
    const overlaps =
      box.x < buttonBox.x + buttonBox.width && box.x + box.width > buttonBox.x &&
      box.y < buttonBox.y + buttonBox.height && box.y + box.height > buttonBox.y
    expect(overlaps, 'tooltip covering the button').toBe(false)
    // Nor may it sit over the page's own controls, such as Add statement.
    const covered = await page.evaluate(
      ({ x, y, width: w, height: h }) =>
        [...document.querySelectorAll('main a, main button, main h1')]
          .filter((el) => {
            const r = el.getBoundingClientRect()
            return r.width > 0 && r.left < x + w && r.right > x && r.top < y + h && r.bottom > y
          })
          .map((el) => el.textContent.trim()),
      box,
    )
    expect(covered, 'page controls under the tooltip').toEqual([])
  })
})

test.describe('J6 privacy mode on a card the model sorted', () => {
  test('the Why line on a To sort card keeps its clean sentence and carries no digit, with amounts hidden', async ({ page, app }) => {
    await sortedByServer(app.api, (await uploadFixture(app.api)).id)
    const queue = await app.api.get('/annotations/review-queue')
    const item = queue.find((i) => i.suggestions.some((s) => s.why))
    expect(item, 'a payment the model sorted with a reason').toBeTruthy()
    await open(page, '/sort')
    await hideWithButton(page)
    const card = await skipToPayment(page, new RegExp(item.payee.replace(/[^\w ]/g, '.')))
    const why = card.locator('span', { hasText: /^Why: / }).first()
    await expect(why).toHaveText(`Why: ${CLEAN_REASON}`)
    expect(await why.innerText()).not.toMatch(/\d|confidence/i)
  })
})
