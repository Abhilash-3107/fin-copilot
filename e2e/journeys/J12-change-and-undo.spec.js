// J12 - Change and undo. A change made on screen is taken back from the message or from
// Settings > Changes, and the ledger reads as it did before. What can't be put back is named.
import { test, expect } from '../fixtures.js'
import { storedFacts } from '../lib/snapshot.js'
import { sortedByServer, uploadFixture } from '../lib/statement.js'
import { open, openSettingsView, waitForRows } from '../lib/ui.js'

const MONTH = '2026-10'
const rows = async (app) => (await storedFacts(app.api)).transactions
const byId = (list, id) => list.find((t) => t.id === id)
// A payee of the sample with enough transactions that a few answers decide the rest.
const PAYEE = 'CHAI WALA CORNER'
const listed = (app) => app.api.get('/transactions?limit=500')
const payeeOf = async (app, id) => (await listed(app)).find((t) => t.id === id).payee
const latestChange = async (app) => (await app.api.get('/changes?limit=1'))[0]

/** Give the first `count` uncategorised transactions of the list one category, on screen. */
async function categoriseInBulk(page, app, count, url = '/transactions?category=Uncategorized') {
  await open(page, url)
  await waitForRows(page)
  const boxes = page.getByRole('checkbox', { name: 'Select transaction' })
  for (let i = 0; i < count; i++) await boxes.nth(i).check()
  const select = page.getByRole('combobox', { name: 'Set category' })
  // The categories arrive after the bar does.
  await select.selectOption({ label: await select.locator('option', { hasText: 'Shopping' }).first().innerText() })
  const sent = page.waitForRequest((r) => r.url().endsWith('/api/annotations/bulk-category'))
  await page.getByRole('button', { name: 'Apply' }).click()
  const ids = (await sent).postDataJSON().transaction_ids
  await expect(page.getByText(new RegExp(`^Categorised ${count} transactions`))).toBeVisible()
  return ids
}

/** The first change in the list, which is the latest. */
const latest = (page) => page.getByRole('region', { name: 'Changes' }).getByRole('listitem').first()

/** Press Tab until `target` has the keyboard. */
async function tabTo(page, target) {
  for (let i = 0; i < 60; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return
    await page.keyboard.press('Tab')
  }
  await expect(target).toBeFocused()
}

/** A statement of its own, sorted: what there is to delete. */
async function addStatement(app) {
  const statement = await uploadFixture(app.api)
  await sortedByServer(app.api, statement.id)
  return statement
}

