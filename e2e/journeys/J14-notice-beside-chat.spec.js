// J14 - A request from a connected assistant while Solon is on the full screen. The notice
// stands beside the conversation, and the message box stays where it is.
import { test, expect } from '../fixtures.js'
import { readyChat } from '../lib/chat.js'
import { assistant } from '../lib/assistant.js'

test.use({ chatReady: false })

const UBER = ['demo_202610_033', 'demo_202610_030', 'demo_202610_029']
const ZOMATO = ['demo_202610_022', 'demo_202610_021']

const box = (page) => page.getByRole('textbox', { name: 'Your message' })
const composer = (page) => page.locator('form').filter({ has: box(page) })
const card = (page) => page.getByRole('region', { name: 'Waiting for your approval' })
const small = (page) => page.getByRole('button', { name: /^\d+ waiting for you$/ })
const dialog = (page) => page.getByRole('dialog', { name: 'Waiting for you' })
const changes = (page) => page.getByRole('region', { name: 'Changes to review' })

/** The sample ledger, Solon ready, and an assistant that may ask for changes. */
async function start(app) {
  await app.loadDemo()
  await readyChat(app)
  app.stub.chat.script = () => ({ text: 'Most of it goes on rent.' })
  const res = await fetch(`${app.url}/api/assistant/mode`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin: app.url },
    body: JSON.stringify({ mode: 'change' }),
  })
  return assistant(app.url, (await res.json()).token)
}

const asks = async (agent) => {
  const asked = await agent.call('set_category', { transaction_ids: ZOMATO, category: 'Travel' })
  expect(asked).toMatchObject({ status: 'waiting' })
}
/** Everything that waits is declined, from the app's own page as only that may. */
const settle = (page) => page.evaluate(async () => {
  for (const { id } of await (await fetch('/api/changes/waiting')).json()) {
    await fetch(`/api/changes/${id}/decide`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approve: false }),
    })
  }
})

async function say(page, words) {
  await box(page).fill(words)
  await box(page).press('Enter')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
}

/** Where the message box is once the page has settled. */
async function place(page) {
  await page.evaluate(() => document.fonts.ready)
  let last = await composer(page).boundingBox()
  await expect.poll(async () => {
    const before = JSON.stringify(last)
    last = await composer(page).boundingBox()
    return JSON.stringify(last) === before
  }, { intervals: [150] }).toBe(true)
  return last
}

const apart = (a, b) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y

const wideOnly = (page) => test.skip(page.viewportSize().width < 1440, 'the test sets the widths of a wide window itself')

for (const [state, begin] of [
  ['a new chat', async () => {}],
  ['a conversation', (page) => say(page, 'Where does most of the money go?')],
]) {
  test(`the message box of ${state} stays where it is when another assistant asks`, async ({ page, app }) => {
    wideOnly(page)
    const agent = await start(app)
    await page.goto('/#/ask')
    await begin(page)
    for (const [width, notice] of [[1280, small], [1440, small], [1920, card]]) {
      await page.setViewportSize({ width, height: 900 })
      const before = await place(page)
      await box(page).focus()
      await asks(agent)
      await expect(notice(page), `at ${width}`).toBeVisible()
      await expect(page.getByTestId('approval-announcement')).toContainText('Claude Code is waiting for you')
      await expect(box(page)).toBeFocused()
      expect(await place(page), `it moved at ${width}`).toEqual(before)
      const there = await notice(page).boundingBox()
      expect(there.x, `touches the column at ${width}`).toBeGreaterThan(before.x + before.width)
      expect(there.x + there.width).toBeLessThan(width)

      if (notice === card) {
        await card(page).getByRole('button', { name: 'Not now' }).click()
        await expect(small(page)).toBeFocused()
        expect(await place(page)).toEqual(before)
        await small(page).click()
        await expect(card(page).getByRole('button', { name: 'Review' })).toBeFocused()
        await card(page).getByRole('button', { name: 'Review' }).click()
      } else {
        // There is no room for the card, so it is not shown on the way.
        await small(page).click()
      }
      await expect(dialog(page)).toBeVisible()
      await dialog(page).getByRole('button', { name: 'Close' }).click()
      await expect(notice === card ? card(page).getByRole('button', { name: 'Review' }) : small(page)).toBeFocused()
      expect(await place(page)).toEqual(before)

      await settle(page)
      await expect(notice(page)).toHaveCount(0)
      expect(await place(page), `it moved back at ${width}`).toEqual(before)
    }
  })
}

test('the notice follows the window and the page, and keeps off a change Solon asks for', async ({ page, app }) => {
  wideOnly(page)
  const agent = await start(app)
  await page.setViewportSize({ width: 1920, height: 900 })
  await page.goto('/#/ask')
  await asks(agent)
  await card(page).getByRole('button', { name: 'Review' }).focus()
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(small(page)).toBeFocused()
  await expect(card(page)).toHaveCount(0)

  // Not even the button fits here: room is kept for it, and for no more.
  await page.setViewportSize({ width: 1000, height: 900 })
  await expect.poll(async () => apart(await small(page).boundingBox(), await composer(page).boundingBox())).toBe(true)
  await say(page, 'Where does most of the money go?')
  await expect.poll(async () => apart(await small(page).boundingBox(), await composer(page).boundingBox())).toBe(true)
  const button = await small(page).boundingBox()
  const lifted = await place(page)
  await settle(page)
  await expect(small(page)).toHaveCount(0)
  expect((await place(page)).y - lifted.y).toBeLessThanOrEqual(button.height + 20)

  // Another page has the card, as before.
  await page.setViewportSize({ width: 1440, height: 900 })
  await asks(agent)
  await expect(small(page)).toBeVisible()
  await page.getByRole('link', { name: 'Transactions', exact: true }).click()
  await expect(card(page)).toBeVisible()
  await page.goBack()
  await expect(small(page)).toBeVisible()
  await expect(card(page)).toHaveCount(0)

  // Solon's own change waits in a card on the message box. The notice keeps off both.
  app.stub.chat.script = ({ turn }) => (turn.length
    ? { text: 'It waits for you.' }
    : { calls: [['set_category', { transaction_ids: UBER, category: 'Travel' }]] })
  await say(page, 'Put my Uber rides in Travel')
  await expect(changes(page)).toBeVisible()
  for (const width of [1920, 1440, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await expect.poll(async () => {
      const there = await (width === 1920 ? card : small)(page).boundingBox()
      return apart(there, await changes(page).boundingBox()) && apart(there, await composer(page).boundingBox())
    }, `at ${width}`).toBe(true)
  }
})

test('on a phone the notice stays in the page, above the bar', async ({ page, app }) => {
  test.skip(page.viewportSize().width !== 390, 'a phone only')
  const agent = await start(app)
  await page.goto('/#/ask')
  await expect(box(page)).toBeVisible()
  const before = await place(page)
  await asks(agent)
  await expect(card(page)).toBeVisible()
  const after = await place(page)
  const there = await card(page).boundingBox()
  expect(after.y + after.height).toBeLessThanOrEqual(there.y)
  expect(there).toMatchObject({ x: 0, width: 390 })
  expect(there.y + there.height).toBeLessThanOrEqual((await page.getByRole('navigation', { name: 'Main' }).boundingBox()).y)
  await card(page).getByRole('button', { name: 'Not now' }).tap()
  await small(page).tap()
  await expect(card(page).getByRole('button', { name: 'Review' })).toBeFocused()
  await settle(page)
  await expect(card(page)).toHaveCount(0)
  expect(await place(page)).toEqual(before)
})
