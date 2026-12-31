// J3 - Add statements. Drop the fixture statements, see them categorised by themselves,
// land on their month, and follow the way on to Check. A run with something to say
// (a refused file, no model) stays on the adding screen with a line per file.
import { readFileSync } from 'node:fs'
import { test, expect } from '../fixtures.js'
import { chooseStatements, figureNear, goTo, landedOnMonth, open, skipToPayment, withFilters } from '../lib/ui.js'
import {
  FIXTURE_PDF, FIXTURE_PDF_NOV, FIXTURE_PDF_OTHER_BANK, FIXTURE_PDF_OVERLAP, FIXTURE_PDF_TRANSFER_IN, FIXTURE_PDF_TRANSFER_OUT,
} from '../lib/statement.js'

const asUpload = (name, path) => ({ name, mimeType: 'application/pdf', buffer: readFileSync(path) })
const fileRow = (page, name) => page.getByRole('listitem').filter({ hasText: name })
/** Add statements that need no word from the app, and wait for their month. */
async function addAndLand(page, files) {
  await chooseStatements(page, files)
  await landedOnMonth(page)
}

/** Add statements where the app has something to say, so it stays, and wait until it has. */
async function addAndStay(page, files) {
  await chooseStatements(page, files)
  await expect(page.getByRole('button', { name: 'See the month' })).toBeVisible()
}

const note = (page, title) => page.getByRole('status').filter({ hasText: title })
// The fixture header has no bank name, so its account reads "Bank" and the last digits of its number.
// The statements of the month on screen: its rows are the ones with a menu.
const statementRows = (page) => page.getByRole('list', { name: /^Statements in / }).getByRole('listitem').filter({ hasText: 'Bank ··0000' })

