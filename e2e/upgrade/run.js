// J15 - Upgrade. A ledger made by the previous published release opens in the
// one being released, with every stored fact intact and no figure moved except
// the ones the release declares in expected-changes.json.
//
//   uv build && cd e2e && npm run upgrade
//
// Four ledgers are made and upgraded one after the other: "statements" (no sample data; the
// statements a user adds, sorted, corrected and named by hand), "sample" (the demo ledger
// and what a user does to it), "closed" (the statements, with a month closed) and "bin" (the
// statements, with one of them deleted, so it can still be put back after the upgrade).
// Each ledger also has the previous release's backup restored in the new one, as the last step.
// FC_UPGRADE_LEDGER=statements, =sample, =closed or =bin runs one of them.
//
// Needs network access to PyPI for the previous release. The wheel to test is
// FC_E2E_WHEEL (the .whl, or a folder holding exactly one) and defaults to ../dist.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TEMP_PREFIX, installWheel, wheelPath } from '../global-setup.js'
import { killTree, makeApi, startServer, TODAY } from '../lib/server.js'
import { derivedFigures, paymentAccounts, storedFacts } from '../lib/snapshot.js'
import {
  FIXTURE_PDF, FIXTURE_PDF_NOV, FIXTURE_PDF_OVERLAP, FIXTURE_PDF_TRANSFER_IN, FIXTURE_PDF_TRANSFER_OUT, sortedByServer,
} from '../lib/statement.js'
import { compareSnapshots } from './compare.js'
import { closedMonthsInTheApp, closeTheMonth } from './closed-month.js'
import { learned, storedColumns } from './db.js'
import { installedLaunch, previousRelease } from './previous.js'
import { baseVersion } from './version.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const expectedFile = path.join(here, 'expected-changes.json')
const reportDir = process.env.FC_UPGRADE_REPORT || path.join(here, '..', 'test-results', 'upgrade')

function fail(message) {
  console.error(`\nJ15 FAILED: ${message}`)
  process.exitCode = 1
}

/**
 * The ledger is made on one fixed day and the new release opens it on another, as a user's would be.
 *
 * The previous release is started on DEMO_DAY, the day the journeys pin (FC_TODAY; 0.1.2 has none and
 * reads the real date in one place, when it seeds its demo, so the demo is seeded by seed-previous.py
 * on that day), and nothing in the ledger depends on the day the run happens. The release under test
 * gets the same day by default, or FC_UPGRADE_TODAY, "the day the user upgrades" (the 1st, the last
 * day of a 31-day month, a February: the comparison has to hold on any day on or after the ledger's).
 */
const DEMO_DAY = TODAY

function upgradeDay() {
  const day = process.env.FC_UPGRADE_TODAY || DEMO_DAY
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) {
    throw new Error(`FC_UPGRADE_TODAY must be a date like 2026-11-15, got ${JSON.stringify(day)}`)
  }
  if (day < DEMO_DAY) throw new Error(`FC_UPGRADE_TODAY ${day} is before the day the ledger is made (${DEMO_DAY}): nobody upgrades before they used it.`)
  return day
}

/** Seed the previous release's demo on DEMO_DAY, before it starts, with that release's own seeder. */
function seedPreviousDemo(from, dataDir) {
  const out = execFileSync(
    'uvx',
    ['--from', `finance-copilot==${from}`, 'python', '-I', path.join(here, 'seed-previous.py'), dataDir, DEMO_DAY],
    { cwd: os.tmpdir(), encoding: 'utf8', env: { ...process.env, FC_IGNORE_DOTENV: '1' } },
  )
  console.log(out.trim())
}

const RENAMED_BANK = 'Salary account'
const TYPED_MERCHANT = 'Corner Chai Stall'
const NOTE = 'paid back by the office'
const PAYMENT_NAME = 'Birthday dinner'
const PAYEE_NAME = 'Weekly order'

