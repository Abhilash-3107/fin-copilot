// Helpers for reading figures off the screen. They work from visible text, so
// they survive restyling as long as the words and the rupee figures stay.
import { expect } from '@playwright/test'

const RUPEE = /(−|-|\+)?\s*₹\s*([\d,]+(?:\.\d+)?)/g

/** Every rupee figure in a piece of text, as numbers. A leading minus makes it negative. */
export function rupeeFigures(text) {
  return [...text.matchAll(RUPEE)].map(([, sign, digits]) => {
    const value = Number(digits.replaceAll(',', ''))
    return sign === '−' || sign === '-' ? -value : value
  })
}

/** The first rupee figure in a piece of text. Throws if there is none. */
export function firstRupees(text) {
  const [first] = rupeeFigures(text)
  if (first === undefined) throw new Error(`No rupee figure in: ${JSON.stringify(text)}`)
  return first
}

/** The figure in the block that carries `label`, e.g. a tile labelled "Kept". */
export async function figureNear(page, label) {
  const block = page.getByText(label, { exact: true }).first().locator('..')
  await expect(block).toBeVisible()
  return firstRupees(await block.innerText())
}

/**
 * The card under a heading: the nearest ancestor of the heading's text that
 * holds a table or a list. A card is a div or, when it is a labelled region, a
 * section. `heading` is a string or a regular expression.
 */
export function sectionOf(page, heading) {
  return page
    .getByText(heading)
    .first()
    .locator('xpath=ancestor::*[self::div or self::section][.//table or .//ul][1]')
}

/**
 * What proves a route has rendered, and not the page that was showing before.
 * A route with a heading names it. The Transactions page waits for its search box. Check
 * has neither, so open() waits for the request only that page makes, its queue.
 */
const MONTH_HEADING = /^(This month|January|February|March|April|May|June|July|August|September|October|November|December)$/
const ARRIVED = {
  // The month page names its month once the figures are in; before that, and on an empty ledger, "This month".
  '/month': (page) => page.getByRole('heading', { level: 1, name: MONTH_HEADING }),
  '/month/month': (page) => page.getByRole('heading', { level: 1, name: MONTH_HEADING }),
  // The year page names its year once the list of years is in.
  '/money-map/year': (page) => page.getByRole('heading', { level: 1, name: /^(April \d{4} to March \d{4}|\d{4})$/ }),
  '/add': (page) => page.getByRole('list', { name: 'Steps' }),
  '/money-map': (page) => page.getByRole('heading', { level: 1, name: 'Money Map', exact: true }),
  '/month/summary': (page) => page.getByRole('heading', { level: 1, name: /summary$/ }),
  '/people': (page) => page.getByRole('heading', { name: 'People', exact: true }),
  // The Groups view is People with the Groups link current.
  '/people/groups': (page) => page.getByRole('navigation', { name: 'People views' }).getByRole('link', { name: 'Groups', exact: true }).and(page.locator('[aria-current="page"]')),
  '/statements': (page) => page.getByRole('heading', { name: 'Statements', exact: true, level: 1 }),
  '/settings': (page) => page.getByRole('heading', { name: 'Settings', exact: true }),
  '/transactions': (page) => page.getByRole('searchbox'),
  // Check has no fixed text: its empty and finished states are what some journeys judge.
  '/check': null,
}

