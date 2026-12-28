// J4 - Check from the keyboard. With the demo ledger: a few transactions are answered one card
// at a time without the mouse (choose by number, type any category with "/", Later with S, take
// back with Z) down to zero, and the month page says what was done. A card with no real guess
// cannot be confirmed with Enter. Many waiting are answered by payee, or all the fairly sure
// ones at once, each one answer that one Undo takes back.
import { test, expect } from '../fixtures.js'
import { fewWaiting, open, skipToPayment, waitForRows, withFilters, pressShellButton } from '../lib/ui.js'
import { sortedByServer, uploadFixture } from '../lib/statement.js'
import { CLEAN_REASON } from '../stub-model.js'

// The one progress indicator: a thin bar on the card, valued by what is answered over everything there is.
const progress = (page) => page.getByRole('progressbar', { name: 'Check progress' })
const expectProgress = async (page, answered, total) => {
  await expect(progress(page)).toHaveAttribute('aria-valuenow', String(answered))
  await expect(progress(page)).toHaveAttribute('aria-valuemax', String(total))
}
const card = (page) => page.getByRole('group', { name: /^Payment to / })
// After the last answer the month page says what was done, with its Undo.
const done = (page) => page.getByText(/transactions? checked$/)
const confirmButton = (page) => page.getByRole('button', { name: /^(Yes,|Save as) / })
const answers = /\/api\/annotations\/(bulk-label|[^/]+\/confirm)$/

/** How many payments have been answered, as the progress line says it, 'done' on the finish screen, or null while the page is between the two. */
async function where(page) {
  // allInnerTexts() does not wait: the progress line goes away the moment the
  // last card is answered, and innerText() on it would then wait out the whole
  // action timeout between the two checks.
  const [answered] = await progress(page).evaluateAll((bars) => bars.map((bar) => bar.getAttribute('aria-valuenow')))
  if (answered === undefined) return (await done(page).isVisible()) ? 'done' : null
  return answered
}

/** Wait for the page to move on from `before`: another card answered, or the finish. */
async function movedOn(page, before) {
  await expect.poll(async () => (await where(page)) ?? before, { message: 'Check should move on' }).not.toBe(before)
}

/** The page's own state once it has settled on a card or the finish. */
async function settled(page) {
  let state = null
  await expect(async () => {
    state = await where(page)
    expect(state, 'Check should show a card or the finish').not.toBeNull()
  }).toPass()
  return state
}

/** Answer the card on screen with the keyboard alone, and wait until the page has moved on. */
async function sortWithKeys(page) {
  const before = await settled(page)
  if (await page.getByText('Which category is it?').isVisible()) {
    // With nothing suggested, the pick is the answer; else Enter still has to save it.
    const atOnce = await page.getByRole('combobox', { name: 'Choose a category' }).isVisible()
    await page.keyboard.press('/')
    await page.keyboard.type('groc')
    await expect(page.getByRole('option', { name: 'Food & Dining > Groceries' })).toBeVisible()
    await page.keyboard.press('Enter') // picks "Food & Dining > Groceries"
    if (atOnce) return movedOn(page, before)
  }
  await expect(confirmButton(page)).toBeVisible()
  await page.keyboard.press('Enter')
  await movedOn(page, before)
}


/** Press Tab until `target` has focus. Throws if Tab never gets there: the control is not in the tab order. */
async function tabTo(page, target, max = 40) {
  for (let i = 0; i < max; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return
    await page.keyboard.press('Tab')
  }
  throw new Error(`Tab never reached ${target}`)
}

/** Count every click that came from a pointer. A key that activates a button also fires "click", with detail 0. */
async function watchPointerClicks(page) {
  await page.evaluate(() => {
    window.__pointerClicks = 0
    document.addEventListener('click', (e) => { if (e.detail > 0) window.__pointerClicks += 1 }, true)
  })
  return () => page.evaluate(() => window.__pointerClicks)
}

const CAFE = { category: 'Food & Dining', subcategory: 'Cafe & Snacks' }
const CHAI_WALA = 'CHAI WALA CORNER'

/** CHAI WALA CORNER's waiting transaction, and its earlier ones that have a category. */
async function chaiWalaIn(app) {
  const waiting = (await app.api.get('/annotations/review-queue')).find((i) => i.payee === CHAI_WALA)
  const earlier = (await app.api.get('/transactions?limit=500&include=annotation'))
    .filter((t) => t.counterparty_key === waiting.counterparty_key && t.id !== waiting.transaction_id && t.annotation_id)
  expect(earlier.length, `earlier payments to ${CHAI_WALA}`).toBeGreaterThanOrEqual(3)
  return { waiting, earlier }
}
const answerFor = (app, transaction, label) => app.api.patch(`/annotations/${transaction.annotation_id}`, label)
const waits = async (app, { transaction_id: id }) => (await app.api.get('/annotations/review-queue'))
  .some((i) => i.transaction_id === id || i.members?.some((m) => m.transaction_id === id))