/** Add one PDF the way the Add Statement page does, and wait until the server has sorted it. */
async function addStatement(api, file) {
  const statement = await api.upload('/statements/upload', path.basename(file), readFileSync(file), 'application/pdf')
  await sortedByServer(api, statement.id)
  return statement
}

const sortedByRule = (rows) => rows.filter((t) => t.annotation_id && t.source === 'rule')

/**
 * The ledger of a user who has added statements and gone no further than a user does: no sample
 * data (the release refuses to mix it with a statement), five PDFs in two accounts and a third,
 * the last of them overlapping two that are already there, a pair of transfers, then what a person
 * does by hand. Everything goes through the routes the screens use, on the previous release.
 */
async function buildStatementsLedger(api) {
  // October and November of one account, then the file that covers both and adds what they lack,
  // then two more accounts whose Rs 12,000 moves pair by themselves.
  for (const file of [FIXTURE_PDF, FIXTURE_PDF_NOV, FIXTURE_PDF_OVERLAP, FIXTURE_PDF_TRANSFER_OUT, FIXTURE_PDF_TRANSFER_IN]) {
    await addStatement(api, file)
  }
  const rows = await api.get('/transactions?include=annotation&limit=1000')
  const queue = await api.get('/annotations/review-queue')
  if (queue.length < 3) throw new Error(`Expected a review queue of at least 3, got ${queue.length}`)

  // Sorting: confirm one answer, relabel another, type a merchant on a third, label a payment that had none, set one aside.
  // Each is a payment of its own: one of each payee first, then a second payment to payees that have one.
  const firsts = []
  const seconds = []
  for (const t of sortedByRule(rows)) (firsts.some((f) => f.counterparty_key === t.counterparty_key) ? seconds : firsts).push(t)
  const ruled = [...firsts, ...seconds]
  if (ruled.length < 6) throw new Error(`Expected at least 6 payments sorted by a rule, got ${ruled.length}`)
  const [confirmed, relabelled, typed, named, noted, payeeNamed] = ruled
  await api.post(`/annotations/${confirmed.annotation_id}/confirm`, { category: confirmed.category })
  await api.patch(`/annotations/${relabelled.annotation_id}`, { category: 'Shopping', subcategory: 'General Retail' })
  await api.patch(`/annotations/${typed.annotation_id}`, { merchant: TYPED_MERCHANT })
  const [bare, aside] = rows.filter((t) => !t.annotation_id && t.debit_credit === 'debit')
  await api.post('/annotations', { transaction_id: bare.id, category: 'Food & Dining', subcategory: 'Restaurants', source: 'manual', confidence: 1 })
  await api.post('/annotations/review-queue/skip', { transaction_id: aside.id })

  // Names and notes: one payment's own name, a note on another, every payment to a third payee.
  await api.put(`/transactions/${named.id}/name`, { name: PAYMENT_NAME })
  await api.put(`/transactions/${noted.id}/note`, { note: NOTE })
  await api.put(`/transactions/${payeeNamed.id}/payee-name`, { name: PAYEE_NAME })

  // An account named by hand, a person, a rule, a group and a member of it.
  const [account] = (await api.get('/accounts')).filter((a) => a.account_label.startsWith('Bank'))
  await api.patch(`/accounts/${account.id}`, { name: RENAMED_BANK })
  const person = await api.post('/people', { name: 'Upgrade Friend', upi: 'upgrade.friend@upi', relationship: 'friend' })
  const rule = await api.post('/rules', { pattern: 'bookstore', category: 'Shopping', subcategory: 'General Retail' })
  await api.post(`/rules/${rule.id}/apply`)
  const group = await api.post('/groups', { name: 'Upgrade dinner', note: 'Split two ways' })
  const debit = rows.find((t) => t.debit_credit === 'debit' && t.id !== bare.id)
  await api.post(`/groups/${group.id}/members`, { transaction_id: debit.id, people: [person.id], txn_type: 'split' })

  return { planted: { ids: { person: person.id, group: group.id }, typedMerchant: { id: typed.id, value: TYPED_MERCHANT } } }
}