test.describe('J3 add a statement', () => {
  test('the screen says what it takes before the first statement', async ({ page }) => {
    await open(page, '/add')
    await expect(page.getByText('Drop your statement here')).toBeVisible()
    await expect(page.getByText('Your statement stays on this computer.', { exact: true })).toBeVisible()
    await page.getByText('What can be added?').click()
    await expect(page.getByText(/Statements from any bank, when the PDF has a running-balance column/)).toBeVisible()
    await expect(page.getByText(/Password-protected PDFs/)).toBeVisible()
    await expect(page.getByText(
      /If you connect an online AI model in Settings, each transaction.s date, amount, description and note are sent to it for categorising, along with a few similar ones you have already categorised\./,
    )).toBeVisible()
    await expect(page.getByRole('list', { name: 'Steps' }).getByRole('listitem')).toContainText(['Add statement', 'Categorise', 'Check'])
  })

  test('an added statement lands on its month, and its balance check is kept', async ({ page, app }) => {
    await addAndLand(page, FIXTURE_PDF)
    await expect(note(page, '8 transactions added')).toContainText('They are in a new account, Bank ··0000.')

    const [statement] = await app.api.get('/statements')
    expect(statement.balance_check.balanced).toBe(true)
    expect(statement.balance_check.checked).toBeGreaterThan(0)
    await open(page, '/statements')
    await expect(statementRows(page)).toContainText('balance checked')
  })

  test('a statement the browser sends twice is added once, and lands on its month', async ({ page, app, tolerate }) => {
    // A browser sends a request again by itself when the connection drops before the answer,
    // and the page only sees the answer to the last copy. Here it gets a refusal if there is one.
    await page.addInitScript(() => {
      const send = window.fetch
      window.uploadAnswers = []
      window.fetch = async (url, options) => {
        if (!String(url).endsWith('/statements/upload')) return send(url, options)
        const answers = await Promise.all([send(url, options), send(url, options)])
        window.uploadAnswers.push(...answers.map((answer) => answer.status))
        return answers.find((answer) => !answer.ok) ?? answers[1]
      }
    })
    await addAndLand(page, FIXTURE_PDF)
    await expect(note(page, '8 transactions added')).toBeVisible()
    expect(await page.evaluate(() => window.uploadAnswers)).toEqual([200, 200])
    expect(await app.api.get('/statements')).toHaveLength(1)
    expect(await app.api.get('/annotations/jobs')).toHaveLength(1)

    // Choosing the same file again is not a second copy: the person hears that it is there.
    await tolerate(/\/api\/statements\/upload/, 409)
    await chooseStatements(page, FIXTURE_PDF)
    await expect(page.getByText(/This statement was already added/)).toBeVisible()
  })

  test('a statement row keeps everything in its menu, and none of the memory controls', async ({ page }) => {
    await addAndLand(page, asUpload('sample_statement.pdf', FIXTURE_PDF))
    await open(page, '/statements')
    const row = statementRows(page).first()
    await expect(page.getByText(/memory|rebuild/i)).toHaveCount(0)
    await row.getByRole('button', { name: /^More for / }).click()
    await expect(page.getByRole('menuitem')).toHaveText(['See transactions', 'Categorise again', 'Name this account', 'Start over', 'Delete'])
    // The keys work: Escape closes the menu and puts focus back on its button.
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(row.getByRole('button', { name: /^More for / })).toBeFocused()
  })

  test('every chosen file is sent though the person goes to the month at once, and a refused one is named there', async ({ page, app, tolerate }) => {
    await tolerate(/\/api\/statements\/upload/, 409)
    // The second and third file are held back, so the month is reached while they wait.
    let held = true
    const waiting = []
    let sent = 0
    await page.route('**/api/statements/upload', async (route) => {
      sent += 1
      if (sent > 1 && held) await new Promise((resolve) => waiting.push(resolve))
      await route.continue()
    })
    await chooseStatements(page, [asUpload('oct.pdf', FIXTURE_PDF), asUpload('nov.pdf', FIXTURE_PDF_NOV), asUpload('again.pdf', FIXTURE_PDF)])
    await page.getByRole('button', { name: 'Go to the month now' }).click()
    await expect(page).toHaveURL(/#\/month\//)
    await expect(page.getByText(/more files? (is|are) still being added\./)).toBeVisible()
    await expect(page.getByText(/more files? to come/)).toBeVisible()
    held = false
    waiting.splice(0).forEach((resolve) => resolve())
    await expect(page.getByText(/again\.pdf was not added\./)).toBeVisible()
    await expect.poll(async () => (await app.api.get('/statements')).length).toBe(2)
    await expect(page.getByRole('status').filter({ hasText: /^\d+ transactions added, across October and November/ })).toBeVisible()
  })

  test('categorising starts by itself when the statement lands', async ({ page, app }) => {
    await addAndLand(page, FIXTURE_PDF)
    // No click on anything after choosing the file.
    // The stub, not some other model, did the work.
    const chats = app.stub.requests.filter((r) => r.path === '/api/chat')
    expect(chats.length, 'chat calls the model stub received').toBeGreaterThan(0)
    const [job] = await app.api.get('/annotations/jobs')
    expect(job.status).toBe('completed')
    expect(job.result.ai_active, 'the run reports the model as active').toBe(true)

    // The table counts what Check is not waiting on.
    const [statement] = await app.api.get('/statements')
    const queue = await app.api.get('/annotations/review-queue')
    expect(statement.sorted_count + queue.length).toBe(statement.txn_count)
    await open(page, '/statements')
    const waiting = statement.txn_count - statement.sorted_count
    await expect(statementRows(page)).toContainText(waiting ? `${waiting} waiting in Check` : 'All categorised')
  })

  test('the month offers to check what is waiting, and Check has exactly that', async ({ page, app }) => {
    await addAndLand(page, FIXTURE_PDF)
    const queue = await app.api.get('/annotations/review-queue')
    expect(queue.length, 'rows waiting in the queue').toBeGreaterThan(0)
    await page.getByRole('link', { name: /^Check (it|them)$/ }).click()
    await expect(page.getByRole('heading', { level: 1, name: new RegExp(`^${queue.length} transactions? to check$`) })).toBeVisible()
  })

  // One meaning of "categorised": the Statements table and Check must give the same
  // numbers, even where a job's own counters would not.
  async function expectOneCount(page, app) {
    const [statement] = await app.api.get('/statements')
    const queue = await app.api.get('/annotations/review-queue')
    await open(page, '/statements')
    const waiting = statement.txn_count - statement.sorted_count
    await expect(statementRows(page)).toContainText(waiting ? `${waiting} waiting in Check` : 'All categorised')
    expect(queue.length, 'transactions waiting in Check').toBe(statement.txn_count - statement.sorted_count)
    return statement
  }

  test('the table and Check agree when the model is sure a payment is Uncategorized', async ({ page, app }) => {
    // A bar low enough that the model's 0.85 passes it: only "Uncategorized" keeps those payments in the queue.
    await app.api.put('/config', { confidence_threshold: 0.5 })
    app.stub.answerUncategorized(/ELECTRICITY|BMRCL/i)
    await addAndLand(page, FIXTURE_PDF)
    const rows = await app.api.get('/transactions?include=annotation&limit=1000')
    const confidentUncategorized = rows.filter((t) => t.category === 'Uncategorized' && t.confidence >= 0.5)
    expect(confidentUncategorized.length, 'payments the model sorted into Uncategorized').toBeGreaterThan(0)
    await expectOneCount(page, app)
  })

  test('the table and Check agree after the review bar is lowered', async ({ page, app }) => {
    // The model's answers (0.81) clear 0.5 but not the config default of 0.85 a job's own counters used.
    await app.api.put('/config', { confidence_threshold: 0.5 })
    await addAndLand(page, FIXTURE_PDF)
    const statement = await expectOneCount(page, app)
    expect(statement.sorted_count, 'categorised at the lowered bar').toBeGreaterThanOrEqual(5)
  })

  test('the table and Check agree after the review bar is raised', async ({ page, app }) => {
    await app.api.put('/config', { confidence_threshold: 0.99 })
    await addAndLand(page, FIXTURE_PDF)
    await expectOneCount(page, app)
  })

  test('two statements dropped together go in one after the other, and land on the later month', async ({ page, app }) => {
    await addAndLand(page, [FIXTURE_PDF, FIXTURE_PDF_NOV])
    await expect(page).toHaveURL(/#\/month\/2026-11$/)
    await expect(note(page, '16 transactions added')).toBeVisible()

    // Each statement was categorised by a job of its own, one at a time.
    const statements = await app.api.get('/statements')
    const jobs = await app.api.get('/annotations/jobs')
    for (const statement of statements) {
      const job = jobs.find((j) => j.statement_id === statement.id)
      expect(job?.status, `the job for ${statement.statement_month}`).toBe('completed')
      // "Categorised" in the table is what Check is not waiting on.
      expect(statement.sorted_count).toBeLessThanOrEqual(statement.txn_count - job.result.llm_failed)
    }
  })

  test('a statement dropped while another is being categorised waits its turn, and then runs', async ({ page, app }) => {
    app.stub.hold()
    await chooseStatements(page, [FIXTURE_PDF, FIXTURE_PDF_NOV])
    const first = fileRow(page, 'sample_statement.pdf')
    const second = fileRow(page, 'sample_statement_nov.pdf')

    // The first job is stuck on the model; the second waits in line behind it.
    await expect(second).toContainText('Waiting to categorise')
    await expect(first).toContainText(/Categorising/)
    const active = await app.api.get('/annotations/jobs?active=1')
    expect(active.map((j) => j.status)).toEqual(['running', 'queued'])

    // The second statement is still waiting, not lost, once the first is released.
    app.stub.release()
    await landedOnMonth(page)
    const jobs = (await app.api.get('/annotations/jobs')).reverse()
    expect(jobs.map((j) => j.status)).toEqual(['completed', 'completed'])
    // Oldest statement first, each exactly once.
    const statements = await app.api.get('/statements')
    const month = (id) => statements.find((s) => s.id === id).statement_month
    expect(jobs.map((j) => month(j.statement_id))).toEqual(['2026-10', '2026-11'])
  })

  // The keyboard alone: no click, no hover, no pointer of any kind. Tab moves along the page the way a
  // person without a mouse does, and the file picker is opened with Enter.
  test('a statement is added and followed to Check with the keyboard alone', async ({ page, app }) => {
    /** Press Tab until `target` has focus, as a person without a mouse would. */
    async function tabTo(target) {
      for (let presses = 0; presses < 80; presses++) {
        if (await target.evaluate((el) => el === document.activeElement)) return
        await page.keyboard.press('Tab')
      }
      throw new Error('Tab never reached the control')
    }

    await open(page, '/add')
    // The file picker is a tab stop, and Enter on it opens it.
    await tabTo(page.getByLabel('Choose a file'))
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press('Enter')])
    await chooser.setFiles(FIXTURE_PDF)
    // Nothing more to press: the file goes in and the month opens.
    await landedOnMonth(page)

    await tabTo(page.getByRole('link', { name: /^Check (it|them)$/ }))
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/#\/check/)
    expect(await app.api.get('/statements')).toHaveLength(1)
  })

  test('a file that is not a PDF is refused up front and the PDF beside it still goes in', async ({ page, app }) => {
    await addAndStay(page, [
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a statement') },
      asUpload('sample_statement.pdf', FIXTURE_PDF),
    ])
    await expect(page.getByRole('alert').filter({ hasText: 'notes.txt' })).toContainText("notes.txt isn't a PDF")
    await expect(fileRow(page, 'notes.txt')).toHaveCount(0)
    await expect(fileRow(page, 'sample_statement.pdf')).toContainText('8 transactions added')
    expect(await app.api.get('/statements')).toHaveLength(1)
  })

  test('one bad file does not lose the others', async ({ page, app, tolerate }) => {
    await tolerate(/\/api\/statements\/upload/, 422)
    // A PDF that cannot be opened: right bytes at the front, nothing inside.
    const blank = { name: 'blank.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') }
    await addAndStay(page, [blank, asUpload('sample_statement.pdf', FIXTURE_PDF)])

    await expect(fileRow(page, 'sample_statement.pdf')).toContainText('8 transactions added')
    await expect(fileRow(page, 'blank.pdf')).toContainText("could not be opened")
    // Sending the same file again cannot help, so it is not offered.
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0)
    expect(await app.api.get('/statements')).toHaveLength(1)
  })
})