test.describe('J4 sort from the keyboard', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  test('every waiting payment is sorted without the mouse, and the finish says what was achieved', async ({ page, app }) => {
    // One answer about a payee settles its waiting transaction, so that one never comes up.
    // (Chosen because no built-in rule settles it.)
    const chaiWala = await chaiWalaIn(app)
    await answerFor(app, chaiWala.earlier[0], CAFE)
    expect(await waits(app, chaiWala.waiting), 'the waiting payment after one answer about its payee').toBe(false)
    const waiting = (await app.api.get('/annotations/review-queue')).length
    expect(waiting, 'payments waiting in Check').toBeGreaterThanOrEqual(13)

    const posted = []
    page.on('request', (r) => { if (r.method() === 'POST' && answers.test(r.url())) posted.push(r.url()) })
    const few = (await fewWaiting(app)).length
    const rulesBefore = (await app.api.get('/annotations/learned-rules')).length
    await open(page, '/check')
    await expect(card(page)).toBeFocused()
    await expectProgress(page, 0, few)

    // The first card has no guess: Enter does not answer it.
    await expect(page.getByText('Which category is it?')).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page.getByText('Which category is it?')).toBeVisible()
    expect(posted, 'answers sent after Enter on a card with no guess').toEqual([])

    // S sets a card aside and Z brings it back.
    const first = await card(page).getAttribute('aria-label')
    await page.keyboard.press('s')
    await expect(card(page)).not.toHaveAttribute('aria-label', first)
    await expect(page.getByText(/^Set .+ aside for later$/)).toBeVisible()
    await page.keyboard.press('z')
    await expect(card(page)).toHaveAttribute('aria-label', first)
    await expectProgress(page, 0, few)

    // Type a category and pick it: with nothing suggested, that is the answer. Then take it back.
    await page.keyboard.press('/')
    await page.keyboard.type('groc')
    await expect(page.getByRole('option', { name: 'Food & Dining > Groceries' })).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page.getByText('Categorised as Food & Dining > Groceries')).toBeVisible()
    await expectProgress(page, 1, few)
    await page.keyboard.press('z')
    await expectProgress(page, 0, few)
    await expect(card(page)).toHaveAttribute('aria-label', first)

    // Now the whole queue, one card at a time, from the keyboard.
    for (let i = 0; i < few + 5 && (await settled(page)) !== 'done'; i++) {
      await sortWithKeys(page)
    }

    await expect(done(page)).toBeVisible()
    expect(await app.api.get('/annotations/review-queue'), 'payments still waiting').toEqual([])
    const counts = await app.api.get('/annotations/review-queue/counts')
    expect(counts).toMatchObject({ unsorted: 0, guesses: 0, set_aside: 0 })

    // The month page says how many were checked, and the payees that now categorise themselves (the server's count).
    await expect(page).toHaveURL(/#\/month/)
    await expect(done(page)).toHaveText(/^All \d+ transactions checked$/)
    const newRules = (await app.api.get('/annotations/learned-rules')).length - rulesBefore
    expect(newRules, 'payees that became learned rules').toBeGreaterThanOrEqual(1)
    const sentence = newRules === 1 ? '1 payee will be categorised on its own from now on.' : `${newRules} payees will be categorised on their own from now on.`
    await expect(page.getByText(sentence)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Undo' }).first()).toBeVisible()
  })

  test('a payee whose answers disagree keeps what is sorted, and asks with what was chosen before', async ({ page, app }) => {
    const { waiting, earlier } = await chaiWalaIn(app)
    await answerFor(app, earlier[0], CAFE)
    await answerFor(app, earlier[1], CAFE)
    expect(await waits(app, waiting), 'the waiting payment after two answers that agree').toBe(false)
    await answerFor(app, earlier[2], { category: 'Shopping', subcategory: null })
    expect(await waits(app, waiting), 'the sorted payment once the answers disagree').toBe(false)
    // Left without a category, it is asked about.
    const sorted = (await app.api.get('/transactions?limit=500&include=annotation')).find((t) => t.id === waiting.transaction_id)
    await answerFor(app, sorted, { category: 'Uncategorized', subcategory: null })
    expect(await waits(app, waiting), 'the payment with no category').toBe(true)
    await open(page, '/check')
    const asked = await skipToPayment(page, new RegExp(CHAI_WALA))
    await expect(asked.getByText(`You chose this 2 times for ${CHAI_WALA}`)).toBeVisible()
  })

  test('a payment is sorted with Tab, Space and Enter alone: reaching Check, choosing, confirming and moving on, with no pointer click at all', async ({ page, app }) => {
    // The few that stay include one with a guess, to choose from its list.
    const guessed = (await app.api.get('/annotations/review-queue')).find((i) => i.category && i.category !== 'Uncategorized')
    const waiting = (await fewWaiting(app, (i) => i.transaction_id === guessed.transaction_id)).length
    await open(page, '/month')
    const pointerClicks = await watchPointerClicks(page)

    // Check is not in the menu: from This month, Tab to the line that says what is waiting
    // and follow its link with Enter.
    const queue = page.waitForResponse((r) => r.url().includes('/api/annotations/review-queue'))
    await tabTo(page, page.getByRole('link', { name: /^(Check|Categorise) (it|them)$/ }).first())
    await page.keyboard.press('Enter')
    await queue
    await expect(card(page)).toBeFocused()
    await expectProgress(page, 0, waiting)

    // The first card has nothing to suggest. Tab to the category field, type and pick: that answers it.
    await expect(page.getByText('Which category is it?')).toBeVisible()
    await tabTo(page, page.getByRole('combobox', { name: 'Choose a category' }))
    await page.keyboard.type('groc')
    await expect(page.getByRole('option', { name: 'Food & Dining > Groceries' })).toBeVisible()
    await page.keyboard.press('Enter')
    await expectProgress(page, 1, waiting)

    // The next card takes the keyboard, so nothing is left to reach for.
    await expect(card(page)).toBeFocused()

    // Later until a card with a suggestion comes up, open its choices, choose with Space and answer with Enter.
    for (let i = 0; i < waiting && !(await page.getByText('Is this right?').isVisible()); i++) {
      const label = await card(page).getAttribute('aria-label')
      await tabTo(page, page.getByRole('button', { name: 'Later' }))
      await page.keyboard.press('Enter')
      await expect(card(page)).not.toHaveAttribute('aria-label', label)
    }
    await tabTo(page, card(page).getByRole('button', { name: 'Change', exact: true }))
    await page.keyboard.press('Enter')
    const suggestion = card(page).locator('button[aria-pressed]').first()
    await tabTo(page, suggestion)
    await page.keyboard.press('Space')
    await expect(suggestion).toHaveAttribute('aria-pressed', 'true')
    await expect(card(page).locator('button[aria-pressed="true"]')).toHaveCount(1)
    await tabTo(page, confirmButton(page))
    const answered = page.waitForResponse((r) => answers.test(r.url()) && r.request().method() === 'POST')
    await page.keyboard.press('Enter')
    expect((await answered).ok()).toBe(true)
    // The next card takes the keyboard; after the last one, the title of the finish does.
    await expect(card(page).or(page.getByRole('heading', { level: 1, name: 'Check' }))).toBeFocused()
    expect(await pointerClicks(), 'clicks that came from a pointer').toBe(0)
  })

  test('a card with no real guess cannot be confirmed with Enter', async ({ page, app }) => {
    // Leave only the payment whose guess is Uncategorized waiting.
    const queue = await app.api.get('/annotations/review-queue')
    const uncategorized = queue.find((i) => i.category === 'Uncategorized')
    expect(uncategorized, 'a payment guessed as Uncategorized').toBeDefined()
    for (const item of queue.filter((i) => i !== uncategorized)) {
      await app.api.post('/annotations/review-queue/skip', { transaction_id: item.transaction_id })
    }
    const posted = []
    page.on('request', (r) => { if (r.method() === 'POST' && answers.test(r.url())) posted.push(r.url()) })

    await open(page, '/check')
    await expect(page.getByText('Which category is it?')).toBeVisible()
    await expect(page.getByRole('button', { name: /^(Yes,|Save as) / })).toHaveCount(0)
    await page.keyboard.press('Enter')
    await expect(page.getByText('Which category is it?')).toBeVisible()
    expect(posted).toEqual([])

    // Choosing a category is what makes it answerable.
    await page.keyboard.press('/')
    await page.keyboard.type('groc')
    await expect(page.getByRole('option', { name: 'Food & Dining > Groceries' })).toBeVisible()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    // The others are set aside, so Check says so instead of "all done".
    await expect(page.getByText(/transactions are set aside/)).toBeVisible()
    expect(posted).toHaveLength(1)
  })

  test('typing a category that starts with S, Z or A sorts that card and does nothing else', async ({ page, app }) => {
    await fewWaiting(app)
    const queue = await app.api.get('/annotations/review-queue')
    const waiting = queue.length
    const [first] = queue

    await open(page, '/check')
    await expect(card(page)).toHaveAttribute('aria-label', `Payment to ${first.payee ?? first.raw_description}`)
    await page.keyboard.press('/')
    await page.keyboard.type('shop') // S is a shortcut on the card, and plain text in the filter
    await expect(page.getByRole('combobox', { name: 'Choose a category' })).toHaveValue('shop')
    await page.getByRole('listbox').getByRole('option').first().waitFor()
    expect(await page.getByRole('listbox').getByRole('option').first().innerText()).toMatch(/^Shopping/)
    // Nothing was skipped by the S, and the card is still the one that was on screen.
    await expect(card(page)).toHaveAttribute('aria-label', `Payment to ${first.payee ?? first.raw_description}`)
    expect((await app.api.get('/annotations/review-queue/counts')).set_aside).toBe(0)

    await page.keyboard.press('Enter')
    await expectProgress(page, 1, waiting)
    const row = (await app.api.get('/transactions?limit=500&include=annotation')).find((t) => t.id === first.transaction_id)
    expect(row.category).toBe('Shopping')
    expect((await app.api.get('/annotations/review-queue/counts')).set_aside).toBe(0)
  })

  test('Z restores the payment exactly as it was', async ({ page, app }) => {
    await fewWaiting(app)
    const [bare] = (await app.api.get('/annotations/review-queue')).filter((i) => !i.annotation_id)
    const rowOf = async () => (await app.api.get('/transactions?include=annotation')).find((t) => t.id === bare.transaction_id)
    const before = await rowOf()
    expect(before.annotation_id, 'a payment nothing has labelled').toBeFalsy()

    await open(page, '/check')
    await expect(card(page)).toHaveAttribute('aria-label', `Payment to ${bare.payee ?? bare.raw_description}`)
    await page.keyboard.press('/')
    await page.keyboard.type('groc')
    await expect(page.getByRole('option', { name: 'Food & Dining > Groceries' })).toBeVisible()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await expect(page.getByText('Categorised as Food & Dining > Groceries')).toBeVisible()
    expect((await rowOf()).category).toBe('Food & Dining')

    await page.keyboard.press('z')
    await expect(card(page)).toHaveAttribute('aria-label', `Payment to ${bare.payee ?? bare.raw_description}`)
    expect(await rowOf()).toEqual(before)
  })
})

