// J8 - Backup, delete, restore. The restored ledger must match the original.
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test, expect } from '../fixtures.js'
import { derivedFigures, storedFacts } from '../lib/snapshot.js'
import { sortedByServer, uploadFixture } from '../lib/statement.js'
import { figureNear, open, openSettingsView } from '../lib/ui.js'

const openDataSettings = (page) => openSettingsView(page, 'Your data')

/**
 * A ledger with a little of everything, built the way a user builds one: a real
 * statement with machine answers, then what they add by hand. Demo data is not
 * used, because the app refuses a statement while sample data is loaded.
 */
async function buildRichLedger(api) {
  const statement = await uploadFixture(api)
  await sortedByServer(api, statement.id)
  const person = await api.post('/people', { name: 'E2E Friend', upi: 'e2e.friend@upi', relationship: 'friend' })
  const rule = await api.post('/rules', { pattern: 'bookstore', category: 'Shopping', subcategory: 'General Retail' })
  await api.post(`/rules/${rule.id}/apply`)
  await api.put('/config', { confidence_threshold: 0.7 })

  // A restore re-embeds in the background and then re-scores the queue, which
  // settles anything a rule can now decide. Settle it here, so the ledger
  // being backed up is the one the restore will end on.
  await api.post('/annotations/review-queue/rescore')
  const queue = await api.get('/annotations/review-queue')
  expect(queue.length, 'rows waiting for review').toBeGreaterThan(0)
  const rows = (await api.get('/transactions?include=annotation')).filter((t) => t.annotation_id)
  const relabel = rows.find((t) => !queue.some((q) => q.transaction_id === t.id))
  expect(relabel, 'a confidently labelled row to relabel by hand').toBeDefined()

  // A manual relabel, a skipped review item and a group with members.
  await api.patch(`/annotations/${relabel.annotation_id}`, { category: 'Shopping', subcategory: 'General Retail' })
  await api.post('/annotations/review-queue/skip', { transaction_id: queue[0].transaction_id })
  const group = await api.post('/groups', { name: 'E2E dinner', note: 'Split three ways' })
  const [first, second] = rows.filter((t) => t.debit_credit === 'debit')
  await api.post(`/groups/${group.id}/members`, { transaction_id: first.id, people: [person.id], txn_type: 'split' })
  await api.post(`/groups/${group.id}/members`, { transaction_id: second.id, people: [], txn_type: 'event' })
}

test('a backup restores the ledger exactly after everything is deleted', async ({ page, app }, testInfo) => {
  await buildRichLedger(app.api)

  const original = await storedFacts(app.api)
  // Figures computed from the stored facts, including who owes whom in each group.
  const originalFigures = await derivedFigures(app.api)
  expect(original.transactions.length).toBeGreaterThan(5)
  // The facts being compared are rich enough for the comparison to mean something.
  expect(original.people).toHaveLength(1)
  expect(original.rules).toHaveLength(1)
  expect(original.groups[0].members).toHaveLength(2)
  expect(original.reviewCounts.set_aside).toBe(1)
  // The account the statement sits in is part of what is restored, and the statement
  // list shows its number only as the last four digits.
  expect(original.accounts).toHaveLength(1)
  expect(original.statements[0]).toMatchObject({ account_id: original.accounts[0].id, account_ref_last4: '0000' })
  expect(original.statements[0]).not.toHaveProperty('account_ref')
  expect(originalFigures.groups[0].settleUp).toBeTruthy()
  expect(original.transactions.some((t) => t.source === 'manual')).toBe(true)
  await open(page, '/month')
  const keptBefore = await figureNear(page, 'Left')

  // Back up.
  await openDataSettings(page)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download backup' }).click()
  const backupPath = testInfo.outputPath('backup.db')
  await (await download).saveAs(backupPath)

  // Delete everything.
  await page.getByRole('button', { name: 'Delete all data' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete everything' }).click()
  await expect.poll(async () => (await app.api.get('/statements')).length).toBe(0)
  expect((await storedFacts(app.api)).transactions).toEqual([])

  // Restore.
  await openDataSettings(page)
  await page.getByLabel('Backup file to restore').setInputFiles(backupPath)
  const restored = page.waitForResponse((r) => r.url().endsWith('/api/data/restore'))
  await page.getByRole('button', { name: 'Replace and restore' }).click()
  expect((await restored).ok(), 'restore request succeeded').toBe(true)
  // The app reloads after a restore and says what it did once it is back.
  await expect(page.getByText(/^Restored \d+ transactions? from/)).toBeVisible()

  expect(await storedFacts(app.api)).toEqual(original)
  expect(await derivedFigures(app.api)).toEqual(originalFigures)
  await open(page, '/month')
  expect(await figureNear(page, 'Left')).toBe(keptBefore)
})

const API_KEY = 'sk-e2e-must-not-stay-on-disk'

test('delete all data keeps one copy without the key, and none when the saved copies go too', async ({ page, app }) => {
  const copies = path.join(app.dataDir, 'restore-points')
  const saved = () => {
    try {
      return readdirSync(copies)
    } catch (e) {
      if (e.code === 'ENOENT') return []
      throw e
    }
  }
  const deleteAll = async (alsoCopies) => {
    await openDataSettings(page)
    await page.getByRole('button', { name: 'Delete all data' }).click()
    const dialog = page.getByRole('dialog', { name: 'Delete all data?' })
    const box = dialog.getByRole('checkbox', { name: "Also delete the saved copies. This can't be undone." })
    await expect(box).not.toBeChecked()
    if (alsoCopies) await box.check()
    await dialog.getByRole('button', { name: 'Delete everything' }).click()
    // The app reloads and says what it did once it is back. A copy that would not go is
    // named in a different sentence.
    await expect(page.getByText('All data and settings deleted. Your categories are kept.')).toBeVisible()
  }
  const addSomething = async () => {
    await app.api.put('/config/llm', { llm_api_key: API_KEY })
    expect((await app.api.get('/config/llm')).llm_api_key_set, 'the key is stored').toBe(true)
    await app.api.post('/people', { name: 'E2E Friend', upi: 'e2e.friend@upi', relationship: 'friend' })
  }

  await addSomething()
  await deleteAll(false)
  expect(saved(), 'one copy stays').toHaveLength(1)
  const copy = readFileSync(path.join(copies, saved()[0]))
  expect(copy.includes('e2e.friend@upi'), 'the copy holds the data').toBe(true)
  expect(copy.includes(API_KEY), 'the copy holds no API key').toBe(false)

  await addSomething()
  await deleteAll(true)
  expect(saved(), 'no copy stays').toEqual([])
  expect(await app.api.get('/people')).toEqual([])
})