/** Go to a route and wait until that page, not the one before it, is on screen. */
export async function open(page, route) {
  const key = route.split('?')[0]
  // Every Settings view has the Settings heading; a month by its address (/month/2026-10, /month/2026-10/summary).
  const generic = key.startsWith('/settings/') ? '/settings' : key.replace(/^\/month\/\d{4}-\d{2}(\/summary)?$/, (m, s) => (s ? '/month/summary' : '/month/month')).replace(/^\/money-map\/\d{4}-\d{2}$/, '/money-map').replace(/^\/money-map\/year\/.*$/, '/money-map/year')
  const arrived = ARRIVED[generic]
  if (arrived === undefined) throw new Error(`open(): no landmark known for ${key}. Add it to ARRIVED in lib/ui.js.`)
  // Hash navigation inside the page does not reload it, so a route that is
  // already showing would keep its old data. Reload for a fresh read.
  const same = new URL(page.url(), 'http://x').hash === `#${route}`
  const queue = key === '/check' ? page.waitForResponse((r) => r.url().includes('/api/annotations/review-queue')) : null
  if (same) await page.reload()
  else await page.goto(`/#${route}`)
  await queue
  if (arrived) await expect(arrived(page)).toBeVisible()
  await expect(page.getByRole('main')).toBeVisible()
}

/**
 * Sum what a Transactions list shows: money out is the bare figure, money in carries
 * a plus and takes from it, so the total is the net spend the figure a user clicked claims.
 */
export async function visibleSpend(page) {
  const amounts = await page.getByRole('row').locator('td[data-label="Amount"]').allInnerTexts()
  let out = 0
  for (const text of amounts) {
    const value = Math.abs(firstRupees(text))
    out += text.trim().startsWith('+') ? -value : value
  }
  return Math.round(out * 100) / 100
}

/**
 * Wait until a Transactions list has finished loading its rows. The Transactions page's own
 * button comes first, so a row of another page, or of this one still loading,
 * cannot satisfy the wait.
 */
export async function waitForRows(page) {
  await ARRIVED['/transactions'](page).waitFor()
  await expect(page.getByRole('row').nth(1)).toBeVisible()
}

const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December'

/**
 * Words that say over what period a figure is counted: "all time", "every
 * month", "in November" or "November 2026". A bare month name does not count,
 * because a person called April would satisfy it.
 */
export const PERIOD_WORDS = new RegExp(
  `all[ -]time|every month|lifetime|since\\s+(?:${MONTHS})|this month|\\b(?:in|during|for)\\s+(?:${MONTHS})\\b|\\b(?:${MONTHS})\\s+\\d{4}\\b`,
  'i',
)

/** Settings views, by the name the list shows: the path of each. */
export const SETTINGS_VIEW = {
  Categorising: 'categorising', Categories: 'categories', 'Payees and rules': 'rules', Assistant: 'assistant', Changes: 'changes', 'Your data': 'data', Appearance: 'appearance',
}

/** Open Settings on one of its views, by following its link in the Settings list (a name matches whole). */
export async function openSettingsView(page, name) {
  if (!new URL(page.url(), 'http://x').hash.startsWith('#/settings')) await open(page, '/settings')
  await page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name, exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`#/settings/${SETTINGS_VIEW[name]}$`))
}

// What a leak looks like: a rupee amount (the minus may come before the rupee
// sign or after it), or a share of money.
const LEAK_PATTERNS = [
  /.{0,30}[₹]\s*[-−]?\d.{0,20}/g,
  /.{0,30}\d+\s*%\s*(of\s+)?(what came in|money in|money out).{0,10}/gi,
  /.{0,10}\b(kept|saved|spent)\b.{0,24}\d+\s*%.{0,10}/gi,
]
const patternArgs = () => LEAK_PATTERNS.map((re) => [re.source, re.flags])

/**
 * What privacy mode must hide, found on the screen as it is now. A hidden
 * figure stays in the page, blurred, inside an element marked
 * data-privacy-mask (and aria-hidden), so the walk skips those. What is left
 * must hold no rupee amount and no percentage of money. Text, tooltips, the
 * title, aria-label, placeholder and alt of every element, and the value of
 * every field are read. Confidence and accuracy percentages are not money and
 * are left alone. Returns the offending snippets.
 *
 * `allow` is for what is deliberately not hidden: `fields` lists the
 * accessible names (a prefix is enough) of number fields whose value may show,
 * `text` lists regular expressions for sentences that may show an amount.
 * A number field holds money in digits with no rupee sign, so any one that is
 * not allowed counts as a leak.
 */
