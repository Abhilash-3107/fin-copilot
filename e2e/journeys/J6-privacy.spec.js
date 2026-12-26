// J6 - Privacy mode. With amounts hidden, no screen may show a rupee amount or
// a percentage of money: not in the text, a tooltip, a toast, the command
// palette, a chart, a field, the accessibility tree, or a title or aria-label.
import { test, expect } from '../fixtures.js'
import { accessibleMoneyLeaks, fewWaiting, moneyLeaks, open, openSettingsView, skipToPayment, withFilters, pressShellButton, openEveryTotal } from '../lib/ui.js'
import { sortedByServer, uploadFixture } from '../lib/statement.js'
import { pdfText, printed } from '../lib/pdf.js'
import { CLEAN_REASON } from '../stub-model.js'
import { readyChat } from '../lib/chat.js'

const hideWithButton = async (page) => {
  await pressShellButton(page, 'Hide amounts')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('fc_privacy_hidden')), 'the choice is kept').toBe('1')
}

// Figures arrive after the heading does; blurred ones still hold their rupee sign.
const figuresLoaded = (page) => expect(page.getByText('₹').first()).toBeVisible()

// A policy limit ("small payments to people up to 500") is a rule setting, not
// a money figure, so it stays readable with amounts hidden: in its fields, in
// the toast that confirms it, and in Check's offer of a policy. Nothing else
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
  '/transactions': (page) => figuresLoaded(page),
  '/people': (page) => figuresLoaded(page),
  '/people/groups': (page) => figuresLoaded(page),
  '/check': (page) => expect(page.getByRole('region', { name: 'Waiting, by payee' })).toBeVisible(),
  // A statement of the month on screen.
  '/statements': (page) => expect(page.getByRole('list', { name: /^Statements in / }).getByRole('listitem').first()).toBeVisible(),
}