/**
 * The ledger of a user who is trying the app on the sample data and has not added a statement: the
 * demo, then what a person does to it by hand. The demo was seeded on DEMO_DAY (seedPreviousDemo).
 * A ledger without that day's payment means it was not, and every date-shaped expectation would then
 * be wrong, so stop here and say so.
 */
async function buildSampleLedger(api) {
  const seeded = await api.get('/transactions?limit=1000')
  if (!seeded.some((t) => t.txn_date === DEMO_DAY && t.raw_description === 'POS/GLENS BAKEHOUSE KORAMANGALA')) {
    throw new Error(`The previous release's demo has no payment dated ${DEMO_DAY}: it was not seeded on that day.`)
  }
  const queue = await api.get('/annotations/review-queue')
  if (queue.length < 3) throw new Error(`Expected a review queue of at least 3, got ${queue.length}`)
  const rows = await api.get('/transactions?include=annotation&limit=1000')

  // Sorting: a relabel, an answer for the first card in Teach Me, a skip for the second.
  const confident = rows.find((t) => t.annotation_id && !queue.some((q) => q.annotation_id === t.annotation_id))
  await api.patch(`/annotations/${confident.annotation_id}`, { category: 'Shopping', subcategory: 'General Retail' })
  await api.post('/annotations', { transaction_id: queue[0].transaction_id, category: 'Food & Dining', subcategory: 'Restaurants', source: 'manual', confidence: 1 })
  await api.post('/annotations/review-queue/skip', { transaction_id: queue[1].transaction_id })

  // An account named by hand, a person, a rule, and a group member.
  const [account] = await api.get('/accounts')
  await api.patch(`/accounts/${account.id}`, { name: RENAMED_BANK })
  const person = await api.post('/people', { name: 'Upgrade Friend', upi: 'upgrade.friend@upi', relationship: 'friend' })
  const rule = await api.post('/rules', { pattern: 'bookstore', category: 'Shopping', subcategory: 'General Retail' })
  await api.post(`/rules/${rule.id}/apply`)
  const group = await api.post('/groups', { name: 'Upgrade dinner', note: 'Split two ways' })
  const debit = rows.find((t) => t.debit_credit === 'debit')
  await api.post(`/groups/${group.id}/members`, { transaction_id: debit.id, people: [person.id], txn_type: 'split' })
  return { planted: { ids: { person: person.id, group: group.id }, typedMerchant: null } }
}

/** The ledger of statements, with its first month finished and closed. */
async function buildClosedLedger(api) {
  const made = await buildStatementsLedger(api)
  await closeTheMonth(api, { person: made.planted.ids.person })
  return made
}

/**
 * The ledger of statements, then one statement deleted: the one whose payments are one side of the
 * transfers, so deleting it also takes a pair apart. The whole ledger is read first; after the
 * upgrade, undoing the delete from the list of changes has to bring exactly that back.
 */
async function buildBinLedger(api, { version, dataDir }) {
  const made = await buildStatementsLedger(api)
  const rows = await api.get('/transactions?include=annotation&limit=1000')
  const paired = rows.find((t) => t.transfer && t.debit_credit === 'credit')
  if (!paired) throw new Error('Expected a transfer between the two accounts, found none')
  await api.put(`/transactions/${paired.id}/note`, { note: NOTE })
  const beforeDelete = { ...await storedFacts(api, { version }), ...learned(dataDir) }
  await api.delete(`/statements/${paired.statement_id}`)
  made.planted.ids.binned = paired.statement_id
  return { ...made, beforeDelete }
}

/**
 * The list of changes as the upgraded app shows it, the delete undone from it, and the ledger that
 * leaves. It changes the ledger, so call it after every other reading.
 */