export async function moneyLeaks(page, allow = {}) {
  const { fields = [], text: allowedText = [] } = allow
  return page.evaluate(
    ({ patterns, fields, allowedText }) => {
      const allowed = allowedText.map((source) => new RegExp(source, 'g'))
      const fieldLeaks = []
      const seen = []
      // Fields first, read from the page itself: a value typed or set after load
      // is a property, not an attribute.
      const nameOf = (el) =>
        el.getAttribute('aria-label') || [...(el.labels ?? [])].map((l) => l.textContent).join(' ').trim()
      for (const el of document.querySelectorAll('input, textarea')) {
        const value = el.value ?? ''
        if (!value) continue
        const name = nameOf(el)
        if (fields.some((f) => name.startsWith(f))) continue
        // A field the page has blurred as a hidden figure is masked, as a figure in the text is.
        if (el.closest('[data-privacy-mask]') && getComputedStyle(el).filter.includes('blur')) continue
        if (el.type === 'number' || /₹\s*[-−]?\d/.test(value)) fieldLeaks.push(`field "${name || el.type}": ${value}`)
      }

      const clone = document.body.cloneNode(true)
      for (const el of clone.querySelectorAll('[data-privacy-mask]')) el.remove()
      for (const el of clone.querySelectorAll('script, style')) el.remove()
      // A space between elements keeps "39%" and "of what came in" in one sentence
      // while stopping neighbouring cells from running together.
      const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT)
      let body = ''
      for (let node = walker.nextNode(); node; node = walker.nextNode()) body += ` ${node.nodeValue}`
      seen.push(body.replace(/\s+/g, ' '))
      for (const el of clone.querySelectorAll('*')) {
        for (const name of ['title', 'aria-label', 'placeholder', 'alt']) {
          const value = el.getAttribute(name)
          if (value) seen.push(value)
        }
      }
      const res = patterns.map(([source, flags]) => new RegExp(source, flags))
      const lines = seen.map((line) => allowed.reduce((rest, re) => rest.replace(re, ' '), line))
      return [...fieldLeaks, ...lines.flatMap((line) => res.flatMap((re) => line.match(re) ?? []))]
    },
    { patterns: patternArgs(), fields, allowedText: allowedText.map((re) => re.source) },
  )
}

/**
 * What a screen reader is given: the page's accessibility tree, as text, held
 * to the same patterns. A hidden figure must read as "Amount hidden", not as
 * its digits. Returns the offending snippets.
 */
export async function accessibleMoneyLeaks(page) {
  const tree = await page.locator('body').ariaSnapshot()
  return LEAK_PATTERNS.flatMap((re) => tree.match(re) ?? [])
}

/**
 * Check: bring up the card for a payment whose accessible name ("Payment to X") matches
 * `pattern`, and return it. With many waiting Check lists them by payee, so its row is opened;
 * one at a time, "s" (Later) goes past the other cards, which are not the journey's business.
 */
export async function skipToPayment(page, pattern) {
  const wanted = page.getByRole('group', { name: pattern })
  const anyCard = page.getByRole('group', { name: /^(Payment to|Money from) / })
  const list = page.getByRole('region', { name: 'Waiting, by payee' })
  await expect(anyCard.or(list)).toBeVisible()
  if (await list.isVisible()) {
    const more = list.getByRole('button', { name: /^Show \d+ more$/ })
    if (await more.isVisible()) await more.click()
    const rows = list.getByRole('listitem')
    const names = await rows.evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')))
    const at = names.findIndex((name) => pattern.test(`Payment to ${name}`))
    expect(at, `a row for ${pattern} among ${names.join(', ')}`).toBeGreaterThanOrEqual(0)
    await rows.nth(at).getByRole('button', { name: /^(Change|Choose)$/ }).click()
  } else {
    for (let i = 0; i < 12; i++) {
      const label = await anyCard.getAttribute('aria-label')
      if (pattern.test(label)) break
      await page.keyboard.press('s')
      await expect(anyCard).not.toHaveAttribute('aria-label', label)
    }
  }
  await expect(wanted).toBeVisible()
  return wanted
}