async function deleteTheStatement(page) {
  await open(page, '/statements')
  await page.getByRole('button', { name: /^More for / }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  const dialog = page.getByRole('dialog', { name: 'Delete this statement?' })
  await expect(dialog).toContainText('You can put it back for 30 days from Settings > Changes.')
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(dialog).toBeHidden()
}

test.describe('J12 change and undo', () => {
  test('a bulk change is undone from its message, exactly', async ({ page, app }) => {
    await app.loadDemo()
    // Some of what is changed already has a category, a subcategory and tags.
    const categories = await app.api.get('/categories')
    const food = categories.find((c) => !c.parent_id && categories.some((s) => s.parent_id === c.id))
    const subcategory = categories.find((c) => c.parent_id === food.id).name
    const labelled = (await listed(app)).filter((t) => t.payee === PAYEE).map((t) => t.id)
    await app.api.post('/annotations/bulk-label', {
      transaction_ids: labelled, label: { category: food.name, subcategory, tags: ['cash'] },
    })
    const before = await rows(app)
    expect(byId(before, labelled[0])).toMatchObject({ category: food.name })

    const ids = await categoriseInBulk(page, app, 3, `/transactions?month=all&q=${encodeURIComponent(PAYEE)}`)
    expect(labelled).toEqual(expect.arrayContaining(ids))
    expect((await rows(app)).filter((t) => ids.includes(t.id)).map((t) => t.category)).toEqual(['Shopping', 'Shopping', 'Shopping'])
    await page.getByRole('button', { name: 'Undo', exact: true }).click()

    await expect(page.getByText('Undone', { exact: true })).toBeVisible()
    await expect.poll(async () => rows(app)).toEqual(before)

    // The list says what became of it, and offers nothing more.
    await openSettingsView(page, 'Changes')
    await expect(latest(page)).toContainText('Undone')
    await expect(latest(page).getByRole('button', { name: /^Undo/ })).toHaveCount(0)
  })

  test('a later edit stays and is named, by keyboard alone', async ({ page, app }) => {
    await app.loadDemo()
    const before = await rows(app)
    const [first, second] = await categoriseInBulk(page, app, 2)
    const edited = byId(await rows(app), first)
    await app.api.patch(`/annotations/${edited.annotation_id}`, { category: 'Travel' })
    const later = byId(await rows(app), first)

    await open(page, '/month')
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByPlaceholder(/Search or jump/).fill('changes')
    await expect(page.getByRole('option', { name: /Changes/ }).first()).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/#\/settings\/changes$/)

    // Below the later edit: the bulk change, which opens to before and after.
    const bulk = page.getByRole('region', { name: 'Changes' }).getByRole('listitem').filter({ hasText: /2 transactions/ }).first()
    const disclosure = bulk.getByRole('button', { expanded: false })
    await expect(disclosure).toBeVisible()
    await tabTo(page, disclosure)
    await page.keyboard.press('Enter')
    await expect(bulk).toContainText('changed to')
    await expect(bulk.getByRole('link')).toHaveCount(2)

    const undo = bulk.getByRole('button', { name: /^Undo:/ })
    await tabTo(page, undo)
    await page.keyboard.press('Enter')

    const left = `Left as it is, edited since: ${await payeeOf(app, first)}.`
    const message = page.getByText(`Undone. ${left}`, { exact: true })
    await expect(message).toBeVisible()
    await expect(bulk).toContainText('Undone')
    await expect(bulk).toContainText(left)
    // The button went with the change, and the keyboard stayed on the row.
    await expect(bulk.getByRole('button', { expanded: true })).toBeFocused()
    // The message of the change itself no longer offers to undo it.
    await expect(page.getByText(/^Categorised 2 transactions/)).toHaveCount(0)
    const after = await rows(app)
    expect(byId(after, first)).toEqual(later)
    expect(byId(after, second)).toEqual(byId(before, second))
    // It stays until it is closed.
    await page.getByRole('button', { name: 'Dismiss notification' }).click()
    await expect(message).toHaveCount(0)
    // The row still says it after a reload.
    await page.reload()
    await expect(page.getByRole('region', { name: 'Changes' })).toContainText(left)
  })

  test('an edit that has others categorised again is undone with them', async ({ page, app }) => {
    await app.loadDemo()
    const before = await rows(app)
    // The payee has a transaction that waits, which the answer settles.
    const waiting = (await app.api.get('/annotations/review-queue')).find((i) => i.payee === 'CHAI WALA CORNER')
    const ids = (await listed(app)).filter((t) => t.payee === waiting.payee && t.id !== waiting.transaction_id)
      .slice(0, 3).map((t) => t.id)
    await app.api.post('/annotations/bulk-category', { transaction_ids: ids, category: 'Shopping' })
    await expect.poll(async () => (await latestChange(app)).again_others).toBeGreaterThan(0)
    const others = (await latestChange(app)).again_others

    await openSettingsView(page, 'Changes')
    await expect(latest(page)).toContainText(`and ${others} ${others === 1 ? 'other' : 'others'} categorised again because of it`)
    await latest(page).getByRole('button', { name: /^Undo:/ }).click()

    await expect(latest(page)).toContainText('Undone')
    await expect.poll(async () => rows(app)).toEqual(before)
  })

  test('a deleted statement is put back from its message', async ({ page, app }) => {
    await addStatement(app)
    const before = await storedFacts(app.api)

    await deleteTheStatement(page)
    await expect.poll(async () => (await app.api.get('/statements')).length).toBe(0)
    await page.getByRole('button', { name: 'Undo', exact: true }).click()

    await expect.poll(async () => (await storedFacts(app.api)).transactions).toEqual(before.transactions)
    expect((await storedFacts(app.api)).statements).toEqual(before.statements)
    await expect(page.getByRole('button', { name: /^More for / })).toBeVisible()
  })

  test('a deleted statement comes back with the restore point saved before it', async ({ page, app }) => {
    await addStatement(app)
    const before = await storedFacts(app.api)

    await deleteTheStatement(page)
    await expect.poll(async () => (await app.api.get('/statements')).length).toBe(0)
    // One change made after the restore point, which going back would lose.
    await app.api.post('/people', { name: 'Added Later', relationship: 'friend' })

    await openSettingsView(page, 'Your data')
    const points = page.getByRole('region', { name: 'Restore points' })
    await points.getByRole('button', { name: /^Go back to this: .*Before deleting/ }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('1 change you made since then will be lost')
    await expect(dialog).toContainText('Your data as it is now is saved first')
    await dialog.getByRole('button', { name: 'Go back', exact: true }).click()

    await expect(page.getByText(/^Gone back to /)).toBeVisible()
    const after = await storedFacts(app.api)
    expect(after.transactions).toEqual(before.transactions)
    expect(after.statements).toEqual(before.statements)
    expect(after.people).toEqual(before.people)
  })

  test('a closed month refuses the undo and is named', async ({ page, app, tolerate }) => {
    await app.loadDemo()
    await tolerate(/\/api\/changes\/[^/]+\/undo/, 409)
    const row = (await rows(app)).find((t) => t.txn_date.startsWith(MONTH) && t.annotation_id && !['Shopping', 'Self Transfers', 'Transfers', 'Investments', 'Uncategorized'].includes(t.category))
    expect(row, 'a sorted transaction in the last full month').toBeDefined()
    await app.api.patch(`/annotations/${row.annotation_id}`, { category: 'Shopping' })
    await app.api.post(`/months/${MONTH}/close`)
    const closed = await rows(app)

    await openSettingsView(page, 'Changes')
    // The close is the latest change; the one under it is the category.
    const change = page.getByRole('region', { name: 'Changes' }).getByRole('listitem').filter({ hasText: /in Shopping/ })
    await change.getByRole('button', { name: /^Undo:/ }).click()

    await expect(change.getByRole('alert')).toHaveText('October 2026 is closed. Reopen it to undo this.')
    await expect(change.getByRole('button', { name: /^Undo:/ })).toBeEnabled()
    await expect(change).not.toContainText('Undone')
    expect(await rows(app)).toEqual(closed)
  })
})