test.describe('J3 with no model connected', () => {
  test.use({ modelMode: 'none' })

  test('rules still run, the screen says what is left, and the way to connect a model', async ({ page, app }) => {
    await addAndStay(page, FIXTURE_PDF)
    const summary = page.getByRole('status').filter({ hasText: 'No model is connected' })
    await expect(summary).toContainText(/[1-9]\d* transactions? (is|are) left for you to categorise/)
    await expect(summary.getByRole('link', { name: /Settings › Categorising/ })).toBeVisible()
    await expect(fileRow(page, 'sample_statement.pdf')).toContainText(/\d+ categorised, [1-9]\d* needs? you/)

    const unsorted = await app.api.get('/transactions?unannotated=true')
    expect(unsorted.length, 'rows nobody decided').toBeGreaterThan(0)
    await summary.getByRole('link', { name: /^Check (it|them)$/ }).click()
    await expect(page.getByRole('heading', { level: 1, name: /transactions? to check$/ })).toBeVisible()
  })
})

// No model, so the adding screen stays and its rows can be read and named.
test.describe('J3 accounts', () => {
  test.use({ modelMode: 'none' })
  const accountRows = (page) => page.getByRole('list', { name: /^Statements in / }).getByRole('listitem')

  test('a statement lands in a new account that can be named on its row, and the name follows it to the Transactions page', async ({ page, app }) => {
    await addAndStay(page, FIXTURE_PDF)
    const row = fileRow(page, 'sample_statement.pdf')
    await expect(row).toContainText('Added to a new account, Bank ··0000.')

    await row.getByRole('button', { name: 'Name it' }).click()
    const name = row.getByRole('textbox', { name: 'Name this account' })
    await expect(name).toBeFocused()
    await name.fill('Salary account')
    await name.press('Enter')
    await expect(row).toContainText('Added to a new account, Salary account.')
    await expect(row.getByRole('button', { name: 'Name it' })).toHaveCount(0)
    // Focus lands on the line that now says the name, not on the page body.
    await expect(row.getByText('Added to a new account, Salary account.')).toBeFocused()

    // Statements says it too, and so does the server.
    await open(page, '/statements')
    await expect(accountRows(page).filter({ hasText: 'Salary account' })).toHaveCount(1)
    const [account] = await app.api.get('/accounts')
    expect(account).toMatchObject({ name: 'Salary account', account_label: 'Salary account', account_ref_last4: '0000', statement_count: 1 })
    expect(JSON.stringify(account)).not.toContain('XXXX0000')

    // Move on inside the app, without a reload: with one account there is nothing to filter by,
    // and the statement picker and Categorise again are not on Transactions (they belong to Statements).
    await goTo(page, 'Transactions')
    await expect(page.getByRole('searchbox')).toBeVisible()
    await withFilters(page, (where) => expect(where.getByRole('combobox', { name: 'Account' })).toHaveCount(0))
    await expect(page.getByRole('button', { name: 'Categorise again' })).toHaveCount(0)
  })

  test('naming is cancelled with Escape and saves nothing', async ({ page, app }) => {
    await addAndStay(page, FIXTURE_PDF)
    const row = fileRow(page, 'sample_statement.pdf')
    await row.getByRole('button', { name: 'Name it' }).click()
    const name = row.getByRole('textbox', { name: 'Name this account' })
    await name.fill('Never saved')
    await name.press('Escape')
    await expect(name).toHaveCount(0)
    await expect(row).toContainText('Added to a new account, Bank ··0000.')
    await expect(row.getByRole('button', { name: 'Name it' })).toBeFocused()
    const [account] = await app.api.get('/accounts')
    expect(account.name).toBeNull()
  })

  test('a blank name leaves Name it on offer, with focus on the line', async ({ page, app }) => {
    await addAndStay(page, FIXTURE_PDF)
    const row = fileRow(page, 'sample_statement.pdf')
    await row.getByRole('button', { name: 'Name it' }).click()
    const name = row.getByRole('textbox', { name: 'Name this account' })
    await name.fill('   ')
    await name.press('Enter')
    await expect(name).toHaveCount(0)
    await expect(row.getByRole('button', { name: 'Name it' })).toBeVisible()
    await expect(row.getByText('Added to a new account, Bank ··0000.')).toBeFocused()
    expect((await app.api.get('/accounts'))[0].name).toBeNull()
  })

  test('a statement is split out of its account into a new one, and the dialog keeps Tab inside', async ({ page, app }) => {
    await addAndStay(page, FIXTURE_PDF)
    await addAndStay(page, FIXTURE_PDF_NOV)
    await expect(fileRow(page, 'sample_statement_nov.pdf')).toContainText('Added to Bank ··0000')
    expect(await app.api.get('/accounts')).toHaveLength(1)

    await open(page, '/statements')
    await page.getByRole('button', { name: 'More for Bank ··0000 - 1 Nov to 8 Nov' }).click()
    await page.getByRole('menuitem', { name: 'Move to account…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Move to account' })
    await expect(dialog.getByText('A new account', { exact: true })).toBeVisible()

    // Tab and Shift+Tab never leave the dialog, however long the lap.
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab')
      expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    }
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Shift+Tab')
      expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    }

    // A new account needs a name: the button waits, and Enter in the empty field does nothing.
    const nameField = dialog.getByRole('textbox', { name: 'Name for the new account' })
    await expect(dialog.getByRole('button', { name: 'Move to a new account' })).toBeDisabled()
    await expect(dialog).toContainText('Give it a name, so you can tell the two accounts apart.')
    await nameField.fill('   ')
    await nameField.press('Enter')
    await expect(dialog).toBeVisible()
    expect(await app.api.get('/accounts')).toHaveLength(1)

    // Enter in the field moves the statement and does nothing else: no menu opens
    // on the button the dialog hands focus back to, and focus is on that button.
    await nameField.fill('Joint account')
    await expect(dialog.getByRole('button', { name: 'Move to a new account' })).toBeEnabled()
    await nameField.press('Enter')
    await expect(dialog).toHaveCount(0)
    await expect(accountRows(page).filter({ hasText: 'Joint account' })).toHaveCount(1)
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'More for Joint account - 1 Nov to 8 Nov' })).toBeFocused()
    await expect(accountRows(page).filter({ hasText: 'Joint account' })).toHaveCount(1)
    const accounts = await app.api.get('/accounts')
    expect(accounts.map((a) => [a.account_label, a.statement_count]).sort()).toEqual([['Bank ··0000', 1], ['Joint account', 1]])
    // Both carry the same bank and number, which the ledger now lets stand.
    expect(accounts.map((a) => a.account_ref_last4)).toEqual(['0000', '0000'])
  })

  test('the next statement of a named account says so, and there is still one account', async ({ page, app }) => {
    await addAndStay(page, FIXTURE_PDF)
    await fileRow(page, 'sample_statement.pdf').getByRole('button', { name: 'Name it' }).click()
    await page.getByRole('textbox', { name: 'Name this account' }).fill('Salary account')
    await page.keyboard.press('Enter')

    await addAndStay(page, FIXTURE_PDF_NOV)
    await expect(fileRow(page, 'sample_statement_nov.pdf')).toContainText('Added to Salary account')
    await expect(fileRow(page, 'sample_statement_nov.pdf').getByRole('button', { name: 'Name it' })).toHaveCount(0)
    expect(await app.api.get('/accounts')).toHaveLength(1)
    await open(page, '/statements')
    const row = accountRows(page).filter({ hasText: 'Salary account' })
    await expect(row).toHaveCount(1)
    // The latest closing balance, with the day it is as of, is under the statement's Details.
    await row.getByRole('button', { name: 'Details' }).click()
    await expect(row).toContainText(/Balance ₹[\d,.]+ on 8 Nov 2026/)
    const months = page.getByRole('region', { name: 'Months you have added' })
    await expect(months.getByRole('button', { name: /^October/ })).toBeVisible()
    await expect(months.getByRole('button', { name: /^November/ })).toBeVisible()
  })

  test('a statement from another bank is its own account, and can be moved between accounts', async ({ page, app }) => {
    await addAndStay(page, [FIXTURE_PDF, FIXTURE_PDF_OTHER_BANK])
    await expect(fileRow(page, 'sample_statement.pdf')).toContainText('Added to a new account, Bank ··0000.')
    await expect(fileRow(page, 'sample_statement_other_bank.pdf')).toContainText('Added to a new account, HDFC ··4321.')

    const accounts = await app.api.get('/accounts')
    expect(accounts.map((a) => a.account_label).sort()).toEqual(['Bank ··0000', 'HDFC ··4321'])
    const statements = await app.api.get('/statements')
    const other = statements.find((s) => s.account_label === 'HDFC ··4321')
    // The header prints the whole month; the payments stop on the 12th.
    expect([other.printed_start, other.printed_end]).toEqual(['2026-10-01', '2026-10-31'])
    expect([other.period_start, other.period_end]).toEqual(['2026-10-02', '2026-10-12'])

    // Move the other bank's statement into the first account: the emptied account goes away.
    await open(page, '/statements')
    await accountRows(page).filter({ hasText: 'HDFC ··4321' }).getByRole('button', { name: /^More for / }).click()
    await page.getByRole('menuitem', { name: 'Move to account…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Move to account' })
    await expect(dialog.getByRole('button', { name: 'HDFC ··4321' })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Bank ··0000' }).click()
    await expect(accountRows(page).filter({ hasText: 'HDFC ··4321' })).toHaveCount(0)
    await expect(accountRows(page).filter({ hasText: 'Bank ··0000' })).toHaveCount(2)
    expect((await app.api.get('/accounts')).map((a) => a.account_label)).toEqual(['Bank ··0000'])
  })
})