// The owner's feedback on Check (R5 part G): a category list that shows itself, going back and
// forward between payments, and the queue beside the card or in a sheet.
test.describe('J4 the card, the category list and the queue', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  const picker = (page) => page.getByRole('combobox', { name: 'Choose a category' })
  const nameOf = (item) => `Payment to ${item.payee ?? item.raw_description}`

  test('the category list opens by click and by key and a payment is sorted from it without typing', async ({ page, app }) => {
    await fewWaiting(app)
    const waiting = (await app.api.get('/annotations/review-queue')).length
    await open(page, '/check')
    await expect(picker(page)).toHaveAttribute('aria-expanded', 'false')

    // A click on the field (or its chevron) lists every category, grouped, with nothing typed.
    await picker(page).click()
    const list = page.getByRole('listbox', { name: 'All categories' })
    await expect(list).toBeVisible()
    expect(await list.getByRole('group').count(), 'categories listed').toBeGreaterThanOrEqual(5)
    expect(await list.getByRole('option').count(), 'choices listed').toBeGreaterThan(await list.getByRole('group').count())
    await page.keyboard.press('Escape')
    await expect(list).toBeHidden()
    await page.getByRole('button', { name: 'Show all categories' }).click()
    await expect(list).toBeVisible()

    // Pick one with the pointer: the card had nothing to suggest, so that answers it.
    await list.getByRole('option', { name: 'Food & Dining > Groceries' }).click()
    await expectProgress(page, 1, waiting)
    await page.keyboard.press('z')
    await expectProgress(page, 0, waiting)

    // The "/" key opens it too, and the arrows and Enter pick, still without typing.
    await page.keyboard.press('/')
    await expect(list).toBeVisible()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expectProgress(page, 1, waiting)
  })

  test('go back one payment, change its answer, and go forward again, with the counts and the ledger right', async ({ page, app }) => {
    await fewWaiting(app)
    const queue = await app.api.get('/annotations/review-queue')
    const [first, second] = queue
    const countsBefore = await app.api.get('/annotations/review-queue/counts')
    const rowOf = async (id) => (await app.api.get('/transactions?limit=500&include=annotation')).find((t) => t.id === id)
    const before = await rowOf(first.transaction_id)

    await open(page, '/check')
    await expect(card(page)).toHaveAttribute('aria-label', nameOf(first))
    // Next and Previous move without answering anything.
    await expect(page.getByRole('button', { name: /^Previous/ })).toBeDisabled()
    await page.getByRole('button', { name: /^Next/ }).click()
    await expect(card(page)).toHaveAttribute('aria-label', nameOf(second))
    await page.getByRole('button', { name: /^Previous/ }).click()
    await expect(card(page)).toHaveAttribute('aria-label', nameOf(first))
    await expectProgress(page, 0, queue.length)
    expect(await app.api.get('/annotations/review-queue/counts')).toEqual(countsBefore)

    // Answer the first payment, then go back to it with the key.
    await picker(page).click()
    await page.getByRole('listbox').getByRole('option', { name: 'Food & Dining > Groceries' }).click()
    await expect(card(page)).toHaveAttribute('aria-label', nameOf(second))
    await expectProgress(page, 1, queue.length)
    await page.keyboard.press('p')
    await expect(card(page)).toHaveAttribute('aria-label', nameOf(first))
    await expect(page.getByText('You categorised this as Food & Dining > Groceries.')).toBeVisible()
    await expect(page.getByRole('button', { name: /^(Yes,|Save as) / })).toHaveCount(0)
    expect((await rowOf(first.transaction_id)).category).toBe('Food & Dining')

    // Change the answer: it goes through undo, so the payment is exactly as it was and open again.
    await page.getByRole('button', { name: 'Change answer' }).click()
    await expect(page.getByText('Which category is it?').or(page.getByRole('button', { name: /^(Yes,|Save as) / }))).toBeVisible()
    await expectProgress(page, 0, queue.length)
    expect(await rowOf(first.transaction_id)).toEqual(before)
    expect(await app.api.get('/annotations/review-queue/counts')).toEqual(countsBefore)

    // Answer it differently, and go forward.
    await picker(page).click()
    await page.getByRole('listbox').getByRole('option', { name: 'Shopping' }).first().click()
    await expectProgress(page, 1, queue.length)
    await expect(card(page)).toHaveAttribute('aria-label', nameOf(second))
    expect((await rowOf(first.transaction_id)).category).toBe('Shopping')
    const countsAfter = await app.api.get('/annotations/review-queue/counts')
    expect(countsAfter.unsorted + countsAfter.guesses, 'payments still waiting').toBe(countsBefore.unsorted + countsBefore.guesses - 1)
    await page.keyboard.press('p')
    await expect(page.getByText('You categorised this as Shopping.')).toBeVisible()
    await page.keyboard.press('n')
    await expect(card(page)).toHaveAttribute('aria-label', nameOf(second))
  })

  test('the queue lists the transactions, marks answered ones, and a click jumps to one', async ({ page, app }) => {
    const queue = await fewWaiting(app)
    await open(page, '/check')
    const lines = async () => {
      await page.getByRole('button', { name: 'Queue', exact: true }).click()
      const sheet = page.getByRole('dialog', { name: /^Queue/ })
      await expect(sheet).toBeVisible()
      return sheet.getByRole('list', { name: 'Transactions in this session' }).getByRole('button')
    }

    // One line per waiting transaction, the one on screen marked, and nothing about how it was labelled.
    let buttons = await lines()
    await expect(buttons.filter({ hasText: /^Waiting|^Categorised|^Set aside/ })).toHaveCount(queue.length)
    await expect(buttons.first()).toHaveAttribute('aria-current', 'true')
    expect(await page.getByRole('dialog', { name: /^Queue/ }).innerText()).not.toMatch(/guess|from history|\d+% sure|remembered/i)

    // Jump to the third one.
    await buttons.nth(2).click()
    await expect(card(page)).toHaveAttribute('aria-label', nameOf(queue[2]))
    await expect(page.getByRole('dialog', { name: /^Queue/ })).toHaveCount(0)
    await expectProgress(page, 0, queue.length)

    // Answer it; the line says so, and going back to it shows the answer.
    await page.keyboard.press('/')
    await page.getByRole('listbox').getByRole('option', { name: 'Food & Dining > Groceries' }).click()
    await page.keyboard.press('Enter')
    await expectProgress(page, 1, queue.length)
    buttons = await lines()
    await expect(buttons.filter({ hasText: /^Categorised/ })).toHaveCount(1)
    await buttons.filter({ hasText: /^Categorised/ }).click()
    await expect(card(page)).toHaveAttribute('aria-label', nameOf(queue[2]))
    await expect(page.getByText('You categorised this as Food & Dining > Groceries.')).toBeVisible()
  })

  test('the Check card gives a plain reason and no percentage or stage name', async ({ page, app }) => {
    await fewWaiting(app)
    const queue = await app.api.get('/annotations/review-queue')
    expect(queue.some((i) => i.suggestions.some((s) => /\d+%|AI guess|RAG/i.test(s.reason))), 'a reason with an internal in it').toBe(false)
    await open(page, '/check')
    await expect(card(page)).toBeVisible()
    for (let i = 0; i < Math.min(queue.length, 6); i++) {
      expect(await card(page).innerText()).not.toMatch(/\d+% sure|AI guess|\bRAG\b|\bLLM\b|from history/i)
      await page.keyboard.press('n')
    }
  })
})