/** Choose statement files on the adding screen; they are sent at once. */
export async function chooseStatements(page, files) {
  await open(page, '/add')
  await page.locator('input[type=file]').setInputFiles(files)
}

/** Wait until the adding screen has moved on to the month of the statements. */
export async function landedOnMonth(page) {
  await expect(page).toHaveURL(/#\/month\/\d{4}-\d{2}$/)
}

/**
 * Answer most of the waiting queue through the API, so that Check asks one card at a time:
 * the first four stay, and any `keep` picks. Returns what still waits.
 */
export async function fewWaiting(app, keep = () => false, first = 4) {
  let queue = await app.api.get('/annotations/review-queue')
  const kept = new Set(queue.filter((item, at) => at < first || keep(item)).map((item) => item.transaction_id))
  for (let next = queue.find((item) => !kept.has(item.transaction_id)); next; next = queue.find((item) => !kept.has(item.transaction_id))) {
    await app.api.post('/annotations/bulk-label', { transaction_ids: [next.transaction_id], label: { category: 'Shopping' } })
    queue = await app.api.get('/annotations/review-queue')
  }
  return queue
}

/** Open the More sheet of a narrow window, and return it. */
export async function openMore(page) {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'More', exact: true }).click()
  const sheet = page.getByRole('dialog', { name: 'More' })
  await expect(sheet).toBeVisible()
  return sheet
}

/**
 * Follow a link to a screen. From 800px the menu at the side lists them all; below that the
 * bar along the bottom has three of them, and the rest are in its More sheet.
 */
export async function goTo(page, name) {
  const nav = page.getByRole('navigation', { name: 'Main' })
  const link = nav.getByRole('link', { name, exact: true })
  await expect(nav).toBeVisible()
  if (await link.isVisible()) return link.click()
  await (await openMore(page)).getByRole('link', { name, exact: true }).click()
}

/**
 * Press Search or Hide amounts where a person finds it: the foot of the menu, or the More sheet
 * of a narrow window. Search takes the sheet's place; after Hide amounts the sheet is closed
 * again. The screen behind stays as it was.
 */
export async function pressShellButton(page, name) {
  const button = page.getByRole('button', { name, exact: true })
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible()
  if (await button.isVisible()) return button.click()
  const sheet = await openMore(page)
  await sheet.getByRole('button', { name, exact: true }).click()
  if (name !== 'Search') await sheet.getByRole('button', { name: 'Close' }).click()
  await expect(sheet).toBeHidden()
}

/**
 * Run `fn` with the Transactions filters in reach, and give it where to look for them: the sheet
 * the Filter button opens, closed again afterwards, because the page behind an open sheet is inert.
 */
export async function withFilters(page, fn) {
  await page.getByRole('button', { name: /^Filter(,|$)/ }).click()
  const sheet = page.getByRole('dialog', { name: 'Filter' })
  await expect(sheet).toBeVisible()
  try {
    return await fn(sheet)
  } finally {
    await sheet.getByRole('button', { name: 'Done' }).click()
    await expect(sheet).toBeHidden()
  }
}

/** Open every total of the year page's tax section, so its transactions are on screen. */
export async function openEveryTotal(page) {
  const totals = page.getByRole('region', { name: 'For your tax papers' }).getByRole('button', { expanded: false })
  await expect(totals.first()).toBeVisible()
  while ((await totals.count()) > 0) await totals.first().click()
}

/** Press an answer to a request for a change. The buttons ignore presses for half a second after they appear. */
export async function answer(page, button) {
  await expect(button).toBeVisible()
  // Both clocks: the page's own, which the harness pins, and the real one.
  await page.clock.runFor(600)
  await page.waitForTimeout(600)
  await button.click()
}