// Every Settings tab, and a line that shows it has loaded.
const SETTINGS_TABS = {
  Categorising: (page) => expect(page.getByRole('heading', { name: 'When to ask you' })).toBeVisible(),
  Categories: (page) => expect(page.getByRole('heading', { name: 'Categories', exact: true })).toBeVisible(),
  // The policy row is the only one whose figure is a field.
  'Payees and rules': (page) => expect(page.getByLabel('Amount limit')).toBeVisible(),
  Assistant: (page) => expect(page.getByRole('heading', { name: 'Always allowed' })).toBeVisible(),
  'Your data': (page) => expect(page.getByRole('heading', { name: 'Sample data' })).toBeVisible(),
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
      ['/transactions', 'Transactions'],
      ['/check', 'Check'],
      ['/people', 'People'],
      ['/people/groups', 'Groups'],
      ['/statements', 'Statements'],
    ]) {
      await open(page, route)
      await (CONTENT[route] ?? figuresLoaded)(page)
      await expectNoLeaks(page, name)
    }
  })

  test('Money Map shows no amount once hidden, in a month, a category or their parts', async ({ page, app }) => {
    const { month } = await app.api.get('/insights')
    await open(page, `/money-map/${month}`)
    await expect(page.getByText('Where it went', { exact: true })).toBeVisible()
    expect((await moneyLeaks(page)).length, 'figures on a month with amounts shown').toBeGreaterThan(0)
    await hideWithButton(page)
    for (const part of ['Where it went', 'Top payees', 'Day by day', 'Repeating payments', 'Show the figures']) {
      await page.getByText(part, { exact: true }).click()
    }
    await expectNoLeaks(page, 'a month on Money Map')
    expect(await accessibleMoneyLeaks(page), 'money read out on a month').toEqual([])

    await open(page, `/money-map?category=${encodeURIComponent('Food & Dining')}`)
    await expect(page.getByRole('region', { name: 'Food & Dining', exact: true })).toBeVisible()
    await expectNoLeaks(page, 'a category on Money Map')
    expect(await accessibleMoneyLeaks(page), 'money read out on a category').toEqual([])
  })

  test('Ask AI shows no amount once hidden, in an answer, its rows or what was sent', async ({ page, app }) => {
    await readyChat(app)
    await app.api.put('/config', { dev_mode: true })
    app.stub.chat.script = ({ turn }) => {
      if (!turn.length) return { calls: [['search_payments', { filter: { period: { month: '2026-10' } } }]] }
      const amount = turn[0].result.rows[0].amount
      return { text: ['| Payee | Spent |', '| --- | --- |', `| Shop | ₹${amount} |`, '', '```', `total ₹${amount}`, '```'].join('\n') }
    }
    await page.goto('/#/ask')
    const box = page.getByRole('textbox', { name: 'Your message' })
    await box.fill('What did I spend in October?')
    await box.press('Enter')
    const log = page.getByTestId('chat-log')
    await expect(log.getByRole('button', { name: 'Copy answer' })).toBeAttached()
    expect((await moneyLeaks(page)).length, 'figures in an answer with amounts shown').toBeGreaterThan(0)

    await page.keyboard.press('Escape')
    await log.click()
    await page.keyboard.press('Shift+P')
    await expectNoLeaks(page, 'an answer')
    expect(await accessibleMoneyLeaks(page), 'money read out on an answer').toEqual([])
    await page.getByRole('button', { name: /^Context/ }).click()
    await page.getByRole('dialog', { name: 'Context' }).getByText('What was sent', { exact: true }).click()
    await expect(page.getByRole('group', { name: /^Message / }).first()).toBeAttached()
    await expectNoLeaks(page, 'what was sent to the model')
  })

  test('every Settings tab shows no amount once hidden, bar the policy limit', async ({ page, app }) => {
    await addPolicy(app)
    await openSettingsView(page, 'Payees and rules')
    await SETTINGS_TABS['Payees and rules'](page)
    // The check reads fields: without the allowance it must see the limit.
    expect(await moneyLeaks(page), 'the policy limit field with amounts shown').not.toEqual([])
    await hideWithButton(page)

    for (const [tab, loaded] of Object.entries(SETTINGS_TABS)) {
      await openSettingsView(page, tab)
      await loaded(page)
      await expectNoLeaks(page, `Settings > ${tab}`)
    }
    // The limit is still there to read.
    await openSettingsView(page, 'Payees and rules')
    await expect(page.getByLabel('Amount limit')).toHaveValue('500')
  })

  test('a screen reader is told a figure is hidden, and never given it', async ({ page, app }) => {
    const { month } = await app.api.get('/insights')
    await open(page, '/month')
    await figuresLoaded(page)
    expect((await accessibleMoneyLeaks(page)).length, 'figures in the accessibility tree with amounts shown').toBeGreaterThan(0)
    await hideWithButton(page)

    for (const route of ['/month', '/money-map', `/month/${month}/summary`, '/transactions']) {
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
    await expect(page.locator('[data-privacy-mask]').first()).toBeAttached()
    await expectNoLeaks(page, 'This month')
    await page.reload()
    await expect(page.getByRole('region', { name: 'Spent' })).toBeVisible()
    await figuresLoaded(page)
    await expectNoLeaks(page, 'This month after a reload')
    await page.keyboard.press('Shift+P')
    await expect(page.locator('[data-privacy-mask]')).toHaveCount(0)
    expect((await moneyLeaks(page)).length).toBeGreaterThan(0)
  })

  test('the command palette hides the amount of a payment it finds', async ({ page }) => {
    await open(page, '/month')
    await hideWithButton(page)
    await page.keyboard.press('ControlOrMeta+k')
    const search = page.getByPlaceholder(/Search or jump/)
    await search.fill('swiggy')
    await expect(page.getByRole('option', { name: /Swiggy/ }).first()).toBeVisible()
    await expectNoLeaks(page, 'the command palette')
  })

  // A chart is drawn on a canvas, so its tick labels and tooltip are not in the
  // page's text. Every string the canvas is asked to draw is recorded instead.
  test('a chart draws no amount on its ticks or in its tooltip once hidden', async ({ page, app }) => {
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

    // The spending pace chart is in a chosen month on Money Map.
    const { month } = await app.api.get('/insights')
    await open(page, `/money-map/${month}`)
    await page.getByText('Day by day', { exact: true }).click()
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
    await openSettingsView(page, 'Payees and rules')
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
    await open(page, '/transactions')
    await figuresLoaded(page)
    await withFilters(page, async (where) => {
      await where.getByLabel('Minimum amount').fill('500')
      // Shown: the check sees the typed amount, so it can catch it hidden.
      expect((await moneyLeaks(page)).length, 'the range field with amounts shown').toBeGreaterThan(0)
    })
    // In a narrow window the button is in the More sheet, over the screen: what was typed stays.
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

  test('hiding amounts leaves Check on the card the person had reached', async ({ page, app }) => {
    await fewWaiting(app)
    await open(page, '/check')
    const card = page.getByRole('group', { name: /^Payment (to|from) / })
    for (let i = 0; i < 2; i++) {
      const before = await card.getAttribute('aria-label')
      await page.getByRole('button', { name: /^Next/ }).click()
      await expect(card).not.toHaveAttribute('aria-label', before)
    }
    const reached = await card.getAttribute('aria-label')
    await hideWithButton(page)
    await expectNoLeaks(page, 'Check')
    // A hidden amount reads differently in the name, so the payee and date are what is compared.
    const who = (label) => label.replace(/[−+]?₹[\d,.]+|Amount hidden/g, '')
    expect(who(await card.getAttribute('aria-label'))).toBe(who(reached))
  })
})

test.describe('J6 privacy mode on a card the model sorted', () => {
  test('the Why line on a Check card keeps its clean sentence and carries no digit, with amounts hidden', async ({ page, app }) => {
    await sortedByServer(app.api, (await uploadFixture(app.api)).id)
    const queue = await app.api.get('/annotations/review-queue')
    const item = queue.find((i) => i.suggestions.some((s) => s.why))
    expect(item, 'a payment the model sorted with a reason').toBeTruthy()
    await open(page, '/check')
    await hideWithButton(page)
    const card = await skipToPayment(page, new RegExp(item.payee.replace(/[^\w ]/g, '.')))
    const why = card.locator('p', { hasText: /^Why: / }).first()
    await expect(why).toHaveText(`Why: ${CLEAN_REASON}`)
    expect(await why.innerText()).not.toMatch(/\d|confidence/i)
  })
})

// What R10 added: the block of changes and the year page, on screen and on paper.
test.describe('J6 privacy on the changes and the year', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  /** Every bank reference the block of October and the year's totals carry. */
  async function references(app) {
    const changes = await app.api.get('/months/2026-10/changes')
    const { evidence } = await app.api.get('/years/2026-27')
    const block = changes.paid_twice.flatMap((p) => p.payments.map((x) => x.ref))
    const year = evidence.flatMap((g) => g.items.map((i) => i.ref)).filter(Boolean)
    expect([block.length, year.length > 0], 'references to look for').toEqual([2, true])
    return { block, year }
  }

  /** The page's words without the masked figures. */
  const readable = (page) => page.evaluate(() => {
    const clone = document.body.cloneNode(true)
    for (const el of clone.querySelectorAll('[data-privacy-mask]')) el.remove()
    return clone.textContent
  })

  async function expectNothingReadable(page, refs, where) {
    await expectNoLeaks(page, where)
    expect(await accessibleMoneyLeaks(page), `money read out on ${where}`).toEqual([])
    const text = `${await readable(page)} ${await page.locator('body').ariaSnapshot()}`
    expect(refs.filter((ref) => text.includes(ref)), `references showing on ${where}`).toEqual([])
  }

  test('neither the changes nor the year show an amount or a reference once hidden', async ({ page, app }) => {
    const refs = await references(app)
    await open(page, '/month/2026-10')
    const block = page.getByRole('region', { name: 'Since September' })
    // Shown: the references are there to be found, so their absence means something.
    await expect(block).toContainText(refs.block[0])
    await hideWithButton(page)
    await block.getByRole('button', { name: /^Bank fees/ }).click()
    await expectNothingReadable(page, refs.block, 'the changes on This month')

    await open(page, '/month/2026-10/summary')
    await expect(page.getByRole('region', { name: 'Since September' })).toBeVisible()
    await expectNothingReadable(page, refs.block, 'the changes in the summary')

    await open(page, '/money-map/year')
    await openEveryTotal(page)
    await expectNothingReadable(page, refs.year, 'the year page')
  })

  for (const [name, route, which, ready] of [
    ['the month summary', '/month/2026-10/summary', 'block', (page) => expect(page.getByRole('region', { name: 'Since September' })).toBeVisible()],
    ['the year', '/money-map/year', 'year', (page) => expect(page.getByRole('region', { name: 'For your tax papers' })).toBeVisible()],
  ]) {
    test(`${name} prints its amounts and references when shown, and dots when hidden`, async ({ page, app }) => {
      const refs = (await references(app))[which]
      await open(page, route)
      await ready(page)
      const shown = pdfText((await printed(page)).pdf)
      expect(shown, 'amounts on paper').toMatch(/₹\s?\d/)
      expect(refs.filter((ref) => !shown.includes(ref)), 'references missing from paper').toEqual([])

      await hideWithButton(page)
      const hidden = pdfText((await printed(page)).pdf)
      expect(hidden, 'the page is there').toContain(name === 'the year' ? 'For your tax papers' : 'Since September')
      expect(hidden.match(/₹\s?[−-]?\d[\d,.]*/g) ?? [], 'amounts on paper with amounts hidden').toEqual([])
      expect(refs.filter((ref) => hidden.includes(ref)), 'references on paper with amounts hidden').toEqual([])
      expect(hidden).toContain('••••')
      // A reference prints as dots by itself, so for the totals look on a total's own line:
      // without the print rule its blur is a picture, and the line ends at the count.
      if (which === 'year') expect(hidden, 'dots for a tax total').toMatch(/^Rent \d+ transactions? ••••$/m)
    })
  }
})