test.describe('J3 overlapping statements', () => {
  test.use({ modelMode: 'none' })
  const accountRows = (page) => page.getByRole('list', { name: /^Statements in / }).getByRole('listitem')
  const asPayments = (rows) => rows.map((t) => `${t.txn_date} ${t.amount} ${t.debit_credit} ${t.raw_description}`)

  test('a file that overlaps both months adds only what is new, and October shows no duplicate', async ({ page, app }) => {
    await addAndStay(page, [FIXTURE_PDF, FIXTURE_PDF_NOV])
    await addAndStay(page, FIXTURE_PDF_OVERLAP)
    const row = fileRow(page, 'sample_statement_overlap.pdf')
    await expect(row).toContainText('5 Oct to 15 Nov - 3 new transactions, 12 already in your ledger - Balance checks out')

    const october = await app.api.get('/transactions?month=2026-10')
    const november = await app.api.get('/transactions?month=2026-11')
    expect(october).toHaveLength(8)
    expect(november).toHaveLength(8 + 3)
    const everything = asPayments(await app.api.get('/transactions'))
    expect(new Set(everything).size, 'a payment is in the ledger twice').toBe(everything.length)

    // The statement list says what each file covers, and what it brought.
    await open(page, '/statements')
    // November shows its own file and the one that runs into it from October.
    await expect(accountRows(page)).toHaveCount(2)
    await expect(accountRows(page).filter({ hasText: '5 Oct to 15 Nov' })).toHaveCount(1)
    const statements = await app.api.get('/statements')
    const overlap = statements.find((s) => s.period_end === '2026-11-15')
    expect([overlap.rows_in_file, overlap.rows_added, overlap.txn_count]).toEqual([15, 3, 3])
    // The balance of the whole file, though only three of its payments are here.
    expect(overlap.balance_check).toEqual({ checked: 14, consistent: 14, balanced: true })
  })

  test('the months after a file that holds them add what it lacks, and a file with nothing new is refused', async ({ page, app, tolerate }) => {
    await tolerate(/\/api\/statements\/upload/, 409)
    await addAndStay(page, FIXTURE_PDF_OVERLAP)
    await addAndStay(page, [FIXTURE_PDF, FIXTURE_PDF_NOV])
    await expect(fileRow(page, 'sample_statement.pdf')).toContainText('1 Oct to 8 Oct - 4 new transactions, 4 already in your ledger')
    const refused = fileRow(page, 'sample_statement_nov.pdf')
    await expect(refused).toContainText('Nothing new: all 8 transactions in this file are already in Bank ··0000.')
    await expect(refused).not.toContainText("Couldn't read this file")

    // No statement was made for the refused file, and nothing is doubled.
    expect(await app.api.get('/statements')).toHaveLength(2)
    expect(await app.api.get('/accounts')).toHaveLength(1)
    const everything = asPayments(await app.api.get('/transactions'))
    expect(everything).toHaveLength(15 + 4)
    expect(new Set(everything).size).toBe(everything.length)
  })

  test('every month a statement runs into is on offer, and the statement can be picked in it', async ({ page }) => {
    await addAndStay(page, FIXTURE_PDF_OVERLAP)
    await goTo(page, 'Transactions')
    await expect(page.getByRole('searchbox')).toBeVisible()
    const period = page.getByRole('combobox', { name: 'Period' })
    await expect(period.locator('option')).toHaveText(['All time', 'Nov 2026', 'Oct 2026'])
    await period.selectOption('2026-11')
    // The month is the unit: the list is the account's November transactions, whichever statement brought them.
    await expect(page.getByText(/^11 transactions/)).toBeVisible()
  })

  test('moving a statement into an account that holds some of its payments drops those, and says so', async ({ page, app }) => {
    await addAndStay(page, [FIXTURE_PDF, FIXTURE_PDF_NOV])
    // November goes to an account of its own; the overlap file then follows it there.
    const [first] = await app.api.get('/accounts')
    const nov = (await app.api.get('/statements')).find((s) => s.period_start === '2026-11-01')
    await app.api.patch(`/statements/${nov.id}`, { new_account: true, name: 'Second' })
    await addAndStay(page, FIXTURE_PDF_OVERLAP)
    await expect(fileRow(page, 'sample_statement_overlap.pdf')).toContainText('7 new transactions, 8 already in your ledger')
    await open(page, '/statements')

    await accountRows(page).filter({ hasText: '5 Oct to 15 Nov' }).getByRole('button', { name: /^More for / }).click()
    await page.getByRole('menuitem', { name: 'Move to account…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Move to account' })
    await dialog.getByRole('button', { name: 'Bank ··0000' }).first().click()
    await expect(dialog).toHaveCount(0)
    // The page says what the move left out.
    // The 8 payments of November that the file skipped stay in Second, where they were.
    await expect(page.getByText('Moved 5 Oct to 15 Nov to Bank ··0000. 4 transactions already there, so left out. 8 transactions in its dates stay in Second, where they were already.')).toBeVisible()
    const moved = (await app.api.get('/statements')).find((s) => s.period_end === '2026-11-15')
    expect(moved.txn_count).toBe(3)
    expect(moved.rows_added).toBe(3)
    expect(moved.account_id).toBe(first.id)
    const everything = asPayments(await app.api.get('/transactions'))
    expect(new Set(everything).size).toBe(everything.length)
  })
})