// Many waiting are grouped by payee: guesses never block, one answer covers a payee, one button
// covers every fairly sure one, and each is a single request that one Undo takes back.
test.describe('J4 many waiting, by payee', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  const list = (page) => page.getByRole('region', { name: 'Waiting, by payee' })

  test('one button confirms every fairly sure guess in one request, and one Undo brings them all back', async ({ page, app }) => {
    const queue = await app.api.get('/annotations/review-queue')
    const countsBefore = await app.api.get('/annotations/review-queue/counts')
    // Nothing waits on the answers: the month page is whole, with the figures, before any of them.
    await open(page, '/month')
    await expect(page.getByRole('region', { name: 'Spent' })).toBeVisible()
    await page.getByRole('link', { name: 'Check them' }).click()

    const posted = []
    page.on('request', (r) => { if (r.method() === 'POST' && /\/api\/annotations\//.test(r.url())) posted.push(new URL(r.url()).pathname) })
    const all = list(page).getByRole('button', { name: /^Confirm \d+$/ })
    const many = Number((await all.innerText()).match(/\d+/)[0])
    expect(many, 'fairly sure guesses in the demo').toBeGreaterThan(1)
    await all.click()
    await expect(page.getByText(new RegExp(`^Confirmed ${many} transactions`)).first()).toBeVisible()
    expect(posted, 'one request').toEqual(['/api/annotations/confirm-guesses'])
    expect((await app.api.get('/annotations/review-queue')).length).toBeLessThanOrEqual(queue.length - many)

    await page.getByRole('button', { name: 'Undo last' }).click()
    await expect.poll(async () => (await app.api.get('/annotations/review-queue')).length).toBe(queue.length)
    expect(await app.api.get('/annotations/review-queue/counts')).toEqual(countsBefore)
    await expect(list(page).getByRole('button', { name: `Confirm ${many}` })).toBeVisible()
  })

  // What the button confirms can be read first, and a month is checked without the others.
  test('a month is checked on its own, with every transaction the button confirms on the list', async ({ page, app }) => {
    // The demo's guesses are all in its latest month: asked to be surer, the app has some in others.
    await app.api.put('/config', { confidence_threshold: 0.95 })
    const { months } = await app.api.get('/annotations/review-queue/counts')
    expect(Object.keys(months).length, 'months with something waiting in the demo').toBeGreaterThan(1)
    const [month, waiting] = Object.entries(months).sort((a, b) => b[1] - a[1])[0]
    const total = Object.values(months).reduce((t, n) => t + n, 0)

    await open(page, '/check')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${total} transactions to check`)
    await page.getByLabel('Month to check').selectOption(month)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`${waiting} transactions to check`)
    await expect(page.getByLabel('Month to check')).toBeFocused()

    const all = list(page).getByRole('button', { name: /^Confirm \d+$/ })
    const many = Number((await all.innerText()).match(/\d+/)[0])
    // The rows above "These need a look" are the ones the button takes, one or several each.
    const above = await list(page).locator('ul').first().getByRole('listitem').allInnerTexts()
    const listed = above.reduce((t, text) => t + Number(text.match(/(\d+) transactions/)?.[1] ?? 1), 0)
    expect(listed, 'transactions on the list above the rest').toBe(many)

    await all.click()
    await expect(page.getByText(new RegExp(`^Confirmed ${many} transaction`)).first()).toBeVisible()
    const after = (await app.api.get('/annotations/review-queue/counts')).months
    expect(after[month] ?? 0).toBeLessThanOrEqual(waiting - many)
    await page.getByRole('link', { name: 'Finish later' }).click()
    await expect(page).toHaveURL(new RegExp(`#/month/${month}$`))
  })

  test('one Yes answers for a payee, and Z takes it back', async ({ page, app }) => {
    const queue = await app.api.get('/annotations/review-queue')
    await open(page, '/check')
    const rows = list(page).getByRole('listitem')
    const row = rows.filter({ has: page.getByRole('button', { name: 'Yes', exact: true }) }).first()
    const payee = await row.getAttribute('aria-label')
    await row.getByRole('button', { name: 'Yes', exact: true }).click()
    await expect(list(page).getByRole('listitem', { name: payee, exact: true })).toHaveCount(0)
    expect((await app.api.get('/annotations/review-queue')).length).toBeLessThan(queue.length)

    await page.keyboard.press('z')
    await expect(list(page).getByRole('listitem', { name: payee, exact: true })).toHaveCount(1)
    expect((await app.api.get('/annotations/review-queue')).length).toBe(queue.length)
  })

  test('the whole list is answered from the keyboard: Enter is Yes, S is Later, and the keyboard moves down', async ({ page, app }) => {
    await open(page, '/check')
    const rows = list(page).getByRole('listitem')
    await expect(rows.nth(5)).toBeVisible()
    const nameAt = (i) => rows.nth(i).getAttribute('aria-label')
    const focused = () => page.evaluate(() => document.activeElement?.closest('[data-check-row]')?.getAttribute('aria-label') ?? null)
    const [first, second, third] = [await nameAt(0), await nameAt(1), await nameAt(2)]
    await expect.poll(focused).toBe(first)

    await page.keyboard.press('Enter')
    await expect(list(page).getByRole('listitem', { name: first, exact: true })).toHaveCount(0)
    await expect.poll(focused).toBe(second)

    await page.keyboard.press('s')
    await expect(list(page).getByRole('listitem', { name: second, exact: true })).toHaveCount(0)
    await expect.poll(focused).toBe(third)
    await expect.poll(async () => (await app.api.get('/annotations/review-queue/counts')).set_aside).toBeGreaterThan(0)

    await page.keyboard.press('z')
    await expect(list(page).getByRole('listitem', { name: second, exact: true })).toHaveCount(1)
  })
})

// The model's own sentence is shown only as far as it is plain: the clean sentence stays,
// the one with an amount and a confidence in it never reaches the card.
test.describe('J4 the Why line', () => {
  test('shows the model\'s clean sentence and no digit', async ({ page, app }) => {
    await sortedByServer(app.api, (await uploadFixture(app.api)).id)
    const queue = await app.api.get('/annotations/review-queue')
    const item = queue.find((i) => i.suggestions.some((s) => s.why))
    expect(item, 'a payment the model sorted with a reason').toBeTruthy()
    expect(item.suggestions.find((s) => s.why).why).toBe(CLEAN_REASON)
    await open(page, '/check')
    const shownCard = await skipToPayment(page, new RegExp(item.payee.replace(/[^\w ]/g, '.')))
    const why = shownCard.locator('p', { hasText: /^Why: / }).first()
    await expect(why).toHaveText(`Why: ${CLEAN_REASON}`)
    expect(await why.innerText()).not.toMatch(/\d|confidence/i)
  })
})

// The pipeline's internals (which stage labelled a payment, how sure it was) are for dev mode only.
test.describe('J4 internals stay out of sight', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  const INTERNAL = ['from history', 'guess', 'remembered payee', 'your rule', 'your rule for small payments', 'imported', 'rule', 'paired']

  async function shown(page) {
    const texts = []
    for (const word of INTERNAL) texts.push(...(await page.getByRole('main').getByText(word, { exact: true }).allInnerTexts()))
    texts.push(...(await page.getByRole('main').getByText(/^\d+%$/).allInnerTexts()))
    return texts
  }

  test('with dev mode off, Transactions and the payment drawer show no source, filter or percentage, and a source link shows the whole ledger', async ({ page, app }) => {
    const requests = []
    page.on('request', (r) => { if (/\/api\/transactions(\?|\/summary|\/facets)/.test(r.url())) requests.push(r.url()) })
    await open(page, '/transactions')
    await waitForRows(page)
    expect(await shown(page), 'internals on the ledger').toEqual([])
    await withFilters(page, async (where) => {
      await expect(where.getByRole('button', { name: /^Source/ })).toHaveCount(0)
      await expect(where.getByText('Source', { exact: true })).toHaveCount(0)
    })
    const rows = await page.getByRole('row').count()
    expect(rows, 'ledger rows').toBeGreaterThan(5)

    // The payment drawer of a labelled payment: no pill, no bar.
    const labelled = (await app.api.get('/transactions?limit=500&include=annotation')).find((t) => t.annotation_id && t.txn_date.startsWith('2026-11'))
    await page.locator(`[data-txn-id="${labelled.id}"]`).click()
    const drawer = page.getByRole('dialog', { name: /this transaction$/ })
    await expect(drawer.getByRole('button', { name: 'Close' }).first()).toBeVisible()
    await expect(drawer.getByText(/^(from history|guess|remembered payee|you|rule|your rule|your rule for small payments|imported|paired)$/)).toHaveCount(0)
    expect(await drawer.innerText()).not.toMatch(/\b(from history|remembered payee|your rule|your rule for small payments)\b|\d+%/)
    await page.keyboard.press('Escape')

    // A ?source= link is ignored: every payment shows, the bar says nothing, and the server is never asked to filter.
    requests.length = 0
    await open(page, '/transactions?source=llm')
    await waitForRows(page)
    expect(await page.getByRole('row').count()).toBe(rows)
    await expect(page.getByRole('button', { name: /^Filter, / })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^Source/ })).toHaveCount(0)
    expect(requests.filter((u) => u.includes('source=')), 'requests that filter by source').toEqual([])

    // The export has no source or confidence column.
    const csv = await (await fetch(`${app.url}/api/transactions/export?format=csv`)).text()
    expect(csv.split('\n')[0].split(',')).not.toContain('source')
    expect(csv.split('\n')[0].split(',')).not.toContain('confidence')
  })

  test('Check names no stage and no percentage with dev mode off', async ({ page, app }) => {
    await fewWaiting(app)
    await open(page, '/check')
    await expect(card(page)).toBeVisible()
    expect(await page.getByRole('main').innerText()).not.toMatch(/\d+% sure|AI guess|\bRAG\b|\bLLM\b|from history/i)
    await expect(page.getByText('Reasoning trace')).toHaveCount(0)
  })

  test('with dev mode on, the source column, filter, link and pill all show', async ({ page, app }) => {
    await app.api.put('/config', { dev_mode: true })
    await open(page, '/transactions')
    await waitForRows(page)
    expect((await shown(page)).length, 'internals on the ledger').toBeGreaterThan(5)
    await withFilters(page, async (where) => {
      await expect(where.getByRole('button', { name: /^Source/ }).or(where.getByRole('group', { name: /Source/ }))).toBeVisible()
    })

    // A source link filters once dev mode is on.
    const facets = await app.api.get('/transactions/facets')
    const requests = []
    page.on('request', (r) => { if (/\/api\/transactions\?/.test(r.url())) requests.push(r.url()) })
    await open(page, `/transactions?source=${facets.sources[0]}`)
    await waitForRows(page)
    await expect.poll(() => requests.some((u) => u.includes(`source=${facets.sources[0]}`)), 'a filtered request').toBe(true)

    // The payment drawer shows the source pill again.
    await open(page, '/transactions')
    await waitForRows(page)
    const labelled = (await app.api.get('/transactions?limit=500&include=annotation')).find((t) => t.annotation_id && t.txn_date.startsWith('2026-11'))
    await page.locator(`[data-txn-id="${labelled.id}"]`).click()
    await expect(page.getByRole('dialog', { name: /this transaction$/ }).getByText(/^(from history|guess|remembered payee|you|rule|your rule|imported|paired|not sorted)$/)).toBeVisible()
  })
})