async function undoTheDelete(api, statementId) {
  const listed = await api.get('/changes')
  const change = listed.find((c) => c.id === `bin_${statementId}`)
  const answer = change?.can_undo ? await api.post(`/changes/${change.id}/undo`) : null
  return { listed, answer, ledger: await storedFacts(api) }
}

const LEDGERS = { statements: buildStatementsLedger, sample: buildSampleLedger, closed: buildClosedLedger, bin: buildBinLedger }
/** Where expected-changes.json names the release a ledger is made on, when it is not `from`. */
const LEDGER_FROM = { closed: 'closedFrom', bin: 'binFrom' }

async function snapshot(api, version, ledger) {
  const [facts, figures, accounts] = await Promise.all([storedFacts(api, { version }), derivedFigures(api, { version }), paymentAccounts(api)])
  // Not compared between the releases (it is each statement's account read through the row): checked against the statements.
  // Tried last: it asks the app to change a closed month, and nothing may have changed if the lock holds.
  const closedMonths = ledger === 'closed' ? await closedMonthsInTheApp(api) : {}
  return { facts, figures, copies: { paymentAccounts: accounts, closedMonths } }
}

/** The ledger as the previous release's Settings > Your data hands it out. */
async function takeBackup(url) {
  const res = await fetch(`${url}/api/data/backup`)
  if (!res.ok) throw new Error(`GET /api/data/backup -> ${res.status}: ${await res.text()}`)
  return Buffer.from(await res.arrayBuffer())
}

async function restored(api, backup) {
  await api.upload('/data/restore', 'backup.db', backup, 'application/octet-stream')
  return storedFacts(api)
}

/** One ledger, made on the previous release and opened in the wheel. @returns the problems found */
async function upgradeLedger(ledger, { expected, wheelVersion, currentLaunch, today }) {
  // While the previous stable release cannot close a month or delete a statement into the bin,
  // closedFrom and binFrom name one that can.
  const { version: from, commit } = expected[LEDGER_FROM[ledger]] ?? { version: expected.from }
  const previous = await previousRelease({ version: from, commit })
  const root = mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}upgrade-${ledger}-`))
  const dataDir = path.join(root, 'data')
  mkdirSync(dataDir)
  let server
  try {
    // 1. The previous release, as a user runs it.
    // The first start downloads the release and its dependencies, so it gets longer than a start from a cache.
    // A release that predates FC_TODAY (0.1.2) ignores it.
    console.log(`\n[${ledger}] starting finance-copilot ${from} from ${previous.origin} on ${dataDir}`)
    if (ledger === 'sample') seedPreviousDemo(from, dataDir)
    server = await startServer(dataDir, null, { launch: previous.launch, timeoutMs: 300_000, today: DEMO_DAY })
    const running = (await makeApi(server.url).get('/health')).version
    if (running !== from) throw new Error(`Asked for ${from} but the server reports ${running}`)
    const { planted, beforeDelete } = await LEDGERS[ledger](makeApi(server.url), { version: from, dataDir })
    const before = await snapshot(makeApi(server.url), from, ledger)
    before.copies.beforeDelete = beforeDelete
    const backup = await takeBackup(server.url)
    await killTree(server.child)
    server = null
    Object.assign(before.facts, storedColumns(dataDir))

    // 2. The release under test, on the same folder, on the day the user upgrades.
    console.log(`[${ledger}] starting the ${wheelVersion} wheel on the same folder`)
    server = await startServer(dataDir, null, { launch: currentLaunch, today })
    const api = makeApi(server.url)
    const now = (await api.get('/health')).version
    if (now !== wheelVersion) throw new Error(`Expected ${wheelVersion} but the server reports ${now}`)
    const after = await snapshot(api, undefined, ledger)
    let startupLog = server.log.all()
    await killTree(server.child)
    server = null
    after.copies.upgraded = structuredClone(after.facts)
    Object.assign(after.facts, storedColumns(dataDir))

    // A delete made on the old release, undone in the new one. It changes the ledger, so it comes
    // after everything above was read, the file included.
    if (planted.ids.binned) {
      server = await startServer(dataDir, null, { launch: currentLaunch, today })
      after.copies.binUndo = await undoTheDelete(makeApi(server.url), planted.ids.binned)
      startupLog += server.log.all()
      await killTree(server.child)
      server = null
      Object.assign(after.copies.binUndo.ledger, learned(dataDir))
    }

    // The previous release's backup, restored in the new one. It replaces the ledger, so it is last.
    server = await startServer(dataDir, null, { launch: currentLaunch, today })
    after.copies.restored = await restored(makeApi(server.url), backup)
    startupLog += server.log.all()
    await killTree(server.child)
    server = null

    // 3. Compare.
    const where = path.join(reportDir, ledger)
    mkdirSync(where, { recursive: true })
    for (const [name, value] of Object.entries({ before, after, context: { ledger, day: today, planted } })) {
      writeFileSync(path.join(where, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`)
    }
    const { problems, report } = compareSnapshots(before, after, expected, { planted, ledger })
    writeFileSync(path.join(where, 'report.txt'), `${[...report, '', `${problems.length} problem(s)`, ...problems].join('\n')}\n`)
    console.log(report.join('\n'))
    if (/Traceback|ERROR/.test(startupLog)) problems.push('the new release logged an error while opening the old ledger')
    return problems.map((p) => `[${ledger}] ${p}`)
  } finally {
    if (server) await killTree(server.child)
    previous.remove()
    rmSync(root, { recursive: true, force: true })
  }
}