// Two accounts of one person: a transfer between them is not spending. No model, so
// what pairing does not settle is left for Check.
test.describe('J3 a transfer between your own accounts', () => {
  test.use({ modelMode: 'none' })

  const both = [FIXTURE_PDF_TRANSFER_OUT, FIXTURE_PDF_TRANSFER_IN]
  const rows = (app) => app.api.get('/transactions?include=annotation&limit=1000')
  const byAmount = (all, dc, amount) => all.find((t) => t.debit_credit === dc && t.amount === amount)

  test('the pair is made when the second statement lands, says so on both rows, and stays out of Out', async ({ page, app }) => {
    await addAndStay(page, both)
    await expect(fileRow(page, 'sample_statement_transfer_out.pdf')).toContainText('Added to a new account, ICICI ··7788.')
    await expect(fileRow(page, 'sample_statement_transfer_in.pdf')).toContainText('Added to a new account, Axis ··1234.')
    // Only the second file finds the other side, and it says how many.
    await expect(fileRow(page, 'sample_statement_transfer_in.pdf')).toContainText('1 transfer paired with your other accounts')
    await expect(fileRow(page, 'sample_statement_transfer_out.pdf')).not.toContainText('paired with your other accounts')

    const all = await rows(app)
    const out = byAmount(all, 'debit', 12000)
    const inn = byAmount(all, 'credit', 12000)
    expect(out.transfer).toMatchObject({ direction: 'to', account_label: 'Axis ··1234', text: 'Moved to Axis ··1234' })
    expect(inn.transfer).toMatchObject({ direction: 'from', account_label: 'ICICI ··7788', text: 'Moved from ICICI ··7788' })
    expect([out.category, out.source, inn.category, inn.source]).toEqual(['Self Transfers', 'pair', 'Self Transfers', 'pair'])

    // In and Out leave it out: Out is the other payments' debits, In the other credits.
    const spent = all
      .filter((t) => t.debit_credit === 'debit' && !['Self Transfers', 'Investments'].includes(t.category))
      .reduce((sum, t) => sum + t.amount, 0)
    const earned = all.filter((t) => t.debit_credit === 'credit' && t.category !== 'Self Transfers').reduce((sum, t) => sum + t.amount, 0)
    const { verdict } = await app.api.get('/insights?month=2026-10')
    expect(verdict.money_out).toBeCloseTo(spent, 2)
    expect(verdict.money_in).toBeCloseTo(earned, 2)
    expect(verdict.money_out, 'the 12,000 is not spending').toBeLessThan(spent + 12000)

    // The ledger says it on both rows, in words.
    await open(page, '/transactions')
    await expect(page.getByRole('row').filter({ hasText: 'Moved to Axis ··1234' })).toHaveCount(1)
    await expect(page.getByRole('row').filter({ hasText: 'Moved from ICICI ··7788' })).toHaveCount(1)
  })

  test('Unpair takes both payments back to Check, and Undo pairs them again', async ({ page, app }) => {
    await addAndStay(page, both)
    await expect(fileRow(page, 'sample_statement_transfer_in.pdf')).toContainText('1 transfer paired')
    await open(page, '/transactions')
    await page.getByRole('row').filter({ hasText: 'Moved to Axis ··1234' }).click()

    const panel = page.getByRole('dialog').filter({ hasText: 'As printed on the statement' })
    await expect(panel).toContainText('Paired with the transaction on 15 Oct in Axis ··1234. Not counted as spending or income.')
    await panel.getByRole('button', { name: 'Unpair' }).click()
    await expect(panel.getByRole('button', { name: 'Unpair' })).toHaveCount(0)
    await expect(panel).toContainText('Categorise this transaction')
    const toast = page.getByRole('status').filter({ hasText: 'Unpaired. Both transactions are waiting in Check.' })
    await expect(toast).toBeVisible()

    let all = await rows(app)
    expect(byAmount(all, 'debit', 12000).transfer).toBeNull()
    expect(byAmount(all, 'credit', 12000).category ?? null).toBeNull()
    const queue = (await app.api.get('/annotations/review-queue')).map((q) => q.transaction_id)
    expect(queue).toEqual(expect.arrayContaining([byAmount(all, 'debit', 12000).id, byAmount(all, 'credit', 12000).id]))
    // The row no longer says it moved, and Out counts the 12,000 again until it is sorted.
    await expect(page.getByRole('row').filter({ hasText: 'Moved to Axis ··1234' })).toHaveCount(0)
    expect(await app.api.get('/insights?month=2026-10').then((i) => i.verdict.money_out)).toBeGreaterThanOrEqual(12000)

    await toast.getByRole('button', { name: 'Undo' }).click()
    await expect(panel).toContainText('Paired with the transaction on 15 Oct in Axis ··1234.')
    await expect(page.getByRole('row').filter({ hasText: 'Moved to Axis ··1234' })).toHaveCount(1)
    all = await rows(app)
    expect(byAmount(all, 'debit', 12000).source).toBe('pair')
  })

  test('a same-amount pair with no sign is offered in Check and paired from the keyboard', async ({ page, app }) => {
    await addAndStay(page, both)
    await expect(fileRow(page, 'sample_statement_transfer_in.pdf')).toContainText('1 transfer paired')
    const all = await rows(app)
    const lone = byAmount(all, 'debit', 7000)
    expect(lone.transfer, 'nothing pairs without a sign').toBeNull()

    await open(page, '/check')
    // Skip to the 7,000 payment to Quartz Infra; the other cards are not this journey's business.
    const quartz = await skipToPayment(page, /^Payment to .*quartz infra/i)

    const candidate = page.getByRole('button', { name: /Moved to Axis ··1234, 21 Oct/ })
    await expect(candidate).toBeVisible()
    await expect(candidate).toContainText('Same amount, 1 day apart')
    await page.keyboard.press('1')
    await expect(candidate).toHaveAttribute('aria-pressed', 'true')
    // Choosing is not answering.
    expect((await rows(app)).find((t) => t.id === lone.id).transfer).toBeNull()

    await page.keyboard.press('Enter')
    const toast = page.getByRole('status').filter({ hasText: 'Moved to Axis ··1234. Paired, so neither counts as spending or income.' })
    await expect(toast).toBeVisible()
    const after = await rows(app)
    const partner = byAmount(after, 'credit', 7000)
    expect(after.find((t) => t.id === lone.id).transfer).toMatchObject({ transaction_id: partner.id, text: 'Moved to Axis ··1234' })
    expect([partner.category, partner.source]).toEqual(['Self Transfers', 'pair'])
    // The other side left the list with it.
    const queue = (await app.api.get('/annotations/review-queue')).map((q) => q.transaction_id)
    expect(queue).not.toContain(lone.id)
    expect(queue).not.toContain(partner.id)

    // Z takes it back: both are unpaired and waiting again.
    await page.keyboard.press('z')
    await expect(page.getByRole('listitem', { name: /quartz infra/i }).or(quartz)).toBeVisible()
    expect((await rows(app)).find((t) => t.id === lone.id).transfer).toBeNull()
  })
})