// The rest of the app obeys the same keys: dialogs answer to Escape and Enter,
// pickers to the arrows, and "?" lists them all.
test.describe('J4 the keyboard outside Check', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  // After a correction, Check offers the same label to similar payments the AI sorted. The
  // similar list is stubbed (the stub model has no neighbours to find); the answer and the apply
  // are the real server's.
  for (const answer of ['Escape', 'Enter']) test(`the similar-payments question takes ${answer}, and keeps every other key from the card behind it`, async ({ page, app }) => {
    const others = (await app.api.get('/transactions?limit=500&include=annotation')).filter((t) => t.annotation_id && t.category !== 'Housing')
    const similar = others.slice(0, 2).map((t) => ({
      transaction_id: t.id, payee: t.payee, txn_date: t.txn_date, amount: t.amount, debit_credit: t.debit_credit,
      category: t.category, differs: true, similarity: 0.9,
    }))
    await page.route(/\/api\/annotations\/[^/]+\/similar$/, (route) => route.fulfill({ json: similar }))
    const applied = []
    page.on('request', (r) => { if (r.method() === 'POST' && /apply-to-similar$/.test(r.url())) applied.push(r.url()) })

    await fewWaiting(app, (i) => /Urban Company/i.test(i.payee ?? ''))
    await open(page, '/check')
    // A card with a guess, so the answer has an annotation to compare neighbours with.
    for (let i = 0; i < 6 && !/Urban Company/i.test(await card(page).getAttribute('aria-label')); i++) await page.keyboard.press('n')
    await expect(card(page)).toHaveAttribute('aria-label', /Urban Company/i)
    await page.keyboard.press('/')
    await page.keyboard.type('groc')
    await expect(page.getByRole('option', { name: 'Food & Dining > Groceries' })).toBeVisible()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    const ask = page.getByRole('dialog', { name: /to similar transactions\?/ })
    await expect(ask).toBeVisible()
    await expect(ask).toBeFocused()

    // Keys that mean something on the card do nothing behind the dialog.
    const where = await progress(page).getAttribute('aria-valuenow')
    for (const key of ['s', 'z', '1', '/', 'Shift+P']) await page.keyboard.press(key)
    await expect(ask).toBeVisible()
    await expect(progress(page)).toHaveAttribute('aria-valuenow', where)
    await expect(page.locator('[data-privacy-mask]')).toHaveCount(0)

    // Escape is "No thanks": nothing is applied. Enter applies to the ticked payments.
    await page.keyboard.press(answer)
    await expect(ask).toHaveCount(0)
    if (answer === 'Escape') expect(applied, 'apply-to-similar after Escape').toEqual([])
    else await expect.poll(() => applied.length, 'apply-to-similar after Enter').toBe(1)
    await expect(card(page)).toBeFocused()
  })

  test('focus never falls to the page: not after a bulk sort, not after a payment opened from the search closes', async ({ page, app }) => {
    const onBody = () => page.evaluate(() => document.activeElement === document.body)
    await open(page, '/transactions?category=Uncategorized')
    await waitForRows(page)
    const before = (await app.api.get('/transactions?category=Uncategorized&limit=500')).length
    await page.getByRole('checkbox', { name: 'Select transaction' }).first().check()
    await page.getByRole('combobox', { name: 'Set category' }).selectOption({ index: 1 })
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect(page.getByText(/^Categorised 1 transaction/)).toBeVisible()
    await expect(page.getByText('1 selected')).toHaveCount(0)
    await expect(page.getByRole('checkbox', { name: 'Select all' })).toBeFocused()
    expect((await app.api.get('/transactions?category=Uncategorized&limit=500')).length).toBe(before - 1)

    await open(page, '/month')
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByPlaceholder(/Search or jump/).fill('swiggy')
    await page.getByRole('option', { name: /Swiggy/ }).filter({ hasNotText: 'all transactions' }).first().click()
    const panel = page.getByRole('dialog', { name: /(Categorise|Edit) this transaction/ })
    await expect(panel).toBeVisible()
    await panel.getByRole('button', { name: 'Cancel' }).focus()
    await page.keyboard.press('Enter')
    await expect(panel).toHaveCount(0)
    // On the opened payment's row (the search may list a different Swiggy payment first), and not
    // for a moment only: focus is read once the page has settled.
    await expect.poll(() => page.evaluate(() => document.activeElement?.matches('tbody tr') ?? false), 'focus on a ledger row').toBe(true)
    await page.waitForTimeout(500)
    expect(await onBody(), 'focus on the page body after the payment closed').toBe(false)
  })

  test('? lists every shortcut by scope, Escape closes it, and it stays out of text fields', async ({ page }) => {
    await open(page, '/transactions')
    await page.getByRole('searchbox').click()
    await page.keyboard.type('a?')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('searchbox')).toHaveValue('a?')

    await page.getByRole('searchbox').blur()
    await page.keyboard.press('?')
    const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
    await expect(sheet).toBeVisible()
    for (const scope of ['Everywhere', 'Search', 'Check', 'Transactions']) {
      await expect(sheet.getByRole('group', { name: scope })).toBeVisible()
    }
    await expect(sheet.getByText('Hide or show amounts')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
  })

  test('a destructive dialog opens on Cancel: Escape and a stray Enter cancel, only the Delete button deletes', async ({ page, app }) => {
    const keep = await app.api.post('/groups', { name: 'Keep me' })
    const drop = await app.api.post('/groups', { name: 'Drop me' })
    await open(page, '/people/groups')

    const trash = (name) => page.getByRole('button', { name: `Expand ${name}` }).locator('..').getByRole('button', { name: 'Delete group' })
    const dialog = page.getByRole('dialog')
    const stillThere = async () => (await app.api.get('/groups')).map((g) => g.id)
    await trash('Keep me').focus()
    await page.keyboard.press('Enter')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    expect(await stillThere()).toEqual(expect.arrayContaining([keep.id, drop.id]))

    // The Enter that opened it, or one more, must not delete: it presses Cancel.
    await trash('Drop me').click()
    await expect(dialog).toContainText('Drop me')
    await page.keyboard.press('Enter')
    await expect(dialog).toHaveCount(0)
    expect(await stillThere()).toEqual(expect.arrayContaining([keep.id, drop.id]))

    // Deleting takes a deliberate move to the Delete button.
    await trash('Drop me').click()
    await page.keyboard.press('Tab')
    await expect(dialog.getByRole('button', { name: 'Delete' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(dialog).toHaveCount(0)
    await expect.poll(async () => (await stillThere()).includes(drop.id)).toBe(false)
    expect(await stillThere()).toContain(keep.id)
  })

  test('one Enter on "Delete all data" sends nothing, and Escape closes it wherever focus is', async ({ page }) => {
    const sent = []
    page.on('request', (r) => { if (r.method() !== 'GET') sent.push(`${r.method()} ${new URL(r.url()).pathname}`) })
    await open(page, '/settings/data')
    await page.getByRole('button', { name: 'Delete all data' }).click()
    const dialog = page.getByRole('dialog', { name: 'Delete all data?' })
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(dialog).toHaveCount(0)
    expect(sent, 'requests sent by one Enter').toEqual([])

    // Reopen, and let focus leave the dialog: Escape still closes it.
    await page.getByRole('button', { name: 'Delete all data' }).click()
    await expect(dialog).toBeVisible()
    await page.evaluate(() => document.activeElement?.blur())
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    expect(sent).toEqual([])
  })

  test('an open dialog keeps the page keys to itself: "?" on Check, then S skips nothing, and Escape works after focus moves', async ({ page, app }) => {
    await fewWaiting(app)
    const skipped = []
    page.on('request', (r) => { if (/review-queue\/skip$/.test(r.url())) skipped.push(r.url()) })
    await open(page, '/check')
    await expect(card(page)).toBeFocused()
    const first = await card(page).getAttribute('aria-label')
    await page.keyboard.press('?')
    const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
    await expect(sheet).toBeVisible()
    await page.keyboard.press('s')
    await page.keyboard.press('z')
    await expect(card(page)).toHaveAttribute('aria-label', first)
    expect(skipped, 'skips sent while the sheet was open').toEqual([])
    expect((await app.api.get('/annotations/review-queue/counts')).set_aside).toBe(0)

    // Tab around until focus has left the sheet's own controls; Escape must still close it.
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Tab')
    await page.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
    await expect(card(page)).toHaveAttribute('aria-label', first)
  })

  test('a payment in the ledger opens from its row with Enter, its panel keeps the keyboard, and Escape hands it back to the row', async ({ page }) => {
    await open(page, '/transactions')
    await waitForRows(page)
    const pointerClicks = await watchPointerClicks(page)

    const row = page.getByRole('row').nth(1)
    await tabTo(page, row)
    await page.keyboard.press('Enter')
    const panel = page.getByRole('dialog', { name: /(Categorise|Edit) this transaction/ })
    await expect(panel).toBeVisible()

    // Tab stays inside the panel, however long the walk is.
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press('Tab')
      expect(await panel.evaluate((el) => el.contains(document.activeElement)), 'focus left the open payment').toBe(true)
    }

    // From a control that is not a text field (a button), one Escape closes the panel and
    // hands focus back to the row. (A text field takes a first Escape to leave it: below.)
    const onButton = () => page.evaluate(() => document.activeElement?.closest('button, [role="button"]') !== null)
    for (let i = 0; i < 25 && !(await onButton()); i++) await page.keyboard.press('Tab')
    expect(await onButton(), 'focus on a button to press Escape from').toBe(true)
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
    await expect(row).toBeFocused()
    expect(await pointerClicks(), 'clicks that came from a pointer').toBe(0)
  })

  test('the search opens with the cursor in its field, so typing works at once', async ({ page }) => {
    await open(page, '/month')
    await pressShellButton(page, 'Search')
    const box = page.getByRole('combobox', { name: 'Search' })
    await expect(box).toBeFocused()
    await page.keyboard.type('swig')
    await expect(box).toHaveValue('swig')
  })

  test('the search opens over an open payment, takes the typed text, and Escape closes it first and the payment second', async ({ page }) => {
    await open(page, '/transactions')
    await waitForRows(page)
    await page.getByRole('row').nth(1).click()
    const panel = page.getByRole('dialog', { name: /(Categorise|Edit) this transaction/ })
    await expect(panel).toBeVisible()
    await page.getByRole('button', { name: /^(Edit|Add) note$/ }).click()
    const note = page.getByRole('textbox', { name: 'Your note' })
    await expect(note).toBeFocused()
    const typed = await note.inputValue()

    await page.keyboard.press('ControlOrMeta+k')
    const search = page.getByRole('dialog', { name: 'Search' })
    const box = search.getByRole('combobox', { name: 'Search' })
    // The open payment is a modal dialog, which makes the page behind it inert: the search
    // is drawn inside it, so it is not left unreachable behind it.
    await expect(box).toBeFocused()
    expect(await panel.evaluate((el, s) => el.contains(s), await search.elementHandle())).toBe(true)
    await page.keyboard.type('swig')
    await expect(box).toHaveValue('swig')
    await expect(note).toHaveValue(typed)

    await page.keyboard.press('Escape')
    await expect(search).toHaveCount(0)
    await expect(panel).toBeVisible()
    await expect(note).toBeFocused()
    // Back in the note's field: the next Escape leaves the field, the one after closes the payment.
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
  })

  test('a group can be renamed from the keyboard, and a duplicate is refused where you typed it', async ({ page, app, tolerate }) => {
    // The refusals are 409s the page is expected to show.
    tolerate(/\/api\/groups/, 409)
    await app.api.post('/groups', { name: 'Flat' })
    const trip = await app.api.post('/groups', { name: 'Trip' })
    await open(page, '/people/groups')

    // A new group with a taken name, in any capitals, says so beside the field.
    await page.getByPlaceholder('New group name…').fill('flat')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('alert').filter({ hasText: 'You already have a group called "Flat".' })).toBeVisible()
    expect((await app.api.get('/groups')).filter((g) => g.name.toLowerCase() === 'flat')).toHaveLength(1)

    // Rename Trip, add a note and a label; Enter saves.
    await page.getByRole('button', { name: 'Edit Trip' }).click()
    await expect(page.getByLabel('Group name', { exact: true })).toBeFocused()
    await page.getByLabel('Group name', { exact: true }).fill('Hill cabin')
    await page.getByLabel('Note').fill('Flights and stay')
    await page.getByPlaceholder(/Labels/).fill('travel')
    await page.keyboard.press('Enter') // adds the label
    await page.getByLabel('Group name', { exact: true }).press('Enter') // saves
    await expect(page.getByText('Hill cabin', { exact: true })).toBeVisible()
    await expect(page.getByText('Flights and stay')).toBeVisible()
    await expect(page.getByText('travel', { exact: true })).toBeVisible()
    const saved = (await app.api.get(`/groups/${trip.id}`))
    expect(saved).toMatchObject({ name: 'Hill cabin', note: 'Flights and stay', labels: ['travel'] })

    // Renaming onto a taken name is refused in the form, which stays open.
    await page.getByRole('button', { name: 'Edit Hill cabin' }).click()
    await page.getByLabel('Group name', { exact: true }).fill('FLAT')
    await page.keyboard.press('Enter')
    // Scoped to the edit form: the refusal from the create field above may still be showing.
    const editForm = page.locator('div', { has: page.getByLabel('Group name', { exact: true }) }).last()
    await expect(editForm.getByRole('alert').filter({ hasText: 'You already have a group called "Flat".' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByLabel('Group name', { exact: true })).toHaveCount(0)
    expect((await app.api.get(`/groups/${trip.id}`)).name).toBe('Hill cabin')
  })

  test('the people picker takes typing, arrows, Enter and Escape', async ({ page, app }) => {
    const [row] = await app.api.get('/transactions?limit=1')
    const group = await app.api.post('/groups', { name: 'Dinner' })
    await app.api.post(`/groups/${group.id}/members`, { transaction_id: row.id })
    const people = await app.api.get('/people')
    const neha = people.find((p) => p.name === 'Neha Gupta')

    await open(page, '/people/groups')
    await page.getByRole('button', { name: 'Expand Dinner' }).click()
    const picker = page.getByRole('combobox', { name: 'Search people' }).first()
    await picker.fill('neha')
    const option = page.getByRole('option', { name: /Neha Gupta/ })
    // The match shows as it is stored, with one at-sign.
    await expect(option).toContainText('neha.gupta@paytm')
    await expect(option).not.toContainText('@neha.gupta@paytm')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('listbox')).toHaveCount(0)
    await expect(picker).toHaveValue('neha')

    await picker.fill('neh')
    await page.keyboard.press('Enter') // the highlighted match
    await expect.poll(async () => (await app.api.get(`/groups/${group.id}`)).members[0].people).toEqual([neha.id])
  })

  test('Escape in a field of the open payment leaves the field first, and closes the panel second', async ({ page }) => {
    await open(page, '/transactions')
    await page.getByRole('row').nth(1).click()
    await expect(page.getByText('As printed on the statement')).toBeVisible()
    const tags = page.getByPlaceholder(/type and press Enter/)
    await tags.click()
    await page.keyboard.type('weekend')
    await page.keyboard.press('Escape')
    await expect(page.getByText('As printed on the statement')).toBeVisible()
    await expect(tags).toHaveValue('weekend')
    await page.keyboard.press('Escape')
    await expect(page.getByText('As printed on the statement')).toHaveCount(0)
  })
})