export async function main() {
  const expected = JSON.parse(readFileSync(expectedFile, 'utf8'))
  const wheel = wheelPath(process.env.FC_E2E_WHEEL ?? path.join(here, '..', '..', 'dist'))
  const wheelVersion = path.basename(wheel).split('-')[1]
  // A release candidate (0.3.0rc1) runs the journey of the release it leads to (0.3.0).
  if (baseVersion(wheelVersion) !== expected.version) {
    throw new Error(
      `The wheel is ${wheelVersion} but expected-changes.json describes ${expected.version}. ` +
        'Each release needs its own list: set "version" and "from" and review every entry.',
    )
  }
  const asked = process.env.FC_UPGRADE_LEDGER
  if (asked && !(asked in LEDGERS)) throw new Error(`FC_UPGRADE_LEDGER must be one of ${Object.keys(LEDGERS).join(', ')}, got ${JSON.stringify(asked)}`)
  const ledgers = asked ? [asked] : Object.keys(LEDGERS)

  const today = upgradeDay()
  console.log(`The ledgers are made on ${DEMO_DAY} and opened on ${today}: ${ledgers.join(', ')}`)
  let venv
  try {
    venv = installWheel(wheel)
    const currentLaunch = installedLaunch(venv)
    const problems = []
    for (const ledger of ledgers) {
      const started = Date.now()
      problems.push(...(await upgradeLedger(ledger, { expected, wheelVersion, currentLaunch, today })))
      console.log(`[${ledger}] took ${Math.round((Date.now() - started) / 1000)}s`)
    }
    if (problems.length > 0) {
      fail(`${problems.length} problem(s)\n  - ${problems.slice(0, 40).join('\n  - ')}\nSnapshots and report: ${reportDir}`)
    } else {
      console.log(`\nJ15 passed: ${wheelVersion} opens the ${ledgers.join(' and ')} ledger${ledgers.length > 1 ? 's' : ''}. Snapshots and report: ${reportDir}`)
    }
  } finally {
    if (venv) rmSync(venv, { recursive: true, force: true })
  }
}

// Only when run as the journey: the tests load this file to check its imports.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    fail(error.stack ?? String(error))
  })
}