// Statements month by month: what each file holds, and a whole month without one is a gap you can see.
test.describe('J3 the months', () => {
  test.beforeEach(async ({ app }) => {
    await app.loadDemo()
  })

  const months = (page) => page.getByRole('region', { name: 'Months you have added' })
  // A month of this year: the sample starts in November of last year, which is named with its year.
  const monthButton = (page, name) => months(page).getByRole('button', { name: new RegExp(`^${name}(?! \\d{4})`) })
  const files = (page, month) => page.getByRole('list', { name: `Statements in ${month}` }).getByRole('listitem')

  async function deleteMonth(app, month, account) {
    const statements = await app.api.get('/statements')
    const targets = statements.filter((s) => (!account || s.account_label === account) && s.payment_months.length === 1 && s.payment_months[0] === month)
    expect(targets.length, `statements for ${month}`).toBeGreaterThan(0)
    for (const target of targets) await app.api.delete(`/statements/${target.id}`)
  }

  test('months are listed newest first, and only a month with no statement at all reads as missing', async ({ page, app }) => {
    // One account short is not a gap: the app does not know which accounts there should be.
    await deleteMonth(app, '2026-10', 'SBI savings')
    await deleteMonth(app, '2026-09')
    await open(page, '/statements')

    await expect(months(page).getByRole('listitem')).toHaveText([
      /^November2 statements/, /^October1 statement/, /^SeptemberNo statements for this month/, /^August2 statements/,
      ...['July', 'June', 'May', 'April', 'March', 'February', 'January', 'December 2025', 'November 2025']
        .map((month) => new RegExp(`^${month}2 statements`)),
    ])
    await expect(months(page).getByRole('link', { name: 'Add a statement for September 2026' })).toBeVisible()
  })

  test('a month shows each file with its account, what it covers and its balance check', async ({ page }) => {
    await open(page, '/statements')
    await monthButton(page, 'October').click()
    await expect(files(page, 'October 2026')).toHaveCount(2)
    const kotak = files(page, 'October 2026').filter({ hasText: 'Kotak savings' })
    await expect(kotak).toContainText('Oct 2026')
    await expect(kotak).toContainText(/\d+ transactions?, balance checked/)
    // The month in progress is covered to today (the 15th), whichever account.
    await monthButton(page, 'November').click()
    await expect(files(page, 'November 2026').filter({ hasText: 'SBI savings' })).toContainText('to 15 Nov')
  })

  test('See transactions opens the month, and the list is what the month counted', async ({ page, app }) => {
    await open(page, '/statements')
    await monthButton(page, 'October').click()
    const see = page.getByRole('region', { name: 'October 2026' }).getByRole('link', { name: 'See transactions' })
    await see.focus()
    await page.keyboard.press('Enter')

    await expect(page).toHaveURL(/#\/transactions/)
    // The address changes before the page does, and Statements counts transactions too.
    await expect(page.getByRole('searchbox')).toBeVisible()
    const { count } = await app.api.get('/transactions/summary?month=2026-10')
    await expect(page.getByText(new RegExp(`^${count} transactions?`))).toBeVisible()
    await expect(page.getByRole('combobox', { name: 'Period' }).locator('option:checked')).toHaveText('Oct 2026')
  })

  test('a file opens its own transactions, for its account and month', async ({ page }) => {
    await open(page, '/statements')
    await monthButton(page, 'October').click()
    // Below two columns, picking a month scrolls smoothly to its files, and a menu closes when
    // the page moves under it: wait for the page to be still, as a person does before tapping.
    await expect.poll(async () => {
      const at = () => page.locator('#main').evaluate((main) => main.scrollTop)
      const before = await at()
      await page.waitForTimeout(100)
      return (await at()) === before
    }).toBe(true)
    await files(page, 'October 2026').filter({ hasText: 'SBI savings' }).getByRole('button', { name: /^More for / }).click()
    await page.getByRole('menuitem', { name: 'See transactions' }).click()
    await expect(page).toHaveURL(/#\/transactions/)
    await withFilters(page, async (where) => {
      await expect(where.getByRole('combobox', { name: 'Account' }).locator('option:checked')).toHaveText('SBI savings')
    })
    await expect(page.getByRole('combobox', { name: 'Period' }).locator('option:checked')).toHaveText('Oct 2026')
  })

  test('the moves between the accounts are listed, and say they are not counted', async ({ page }) => {
    await open(page, '/statements')
    await monthButton(page, 'October').click()
    await expect(page.getByText(/₹10,000 from Kotak savings to SBI savings on 28 Oct, not counted/)).toBeVisible()
  })

  test('an account is renamed from a statement of it, and the name is the one everywhere', async ({ page, app }) => {
    await open(page, '/statements')
    await page.getByRole('button', { name: /^More for SBI savings / }).click()
    await page.getByRole('menuitem', { name: 'Name this account' }).click()
    const name = page.getByRole('textbox', { name: 'Name this account' })
    await expect(name).toBeFocused()
    await name.fill('Joint SBI')
    await name.press('Enter')
    await expect(page.getByRole('button', { name: /^More for Joint SBI / })).toBeFocused()
    expect((await app.api.get('/accounts')).map((a) => a.account_label)).toContain('Joint SBI')
  })

  test('the account filter appears with two accounts and follows the user between the screens', async ({ page, app }) => {
    await open(page, '/transactions')
    await withFilters(page, async (where) => {
      const filter = where.getByRole('combobox', { name: 'Account' })
      await expect(filter.locator('option')).toHaveText(['All accounts', 'Kotak savings', 'SBI savings'])
      await filter.selectOption({ label: 'SBI savings' })
    })
    // This month has no account filter: it counts every account, whichever one the Transactions page looks at.
    await open(page, '/month')
    await expect(page.getByRole('combobox', { name: 'Account' })).toHaveCount(0)
    const out = (await app.api.get('/insights')).verdict.money_out
    await expect.poll(async () => Math.abs((await figureNear(page, 'Spent')) - out) <= 0.5).toBe(true)
    await open(page, '/transactions')
    await withFilters(page, (where) => expect(where.getByRole('combobox', { name: 'Account' }).locator('option:checked')).toHaveText('SBI savings'))
    // Each row names its account while several are shown; the balance is in the opened row.
    // By row, not by its header cell: on a phone the line that names the account is a cell of its own.
    const listed = page.getByRole('table', { name: 'Transactions' }).locator('tbody tr')
    await expect(listed.first()).toBeVisible()
    await expect(listed.filter({ hasText: 'SBI savings' }), 'one account is not repeated on each row').toHaveCount(0)
    await withFilters(page, (where) => where.getByRole('combobox', { name: 'Account' }).selectOption({ label: 'All accounts' }))
    for (const account of ['Kotak savings', 'SBI savings']) {
      await expect(listed.filter({ hasText: account }).first(), `a row names ${account}`).toBeVisible()
    }
    await page.getByRole('table', { name: 'Transactions' }).locator('tbody tr').first().click()
    await expect(page.getByRole('dialog').getByText('Balance after this')).toBeVisible()
  })
})
