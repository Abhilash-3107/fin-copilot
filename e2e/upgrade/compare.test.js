// The comparison of J15 has to fail on a damaged upgrade, not only pass on a
// good one. This builds a small ledger as 0.1.2 leaves it, applies to it exactly
// what the 0.1.2 -> 0.3.0 release declared (expected-0.3.0.json, kept as it was when 0.3.0 shipped, so
// the comparison keeps being tested against a real, long list), checks the comparison is silent,
// and then breaks the result in one way at a time. Each break is a regression
// that once passed the journey because the expected changes were too permissive.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { compareSnapshots } from './compare.js'
import { LOCK_TRIGGERS } from './invariants.js'

const expected = JSON.parse(readFileSync(new URL('./expected-0.3.0.json', import.meta.url), 'utf8'))
const BANK_LINE = 'UPI/RAVI KUMAR SHA/400200063352/self'
const TYPED = 'Chai/Stall/Koramangala'
const planted = {
  // The month the journey's own account first appears in: a month with no comparison, and a reason why.
  ids: { closingBalanceRow: 'R3', bankLineRow: 'R4', duplicateSubcategory: 'dup_restaurants', accountMonth: '2026-10' },
  typedMerchant: { id: 'R5', value: TYPED },
}

const MIGRATIONS = [
  '027_strip_balance_label_from_descriptions', '028_embedding_text_hash', '029_suppressions_per_direction', '030_clear_bank_line_merchants',
  '031_review_policies', '032_annotation_source_policy', '033_drop_unused_duplicate_subcategories', '034_taxonomy_dismissals',
  '035_review_snooze_on_transactions', '036_backfill_annotation_category_ids', '037_payee_names', '038_review_undo',
  '039_annotation_job_scope', '040_annotation_job_attempts', '041_accounts', '042_payment_notes', '043_statement_row_counts', '044_transfer_pairing', '045_import_layouts',
]
const CHAI = { name: 'Chai Wala Corner', category: null, amount: 30, cadence: 'monthly', active: true }

const meta = (m) => JSON.stringify(m)
const payment = (id, over = {}) => ({
  id, statement_id: 's', txn_date: '2026-08-02', amount: 100, debit_credit: 'debit', raw_description: `UPI/${id}`, running_balance: 0,
  upi_meta: null, counterparty_key: null, annotation_id: `a_${id}`, merchant: null, category: 'Food & Dining', subcategory: 'Restaurants',
  tags: [], confidence: 1, source: 'manual', original_source: null, guess: false, ...over,
})
const sortedPayments = (transactions) => transactions.filter((t) => t.annotation_id !== null).length
const member = (t) => ({ id: t.id, transaction_id: t.id, upi_meta: t.upi_meta })
const month = (over) => ({
  in: 1000, out: 600, invested: 100, kept: 300, keptHeadline: 400, comparison: { in: 0, out: 0, invested: 0, kept: 0 }, comparisonNote: [],
  whatChanged: [{ category: 'Housing', delta: 500, current: 500, previous: 0 }], breakdown: [{ category: 'Housing', net: 500 }],
  breakdownExtras: null, otherIn: 0, recurringHeader: 80, committedEachMonth: 90, unexplained: { count: 1, total: 100 },
  recurring: [CHAI], ...over,
})

/** A ledger as 0.1.2 leaves it: one of everything a migration or the re-read of descriptions acts on. */
function ledgerBefore() {
  const transactions = [
    payment('R1', { upi_meta: meta({ vpa: null, ref: '4001', note: null }), counterparty_key: 'SWIGGY' }),
    payment('R2', { upi_meta: meta({ vpa: null, ref: '4002', note: 'DINNER SHARE' }), counterparty_key: 'RAHUL MEHTA', annotation_id: null, category: null, subcategory: null }),
    payment('R3', { raw_description: 'UPI/ZEPTO/ORDER/400112235/UPI Closing Balance', upi_meta: meta({ vpa: null, ref: '1', note: null }), counterparty_key: 'ZEPTO' }),
    payment('R4', { merchant: BANK_LINE, source: 'llm', category: 'Shopping', subcategory: 'General Retail' }),
    payment('R5', { merchant: TYPED, category: 'Shopping', subcategory: 'General Retail' }),
    payment('demo_1', { upi_meta: meta({ note: 'Salary August' }), category: 'Income', subcategory: 'Salary' }),
    payment('demo_2', { upi_meta: meta({ note: 'goa share' }), counterparty_key: 'RAHUL' }),
    payment('demo_3'),
    payment('R6', { raw_description: 'UPI/CHAI WALA CORNER/PAYTM QR', counterparty_key: 'CHAI WALA CORNER' }),
    // Lines with no payee key and no merchant: the app calls them by their printed line.
    payment('R7', { raw_description: 'NEFT/ACME LABS PVT LTD/SALARY OCT' }),
    payment('R8', { raw_description: 'POS/EXAMPLE BOOKSTORE BANGALORE' }),
    payment('R9', { raw_description: 'UPI/9988776655@OKAXIS', counterparty_key: '9988776655@OKAXIS' }),
    payment('R10', { raw_description: 'UPI/BIGBASKET/GROCERIES', counterparty_key: 'BIGBASKET', merchant: 'BigBasket' }),
  ]
  const facts = {
    statements: [
      { id: 's', bank_name: 'generic', account_ref: 'XXXX0000', statement_month: '2026-08', uploaded_at: '2026-08-03 10:00:00', closing_balance: 0, period_end: '2026-08-02', balance_check: { checked: 12, consistent: 12, balanced: true }, txn_count: transactions.length, annotated_count: transactions.filter((t) => t.annotation_id !== null).length, embedded_count: 0 },
      // A sample statement: a bank, and no account number.
      { id: 'demo_s', bank_name: 'kotak', account_ref: null, statement_month: '2026-08', uploaded_at: '2026-08-04 10:00:00', closing_balance: null, period_end: null, balance_check: { checked: 0, consistent: 0, balanced: true }, txn_count: 0, annotated_count: 0, embedded_count: 0 },
    ],
    accounts: null,
    transactions,
    groups: [{ id: 'g1', members: [member(transactions[0]), member(transactions[5]), member(transactions[6])] }],
    annotationRows: transactions
      .filter((t) => t.annotation_id)
      .map((t) => ({
        id: t.annotation_id, transaction_id: t.id, merchant: t.merchant, category: t.category, subcategory: t.subcategory,
        tags: JSON.stringify(t.tags), confidence: t.confidence, source: t.source, original_source: t.original_source,
        category_id: null, subcategory_id: null, reasoning: '{"stage":"x"}', annotated_at: '2026-08-02 10:00:00',
      })),
    categories: [
      { id: 'cat_food', name: 'Food & Dining', parent_id: null },
      { id: 'cat_shop', name: 'Shopping', parent_id: null },
      { id: 'cat_inc', name: 'Income', parent_id: null },
      { id: 'cat_food_restaurants', name: 'Restaurants', parent_id: 'cat_food' },
      { id: 'dup_restaurants', name: 'Restaurants', parent_id: 'cat_food' },
      { id: 'cat_shop_general', name: 'General Retail', parent_id: 'cat_shop' },
      { id: 'cat_inc_salary', name: 'Salary', parent_id: 'cat_inc' },
    ],
    policies: null,
    tidyUp: null,
    learnedRules: [{ counterparty_key: 'RAHUL', category: 'Housing' }],
    reviewQueue: [],
    reviewCounts: { set_aside: 1 },
    settings: { config: { dev_mode: false, confidence_threshold: 0.85 }, llm: {} },
    schema: {
      appliedMigrations: ['026_user_rules'],
      tableRows: { payee_names: null, review_undo: null, accounts: null, transfer_unpaired: null, import_layouts: null },
      addedColumns: [],
      jobAttempts: [{ id: 'job1', attempts: null }],
    },
    snoozedAt: [{ transaction_id: 'R1', review_snoozed_at: '2026-11-01 10:00:00' }],
  }
  const figures = {
    months: {
      '2026-08': month(),
      '2026-09': month({ comparison: { in: 900, out: 500, invested: 100, kept: 300 } }),
      '2026-10': month({ otherIn: 3361, comparison: { in: 900, out: 500, invested: 100, kept: 300 }, whatChanged: [{ category: 'Housing', delta: 50, current: 500, previous: 450 }] }),
      '2026-11': month({ otherIn: 85450, comparison: { in: 800, out: 400, invested: 100, kept: 300 }, whatChanged: [{ category: 'Housing', delta: 100, current: 500, previous: 400 }] }),
    },
    people: [{ id: 'p1', sent: 300 }],
    groups: [],
  }
  return { facts, figures }
}

/** What the release does to that ledger, as expected-changes.json declares it. */
function upgrade(before) {
  const after = structuredClone(before)
  const { facts, figures } = after
  const byId = Object.fromEntries(facts.transactions.map((t) => [t.id, t]))
  const reread = {
    R1: { vpa: null, ref: '4001', note: null, bank: null, shape: 'upi/name/ref/note' },
    R2: { vpa: null, ref: '4002', note: 'DINNER SHARE', bank: null, shape: 'upi/name/ref/note' },
    R3: { vpa: null, ref: '1', note: null, bank: null, shape: 'upi/name/ref/note' },
    demo_1: null,
    demo_2: { vpa: 'RAHUL@YBL', ref: null, note: null, bank: null, shape: 'unrecognized' },
  }
  for (const [id, value] of Object.entries(reread)) byId[id].upi_meta = value && meta(value)
  for (const m of facts.groups[0].members) m.upi_meta = byId[m.id].upi_meta
  byId.R1.counterparty_key = 'SWIGGY/ORDER'
  byId.R3.counterparty_key = 'ZEPTO/ORDER'
  byId.R3.raw_description = 'UPI/ZEPTO/ORDER/400112235/UPI'
  byId.R4.merchant = null
  facts.annotationRows.find((r) => r.transaction_id === 'R4').merchant = null
  for (const t of facts.transactions) t.review_snoozed_at = t.id === 'R1' ? '2026-11-01 10:00:00' : null
  const ids = { Restaurants: 'cat_food_restaurants', 'General Retail': 'cat_shop_general', Salary: 'cat_inc_salary' }
  const top = { 'Food & Dining': 'cat_food', Shopping: 'cat_shop', Income: 'cat_inc' }
  for (const row of facts.annotationRows) {
    const t = byId[row.transaction_id]
    row.category_id = top[t.category]
    row.subcategory_id = ids[t.subcategory]
  }
  facts.categories = facts.categories.filter((c) => c.id !== 'dup_restaurants')
  facts.policies = []
  facts.tidyUp = { duplicates: [], orphans: [] }
  facts.learnedRules[0].direction = 'debit'
  facts.reviewQueue = ['R2']
  facts.reviewCounts = { unsorted: 1, guesses: 0, set_aside: 1, set_aside_unsorted: 0 }
  facts.settings.config.ai_active = false

  // Release 2: payee labels, the sorted count, and the schema the new migrations add.
  const printed = (t) => t.merchant ?? t.counterparty_key ?? t.raw_description.slice(4)
  for (const t of facts.transactions) {
    Object.assign(t, { display_name: null, payee_name: null, note: null, user_note: null, note_is_yours: false, transfer: null, waiting_on_pair: false, channel: 'UPI', payee: printed(t), payee_all: t.counterparty_key ? printed(t) : null })
  }
  Object.assign(byId.R7, { payee: 'ACME LABS PVT LTD/SALARY OCT', channel: 'NEFT' })
  Object.assign(byId.R8, { payee: 'EXAMPLE BOOKSTORE BANGALORE', channel: 'Card' })
  Object.assign(byId.R9, { payee: '9988776655@okaxis', payee_all: '9988776655@okaxis' }) // a UPI handle is shown lower-cased
  for (const m of facts.groups[0].members) {
    const t = byId[m.id]
    for (const field of ['counterparty_key', 'merchant', 'payee', 'payee_all', 'channel', 'display_name', 'payee_name', 'note', 'user_note', 'note_is_yours']) m[field] = t[field]
  }
  const owner = { s: { id: 'acc_s', label: 'Bank ··0000', last4: '0000' }, demo_s: { id: 'acc_demo_s', label: 'Kotak', last4: null } }
  facts.statements = facts.statements.map(({ id, txn_count, bank_name, statement_month, uploaded_at, closing_balance, period_end, balance_check }) => ({
    id, bank_name, statement_month, uploaded_at, closing_balance, period_end, txn_count, sorted_count: id === 's' ? sortedPayments(facts.transactions) : 0,
    // Release 3: what the file held and added (every payment, for a statement that was already here) and its stored balance check.
    balance_check, rows_in_file: txn_count, rows_added: txn_count, balance_checked: balance_check.checked, balance_consistent: balance_check.consistent, shared_with_others: 0,
    // Where the statement's own payments are, as the payments say.
    first_payment: id === 's' ? '2026-08-02' : null, last_payment: id === 's' ? '2026-08-02' : null, payment_months: id === 's' ? ['2026-08'] : [],
    account_id: owner[id].id, account_label: owner[id].label, account_ref_last4: owner[id].last4, printed_start: null, printed_end: null,
  }))
  facts.accounts = [
    {
      id: 'acc_s', account_label: 'Bank ··0000', name: null, bank_name: 'generic', account_ref_last4: '0000', statement_count: 1,
      first_date: '2026-08-02', last_date: '2026-08-02', balance: 0, balance_as_of: '2026-08-02',
    },
    {
      id: 'acc_demo_s', account_label: 'Kotak', name: null, bank_name: 'kotak', account_ref_last4: null, statement_count: 1,
      first_date: null, last_date: null, balance: null, balance_as_of: null,
    },
  ]
  facts.learnedRules[0].payee = 'RAHUL'
  facts.schema = {
    appliedMigrations: [...facts.schema.appliedMigrations, ...MIGRATIONS],
    tableRows: { payee_names: 0, review_undo: 0, accounts: 2, transfer_unpaired: 0, import_layouts: 0 },
    addedColumns: [
      'transactions.display_name', 'transactions.user_note', 'annotation_jobs.transaction_ids', 'annotation_jobs.attempts',
      'statements.account_id', 'statements.printed_start', 'statements.printed_end',
      'statements.rows_in_file', 'statements.rows_added', 'statements.balance_checked', 'statements.balance_consistent',
    ],
    jobAttempts: [{ id: 'job1', attempts: 0 }],
  }

  const m = figures.months
  for (const month of Object.values(m)) {
    month.keptHeadline = month.kept
    month.committedEachMonth = month.recurringHeader
    month.breakdownExtras = [{ key: 'transfers', label: 'Transfers and cash', total: 100, count: 1, guess: 0 }]
  }
  // Money in that is not sorted yet used to be counted as refunds and paybacks: the ledger has 750 of it in
  // October and 85,450 in November, and every month has the new figure.
  for (const month of Object.values(m)) month.unsortedIn = 0
  m['2026-10'].unsortedIn = 750
  m['2026-10'].otherIn = 2611
  m['2026-11'].unsortedIn = 85450
  m['2026-11'].otherIn = 0
  m['2026-08'].comparison = null
  m['2026-08'].whatChanged = []
  // The month the second account first appears in: nothing before it to compare it with, so no comparison, and the reason.
  m['2026-10'].comparison = null
  m['2026-10'].whatChanged = []
  m['2026-10'].comparisonNote = ['was added in October']
  m['2026-11'].comparison = { in: 800, out: 300, invested: 100, kept: 400 }
  m['2026-11'].whatChanged = []
  m['2026-11'].unexplained = { count: 2, total: 250 }
  for (const month of Object.values(m)) month.recurring = [{ ...CHAI, name: 'CHAI WALA CORNER' }]
  // Each payment row says which account it is in, which is its statement's.
  const accountOfStatement = Object.fromEntries(facts.statements.map((s) => [s.id, s.account_id]))
  after.copies = { paymentAccounts: Object.fromEntries(facts.transactions.map((t) => [t.id, accountOfStatement[t.statement_id]])) }
  return after
}

const compare = (before, after) => compareSnapshots(before, after, expected, { planted }).problems

// A release that declares nothing: every stored fact and every figure has to come out the same.
const none = { version: '0.5.0', from: '0.3.0', changes: [] }
// The fixture is a ledger of the old shape, whose figures do not agree with each other on purpose, so
// the figure checks are not read here: what is held is that no difference goes unexplained.
const sameSchema = (before, after) =>
  compareSnapshots(before, after, none, { planted: { ids: {}, typedMerchant: null } }).problems.filter((p) => p.startsWith('unexpected'))

test('a release that declares nothing finds no difference in an unchanged ledger', () => {
  const before = ledgerBefore()
  assert.deepEqual(sameSchema(before, structuredClone(before)), [])
})

for (const [name, damage, message] of [
  ['a payment loses its category', (a) => { a.facts.transactions[0].category = null }, /transactions\[R1\]\.category/],
  ['a stored amount moves', (a) => { a.facts.transactions[0].amount += 1 }, /transactions\[R1\]\.amount/],
  ['a month figure moves', (a) => { a.figures.months['2026-10'].kept += 1 }, /months\.2026-10\.kept/],
  ['a person is lost', (a) => { a.figures.people = [] }, /people/],
]) {
  test(`a release that declares nothing, and ${name}: the comparison fails`, () => {
    const before = ledgerBefore()
    const after = structuredClone(before)
    damage(after)
    const problems = sameSchema(before, after)
    assert.ok(problems.some((p) => message.test(p)), `no problem matches ${message}:\n${problems.join('\n')}`)
  })
}

test('the ledger before and the ledger after the release agree on every figure the release keeps', () => {
  const before = ledgerBefore()
  assert.deepEqual(compare(before, upgrade(before)), [])
})

// A recurring row to a payee with no merchant name is listed under the payee as the bank printed it,
// instead of in title case: the name moves in case and nothing else. The journey's ledger is made on a
// fixed day, so the demo's newest Chai Wala charge is always unsorted and the row is keyed by its name.
test("the recurring row's rename in case passes", () => {
  const before = ledgerBefore()
  for (const month of Object.values(before.figures.months)) month.recurring = [{ ...CHAI, category: null }]
  const after = upgrade(before)
  for (const month of Object.values(after.figures.months)) month.recurring = [{ ...CHAI, category: null, name: 'CHAI WALA CORNER' }]
  assert.deepEqual(compare(before, after), [])
})

// A rename of more than the case fails, whether the row carries a category (it is then keyed by it) or not.
for (const [shape, category] of [['no category', null], ['a category', 'Food & Dining']]) {
  test(`a recurring row that changes more than its case fails when it has ${shape}`, () => {
    const before = ledgerBefore()
    for (const month of Object.values(before.figures.months)) month.recurring = [{ ...CHAI, category }]
    const after = upgrade(before)
    for (const month of Object.values(after.figures.months)) month.recurring = [{ ...CHAI, category, name: 'CHAI WALA CORNER', amount: 31 }]
    assert.ok(compare(before, after).some((p) => /months\.2026-09\.recurring\[.*\]|changed more than its name/.test(p)))
  })
}

/** A second statement of the ledger, on both sides of the upgrade, in its own account unless the case says otherwise. */
function addStatement(after, before, id, fields = {}) {
  const base = { id, bank_name: 'generic', account_ref: 'XXXX0000', statement_month: '2026-09', uploaded_at: '2026-09-03 10:00:00', ...fields }
  const noChain = { checked: 0, consistent: 0, balanced: true }
  before.facts.statements.push({ ...base, closing_balance: null, period_end: null, balance_check: noChain, txn_count: 0, annotated_count: 0, embedded_count: 0 })
  const { account_ref: ref, ...shown } = base
  after.facts.statements.push({
    ...shown, closing_balance: null, period_end: null, txn_count: 0, sorted_count: 0, account_id: `acc_${id}`, account_label: 'Bank ··0000',
    account_ref_last4: ref ? ref.slice(-4) : null, printed_start: null, printed_end: null,
    balance_check: noChain, rows_in_file: 0, rows_added: 0, balance_checked: 0, balance_consistent: 0, shared_with_others: 0,
    first_payment: null, last_payment: null, payment_months: [],
  })
  after.facts.accounts.push({ ...after.facts.accounts[0], id: `acc_${id}`, statement_count: 1 })
  after.facts.schema.tableRows.accounts = after.facts.accounts.length
}

/** Each regression: what is damaged, and what the comparison must say about it. */
const regressions = {
  'backfilled ids name the wrong category': [
    (a) => a.facts.annotationRows.forEach((r) => (r.category_id = 'cat_shop')),
    /category id cat_shop names "Shopping"/,
  ],
  'backfilled subcategory ids name the wrong subcategory': [
    (a) => a.facts.annotationRows.forEach((r) => (r.subcategory_id = 'cat_inc_salary')),
    /subcategory id cat_inc_salary/,
  ],
  'a real payment loses its reference': [
    (a) => (a.facts.transactions[0].upi_meta = meta({ vpa: null, ref: null, note: null, bank: null, shape: 'upi/name/ref/note' })),
    /transactions\[R1\]\.upi_meta\.ref/,
  ],
  'a real payment loses its note': [
    (a) => (a.facts.transactions[1].upi_meta = meta({ vpa: null, ref: '4002', note: null, bank: null, shape: 'upi/name/ref/note' })),
    /transactions\[R2\]\.upi_meta\.note/,
  ],
  'a real payment loses all of its upi_meta': [
    (a) => (a.facts.transactions[0].upi_meta = null),
    /payment R1 lost its upi_meta/,
  ],
  'a sample payment loses more than its note': [
    () => {},
    /payment demo_1 lost its upi_meta/,
    (b) => (b.facts.transactions.find((t) => t.id === 'demo_1').upi_meta = meta({ note: 'Salary August', vpa: 'x@y' })),
  ],
  'a real payee is renamed': [
    (a) => (a.facts.transactions[1].counterparty_key = 'SOMEONE ELSE'),
    /transactions\[R2\]\.counterparty_key/,
  ],
  'a payee key grows by something that is not one word': [
    (a) => (a.facts.transactions[0].counterparty_key = 'SWIGGY/ORDER/4001'),
    /transactions\[R1\]\.counterparty_key/,
  ],
  'a payee key is replaced by one that merely starts like it': [
    (a) => (a.facts.transactions[0].counterparty_key = 'SWIGGYX/ORDER'),
    /transactions\[R1\]\.counterparty_key/,
  ],
  'the comparison disappears in every month': [
    (a) => Object.values(a.figures.months).forEach((m) => (m.comparison = null)),
    /months\.2026-(09|11)\.comparison/,
  ],
  'the first month keeps comparing with zeros': [
    (a) => (a.figures.months['2026-08'].comparison = { in: 0, out: 0, invested: 0, kept: 0 }),
    /did not happen/,
  ],
  'the new account\'s month keeps comparing without it': [
    (a, b) => (a.figures.months['2026-10'].comparison = b.figures.months['2026-10'].comparison),
    /"figures-no-comparison-when-an-account-is-new" \(derived\) did not happen/,
  ],
  'the new account\'s month gives no reason': [
    (a) => (a.figures.months['2026-10'].comparisonNote = []),
    /2026-10: no comparison and no reason given/,
  ],
  'the new account\'s month keeps a What changed row': [
    (a) => (a.figures.months['2026-10'].whatChanged = [{ category: 'Housing', delta: 50, current: 500, previous: 450 }]),
    /2026-10: no comparison, yet What changed lists 1 rows/,
  ],
  'a month shows a comparison and a reason for having none': [
    (a) => (a.figures.months['2026-09'].comparisonNote = ['was added in September']),
    /2026-09: a comparison is shown and also a reason for having none/,
  ],
  'a full month is no longer compared when no account is new in it': [
    (a) => {
      a.figures.months['2026-09'].comparison = null
      a.figures.months['2026-09'].whatChanged = []
    },
    /months\.2026-09\.comparison|2026-09: no comparison and no reason given/,
  ],
  'a What changed delta in a full month is off by 777': [
    (a) => (a.figures.months['2026-09'].whatChanged[0].delta += 777),
    /months\.2026-09\.whatChanged\[Housing\]\.delta|Housing moved by 1277/,
  ],
  'a What changed figure in a full month is off by 777': [
    (a) => (a.figures.months['2026-09'].whatChanged[0].current += 777),
    /months\.2026-09\.whatChanged\[Housing\]\.current/,
  ],
  'a What changed previous figure in a full month is off by 777': [
    (a) => (a.figures.months['2026-09'].whatChanged[0].previous += 777),
    /months\.2026-09\.whatChanged\[Housing\]\.previous/,
  ],
  'the comparison\'s Out in a full month is off by 777': [
    (a) => (a.figures.months['2026-09'].comparison.out += 777),
    /months\.2026-09\.comparison\.out/,
  ],
  'the previous month\'s Kept is not measured from the same payments as the other tiles': [
    (a, b) => {
      a.figures.months['2026-09'].comparison.kept = 999
      b.figures.months['2026-09'].comparison.kept = 999
    },
    /the previous month's Kept 999 is not its In - Out - Invested/,
  ],
  'What changed is emptied in a full month': [
    (a) => (a.figures.months['2026-09'].whatChanged = []),
    /months\.2026-09\.whatChanged\[Housing\]/,
  ],
  'the unsorted figure is set to zero': [
    (a) => Object.values(a.figures.months).forEach((m) => (m.unexplained = { count: 0, total: 0 })),
    /2026-11: 0 unsorted payments after, 1 before/,
  ],
  'the headline keeps saying kept for invested too': [
    (a) => (a.figures.months['2026-09'].keptHeadline = 400),
    /the headline says 400 kept, the Kept figure is 300/,
  ],
  'the recurring total keeps adding every charge': [
    (a) => (a.figures.months['2026-09'].committedEachMonth = 90),
    /"spoken for each month" is 90/,
  ],
  'where it went stops adding up to Out': [
    (a) => (a.figures.months['2026-09'].breakdownExtras[0].total = 5),
    /where it went adds up to 505, Out is 600/,
  ],
  'a merchant name typed by hand is cleared': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R5').merchant = null),
    /typed by hand on payment R5/,
  ],
  'the machine merchant copied from a bank line stays': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R4').merchant = BANK_LINE),
    /"stored-bank-line-merchant-cleared" \(stored\) did not happen/,
  ],
  'the balance label stays on a description': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R3').raw_description = 'UPI/ZEPTO/ORDER/400112235/UPI Closing Balance'),
    /"stored-closing-balance-stripped" \(stored\) did not happen/,
  ],
  'an unused duplicate subcategory stays': [
    (a) => a.facts.categories.push({ id: 'dup_restaurants', name: 'Restaurants', parent_id: 'cat_food' }),
    /"stored-duplicate-subcategory-dropped" \(stored\) did not happen/,
  ],
  'a skipped payment loses its snooze time': [
    (a) => (a.facts.snoozedAt = []),
    /snoozedAt\[R1\]/,
  ],
  'Teach Me newly holds a payment that had a category': [
    (a) => a.facts.reviewQueue.push('R5'),
    /Teach Me newly holds payment R5/,
  ],
  'a statement names an account that is not there': [
    (a) => (a.facts.statements[0].account_id = 'acc_gone'),
    /statement s belongs to account acc_gone, which is not in the ledger/,
  ],
  // The payment rows do not carry their account in the snapshot (it is their statement's), so a
  // statement moved to another account must still show.
  'a statement is in another account than it was': [
    (a) => (a.facts.statements[0].account_id = 'acc_demo_s'),
    /payment R1 sits in account acc_s, its statement s is in acc_demo_s/,
  ],
  'a payment row says another account than its statement': [
    (a) => (a.copies.paymentAccounts.R1 = 'acc_demo_s'),
    /payment R1 sits in account acc_demo_s, its statement s is in acc_s/,
  ],
  'a payment row says no account': [
    (a) => delete a.copies.paymentAccounts.R1,
    /payment R1 has no account on its row/,
  ],
  'an account holds no statement': [
    (a) => a.facts.accounts.push({ ...a.facts.accounts[0], id: 'acc_empty' }),
    /account acc_empty holds no statement/,
  ],
  'an account miscounts its statements': [
    (a) => (a.facts.accounts[0].statement_count = 3),
    /account acc_s says it has 3 statements, 1 belong to it/,
  ],
  'an account is shown by its whole number': [
    (a) => (a.facts.accounts[0].account_label = 'Bank 9001234321'),
    /account acc_s shows more than the last four digits of its number/,
  ],
  'a statement counts an unsorted payment as sorted': [
    (a) => (a.facts.statements[0].sorted_count += 1),
    /statement s reports 13 sorted payments, its payments hold 12/,
  ],
  'a machine guess below the bar counts as sorted': [
    (a) => Object.assign(a.facts.transactions.find((t) => t.id === 'R4'), { confidence: 0.3 }),
    /statement s reports 12 sorted payments, its payments hold 11/,
  ],
  'the old annotated count was not the number of labelled payments': [
    () => {},
    /reported 13 annotated payments, 12 were labelled/,
    (b) => (b.facts.statements[0].annotated_count = 13),
  ],
  'a payment is called by something other than its payee key': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R2').payee = 'RAHUL M'),
    /payment R2 is called "RAHUL M" but its payee key is "RAHUL MEHTA"/,
  ],
  'a payee label differs from its key only in case': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R2').payee = 'Rahul Mehta'),
    /payment R2 is called "Rahul Mehta" but its payee key is "RAHUL MEHTA"/,
  ],
  'a UPI handle is not lower-cased': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R9').payee = '9988776655@OKAXIS'),
    /payment R9 is called "9988776655@OKAXIS" but its payee key is "9988776655@OKAXIS"/,
  ],
  'a payment with no key is called by another payee': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R8').payee = 'Swiggy'),
    /payment R8 has no payee key and is called "Swiggy", not its line "EXAMPLE BOOKSTORE BANGALORE"/,
  ],
  'a payment with no key keeps its channel word in its name': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R7').payee = 'NEFT/ACME LABS PVT LTD/SALARY OCT'),
    /payment R7 has no payee key and is called "NEFT\/ACME LABS PVT LTD\/SALARY OCT", not its line "ACME LABS PVT LTD\/SALARY OCT"/,
  ],
  'a payment with no key claims a payee as a whole': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R8').payee_all = 'EXAMPLE BOOKSTORE BANGALORE'),
    /payment R8 says every payment to its payee is called "EXAMPLE BOOKSTORE BANGALORE", not null/,
  ],
  'a payee as a whole is not the key\'s label': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R2').payee_all = 'RAHUL'),
    /payment R2 says every payment to its payee is called "RAHUL", not "RAHUL MEHTA"/,
  ],
  'a payee as a whole drops the merchant its key is called': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R10').payee_all = 'BIGBASKET'),
    /payment R10 says every payment to its payee is called "BIGBASKET", not "BigBasket"/,
  ],
  'a card payment is called a NEFT one': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R8').channel = 'NEFT'),
    /payment R8 has channel "NEFT" for the line "POS\/EXAMPLE BOOKSTORE BANGALORE", which says "Card"/,
  ],
  'a line with no channel word is given one': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R7').channel = null),
    /payment R7 has channel null for the line "NEFT\/ACME LABS PVT LTD\/SALARY OCT", which says "NEFT"/,
  ],
  'a UPI payment loses its channel': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R1').channel = null),
    /payment R1 has channel null for the line "UPI\/R1", which says "UPI"/,
  ],
  'a payment is called by something other than its merchant': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R5').payee = 'Chai Stall'),
    /payment R5 is called "Chai Stall" but its merchant is/,
  ],
  'a payment is renamed by the upgrade': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R2').payee_name = 'My friend'),
    /transactions\[R2\]\.payee_name/,
  ],
  'a payment name appears on its own': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R6').display_name = 'Tea'),
    /transactions\[R6\]\.display_name/,
  ],
  'a payment gets a note of the user\'s own': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R6').user_note = 'x'),
    /transactions\[R6\]\.user_note/,
  ],
  'a payment is said to have a note of the user\'s': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R6').note_is_yours = true),
    /transactions\[R6\]\.note_is_yours/,
  ],
  'a group member disagrees with its payment': [
    (a) => (a.facts.groups[0].members[0].payee = 'Other'),
    /group g1 member R1: payee is "Other", its payment says "SWIGGY\/ORDER"/,
  ],
  'a learned rule shows another payee': [
    (a) => (a.facts.learnedRules[0].payee = 'Someone else'),
    /the learned rule for RAHUL shows "Someone else"/,
  ],
  'a recurring charge is renamed to something else': [
    (a) => (a.figures.months['2026-09'].recurring[0].name = 'Tea stall'),
    /2026-09: the recurring row "Tea stall" is not what any payment is called/,
  ],
  'a recurring charge changes its amount with its name': [
    (a) => (a.figures.months['2026-09'].recurring[0].amount = 31),
    /months\.2026-09\.recurring\[CHAI WALA CORNER\]/,
  ],
  'a recurring charge goes missing': [
    (a) => (a.figures.months['2026-09'].recurring = []),
    /2026-09: 1 recurring rows before and 0 after/,
  ],
  // The accounts migration 041 makes. Each case damages one thing a split, a fold or a label can get wrong.
  'a bank splits into two accounts': [
    (a, b) => addStatement(a, b, 's2'), // same bank and number, an account of its own
    /statements of one account \(Bank ··0000\) were split across/,
  ],
  'a renamed statement is not folded into the account of its real bank': [
    // The old Rename typed text on October; the same number's other statement still names the bank.
    (a, b) => addStatement(a, b, 's2', { bank_name: 'Salary account' }),
    /statements of one account \(Salary account\) were split across/,
  ],
  'a statement ends up in no account': [
    (a) => {
      a.facts.statements[0].account_id = null
      a.facts.accounts = []
      a.facts.schema.tableRows.accounts = 0
    },
    /statement s belongs to account null, which is not in the ledger/,
  ],
  'two banks merge into one account': [
    (a, b) => {
      addStatement(a, b, 's2', { bank_name: 'hdfc', account_ref: 'XXXX1111' })
      a.facts.statements[1].account_id = 'acc_s'
      a.facts.accounts[0].statement_count = 2
    },
    /account acc_s holds statements of different accounts/,
  ],
  'the accounts table count is not the list': [
    (a) => (a.facts.schema.tableRows.accounts = 7),
    /the accounts table has 7 rows, the API lists 2 accounts/,
  ],
  'an account shows a balance its statements do not close at': [
    (a) => (a.facts.accounts[0].balance = 999),
    /account acc_s shows balance 999 as of 2026-08-02, its latest statement closes at 0 on 2026-08-02/,
  ],
  'an account shows a balance with no statement behind it': [
    (a) => (a.facts.accounts[1].balance = 5),
    /account acc_demo_s shows balance 5 as of null, its latest statement closes at null on null/,
  ],
  'an account is labelled by the parser key': [
    (a) => {
      a.facts.accounts[0].account_label = 'generic ··0000'
      a.facts.statements[0].account_label = 'generic ··0000'
    },
    /account acc_s is labelled "generic ··0000", expected "Bank ··0000"/,
  ],
  'an account is labelled by a bare lower-case key': [
    (a) => {
      a.facts.accounts[0].account_label = 'generic'
      a.facts.statements[0].account_label = 'generic'
    },
    /account acc_s is labelled by a raw key, "generic"/,
  ],
  'an account takes a name nobody typed': [
    (a) => {
      a.facts.accounts[0].name = 'Oops'
      a.facts.accounts[0].account_label = 'Oops'
      a.facts.statements[0].account_label = 'Oops'
    },
    /account acc_s is named "Oops", expected null/,
  ],
  'an account loses the name that was typed': [
    (a, b) => {
      b.facts.statements[0].bank_name = 'Salary account'
      a.facts.statements[0].bank_name = 'Salary account'
    },
    /account acc_s is named null, expected "Salary account"/,
  ],
  'a printed period is invented for an old statement': [
    (a) => {
      a.facts.statements[0].printed_start = '2026-08-01'
      a.facts.statements[0].printed_end = '2026-08-31'
    },
    /statements\[s\]\.printed_start/,
  ],
  'the statement list keeps the whole account number': [
    (a) => (a.facts.statements[0].account_ref = 'XXXX0000'),
    /statement s still carries its whole account number|statements\[s\]\.account_ref/,
  ],
  'the last four digits are the wrong ones': [
    (a) => (a.facts.statements[0].account_ref_last4 = '9999'),
    /statement s shows last four digits "9999", its number ends in "0000"/,
  ],
  'the account ends in the wrong digits': [
    (a) => (a.facts.accounts[0].account_ref_last4 = '1234'),
    /account acc_s ends in 1234, its statements' number ends in 0000/,
  ],
  'the account sits at another bank': [
    (a) => (a.facts.accounts[0].bank_name = 'hdfc'),
    /account acc_s is at bank "hdfc", its statements say "generic"/,
  ],
  'a statement says its file held more payments than it has': [
    (a) => (a.facts.statements[0].rows_in_file = 20),
    /statement s says its file held 20 payments, it has 13/,
  ],
  'a statement says it added fewer payments than it has': [
    (a) => (a.facts.statements[0].rows_added = 5),
    /statement s says it added 5 payments, it has 13/,
  ],
  'a stored count is never filled in': [
    (a) => (a.facts.statements[1].rows_in_file = null),
    /statement demo_s says its file held null payments, it has 0/,
  ],
  'the stored balance check disagrees with the one shown': [
    (a) => (a.facts.statements[0].balance_checked = 3),
    /statement s stores a balance check of 12 of 3, the list shows 12 of 12/,
  ],
  'a balanced statement is flagged after the upgrade': [
    (a) => {
      a.facts.statements[0].balance_check = { checked: 12, consistent: 11, balanced: false }
      a.facts.statements[0].balance_consistent = 11
    },
    /statement s was 12 of 12 \(balanced true\) and is now 11 of 12 \(balanced false\)/,
  ],
  'a statement that was not balanced is called balanced after the upgrade': [
    (a, b) => {
      b.facts.statements[0].balance_check = { checked: 12, consistent: 10, balanced: false }
      a.facts.statements[0].balance_consistent = 10
      a.facts.statements[0].balance_check = { checked: 12, consistent: 10, balanced: true }
    },
    /statement s is called balanced true at 10 of 12/,
  ],
  'a statement shares payments with another on an upgrade': [
    (a) => (a.facts.statements[0].shared_with_others = 2),
    /statements\[s\]\.shared_with_others/,
  ],
  'a statement offers a month its payments are not in': [
    (a) => (a.facts.statements[0].payment_months = ['2026-08', '2026-09']),
    /statement s says its payments are in \["2026-08","2026-09"\], they are in \["2026-08"\]/,
  ],
  'a statement gets the wrong last day for its payments': [
    (a) => (a.facts.statements[0].last_payment = '2026-08-30'),
    /statement s says its payments run 2026-08-02 to 2026-08-30, they run 2026-08-02 to 2026-08-02/,
  ],
  'a migration does not run': [
    (a) => (a.facts.schema.appliedMigrations = a.facts.schema.appliedMigrations.filter((m) => !m.startsWith('040'))),
    /"stored-migration-040" \(stored\) did not happen/,
  ],
  'a table a migration adds is not there': [
    (a) => (a.facts.schema.tableRows.review_undo = null),
    /"stored-review-undo-table" \(stored\) did not happen/,
  ],
  'a table a migration adds starts with rows in it': [
    (a) => (a.facts.schema.tableRows.payee_names = 3),
    /schema\.tableRows\.payee_names/,
  ],
  // Migration 044 and pairing. Each case damages one thing the rebuild or a pairing can get wrong.
  'the upgrade pairs two payments': [
    (a) => {
      a.facts.transactions.find((t) => t.id === 'R1').transfer = { transaction_id: 'R2', direction: 'to', account_label: 'SBI savings', txn_date: '2026-08-02', text: 'Moved to SBI savings' }
    },
    /payment R1 is paired as a transfer after the upgrade/,
  ],
  'the upgrade holds a payment back as waiting on a pair': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R1').waiting_on_pair = true),
    /transactions\[R1\]\.waiting_on_pair/,
  ],
  'the upgrade labels a payment as paired': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R1').source = 'pair'),
    /payment R1 carries a pair label after the upgrade|payment R1's label changed in the upgrade: source was "manual", is "pair"/,
  ],
  'the rebuild drops a label': [
    (a) => {
      Object.assign(a.facts.transactions.find((t) => t.id === 'R6'), { annotation_id: null, category: null, subcategory: null, merchant: null, tags: [], confidence: null, source: null, original_source: null })
      a.facts.annotationRows = a.facts.annotationRows.filter((r) => r.transaction_id !== 'R6')
    },
    /(payment R6's label changed in the upgrade: annotation_id|\d+ labels after the upgrade, \d+ before)/,
  ],
  'the rebuild loses a label but keeps the payment labelled': [
    (a) => a.facts.annotationRows.pop(),
    /\d+ labels after the upgrade, \d+ before/,
  ],
  'the rebuild loses a typed merchant name in the label table': [
    (a) => (a.facts.annotationRows.find((r) => r.transaction_id === 'R5').merchant = null),
    /label of payment R5 changed in the upgrade: column merchant was /,
  ],
  'the rebuild stamps a new time on a label': [
    (a) => (a.facts.annotationRows.find((r) => r.transaction_id === 'R6').annotated_at = '2026-11-18 09:00:00'),
    /label of payment R6 changed in the upgrade: column annotated_at was "2026-08-02 10:00:00"/,
  ],
  'the rebuild drops the reasoning of a label': [
    (a) => (a.facts.annotationRows.find((r) => r.transaction_id === 'R4').reasoning = null),
    /label of payment R4 changed in the upgrade: column reasoning/,
  ],
  'the rebuild changes a label id': [
    (a) => (a.facts.annotationRows.find((r) => r.transaction_id === 'R6').id = 'a_other'),
    /label of payment R6 changed in the upgrade: column id was "a_R6"/,
  ],
  'the rebuild moves a category id that was filled': [
    (a, b) => {
      b.facts.annotationRows.find((r) => r.transaction_id === 'R6').category_id = 'cat_shop'
      a.facts.annotationRows.find((r) => r.transaction_id === 'R6').category_id = 'cat_food'
    },
    /label of payment R6 changed in the upgrade: column category_id was "cat_shop", is "cat_food"/,
  ],
  'the rebuild changes a confidence': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R6').confidence = 0.5),
    /payment R6's label changed in the upgrade: confidence was 1, is 0.5/,
  ],
  'the rebuild changes where a label came from': [
    (a) => (a.facts.transactions.find((t) => t.id === 'R6').source = 'llm'),
    /payment R6's label changed in the upgrade: source was "manual", is "llm"/,
  ],
  'the rebuild loses a tag': [
    (a, b) => (b.facts.transactions.find((t) => t.id === 'R6').tags = ['gift']),
    /payment R6's label changed in the upgrade: tags was \["gift"\], is \[\]/,
  ],
  'the unpaired table starts with a remembered pair': [
    (a) => (a.facts.schema.tableRows.transfer_unpaired = 1),
    /1 unpaired transfers are remembered after the upgrade|schema\.tableRows\.transfer_unpaired/,
  ],
  'the unpaired table is not there': [
    (a) => (a.facts.schema.tableRows.transfer_unpaired = null),
    /"stored-transfer-unpaired-table" \(stored\) did not happen/,
  ],
  'the layouts table starts with a remembered layout': [
    (a) => (a.facts.schema.tableRows.import_layouts = 1),
    /1 remembered spreadsheet layouts after the upgrade|schema\.tableRows\.import_layouts/,
  ],
  'the layouts table is not there': [
    (a) => (a.facts.schema.tableRows.import_layouts = null),
    /"stored-import-layouts-table" \(stored\) did not happen/,
  ],
  'the layouts migration does not run': [
    (a) => (a.facts.schema.appliedMigrations = a.facts.schema.appliedMigrations.filter((m) => !m.startsWith('045'))),
    /"stored-migration-045" \(stored\) did not happen/,
  ],
  'the pairing migration does not run': [
    (a) => (a.facts.schema.appliedMigrations = a.facts.schema.appliedMigrations.filter((m) => !m.startsWith('044'))),
    /"stored-migration-044" \(stored\) did not happen/,
  ],
  'money not sorted yet is still counted as a refund': [
    (a) => {
      a.figures.months['2026-11'].otherIn = 85450
      a.figures.months['2026-11'].unsortedIn = 85450
    },
    /2026-11: refunds and paybacks went from 85450 to 85450 but 85450 is not sorted yet/,
  ],
  'refunds and paybacks lose more than the unsorted money': [
    (a) => (a.figures.months['2026-10'].otherIn = 2000),
    /2026-10: refunds and paybacks went from 3361 to 2000 but 750 is not sorted yet/,
  ],
  'refunds and paybacks change in a month with nothing unsorted': [
    (a) => (a.figures.months['2026-09'].otherIn = 10),
    /months\.2026-09\.otherIn/,
  ],
  'the unsorted money in is less than zero': [
    (a) => (a.figures.months['2026-08'].unsortedIn = -5),
    /2026-08: -5 of money in is not sorted yet/,
  ],
  'a sorting job starts with an attempt already counted': [
    (a) => (a.facts.schema.jobAttempts[0].attempts = 1),
    /schema\.jobAttempts\[job1\]\.attempts/,
  ],
}

for (const [name, [damage, message, preparation]] of Object.entries(regressions)) {
  test(`J15 fails when ${name}`, () => {
    const before = ledgerBefore()
    preparation?.(before)
    const after = upgrade(before)
    damage(after, before)
    const problems = compare(before, after)
    assert.ok(problems.length > 0, 'the comparison passed a damaged upgrade')
    assert.ok(problems.some((p) => message.test(p)), `no problem matches ${message}:\n${problems.join('\n')}`)
  })
}

// The verdict of J15 is about a ledger made on a fixed day, never about the day the journey runs.
// An entry that may or may not happen, or that names the month of the run, is how a date drift got
// patched in before; neither is allowed back.
test('no entry depends on the day the journey runs', () => {
  for (const entry of expected.changes) {
    assert.ok(!entry.optional, `${entry.id} is optional: an entry either happens on the journey's ledger or is stale`)
    for (const path of [entry.path].flat()) assert.ok(!path.includes('{month}'), `${entry.id} names the month of the run`)
  }
})

// ---------------------------------------------------------------------------------------------
// A ledger of statements ("statements" in run.js) made by 0.3.0, which already has accounts: every stored fact
// has to come out as declared, and the checks that read only the upgraded ledger hold it to account.
// ---------------------------------------------------------------------------------------------

const txn = (id, over = {}) => ({
  id, statement_id: 's_oct', txn_date: '2026-10-02', amount: 400, debit_credit: 'debit', raw_description: `UPI/SHOP ${id}/1/UPI`, running_balance: 0,
  upi_meta: null, counterparty_key: `SHOP ${id}`, review_snoozed_at: null, display_name: null, user_note: null, annotation_id: `a_${id}`,
  merchant: null, category: 'Food & Dining', subcategory: 'Restaurants', tags: [], confidence: 0.95, source: 'rule', original_source: null,
  waiting_on_pair: false, guess: false, payee: `SHOP ${id}`, payee_all: `SHOP ${id}`, payee_name: null, note: null, note_is_yours: false, channel: 'UPI', transfer: null, ...over,
})
const labelOf = (t) => ({
  id: t.annotation_id, transaction_id: t.id, merchant: t.merchant, category: t.category, subcategory: t.subcategory, tags: '[]', confidence: t.confidence,
  source: t.source, original_source: null, category_id: 'cat_food', subcategory_id: 'cat_food_restaurants', reasoning: null, annotated_at: '2026-11-15 10:00:00',
})
const statement = (id, over) => ({
  id, bank_name: 'generic', statement_month: '2026-10', uploaded_at: '2026-11-15 09:00:00', period_start: '2026-10-01', period_end: '2026-10-31',
  opening_balance: 1000, closing_balance: 1500, account_id: 'acc_1', printed_start: '2026-10-01', printed_end: '2026-10-31', rows_in_file: 2, rows_added: 2,
  balance_checked: 2, balance_consistent: 2, txn_count: 2, first_payment: '2026-10-02', last_payment: '2026-10-03', payment_months: ['2026-10'],
  account_label: 'Salary account', account_ref_last4: '0000', sorted_count: 2, balance_check: { checked: 2, consistent: 2, balanced: true }, shared_with_others: 0, ...over,
})

/** A ledger as 0.3.0 leaves it after a user added statements, one overlapping the other, and named things by hand. */
function ledgerOfStatements() {
  const transactions = [
    txn('T1', { txn_date: '2026-10-02', display_name: 'Birthday dinner', payee: 'Birthday dinner' }),
    txn('T2', { txn_date: '2026-10-03', user_note: 'paid back by the office', note: 'paid back by the office', note_is_yours: true }),
    txn('T3', { statement_id: 's_nov', txn_date: '2026-11-02', counterparty_key: 'GROCER', payee: 'Weekly order', payee_all: 'Weekly order', payee_name: 'Weekly order' }),
    txn('T4', { statement_id: 's_nov', txn_date: '2026-11-03', counterparty_key: 'GROCER', payee: 'Weekly order', payee_all: 'Weekly order', payee_name: 'Weekly order' }),
  ]
  const members = transactions.slice(2, 3).map((t) => ({
    id: t.id, transaction_id: t.id, upi_meta: t.upi_meta, counterparty_key: t.counterparty_key, merchant: t.merchant, payee: t.payee, payee_all: t.payee_all,
    channel: t.channel, display_name: t.display_name, payee_name: t.payee_name, note: t.note, user_note: t.user_note, note_is_yours: t.note_is_yours,
  }))
  const facts = {
    statements: [
      statement('s_oct'),
      // The second file adds only what is new: it holds four payments, two were already there.
      statement('s_nov', {
        statement_month: '2026-11', period_start: '2026-10-20', period_end: '2026-11-30', printed_start: '2026-10-20', printed_end: '2026-11-30',
        opening_balance: 1500, closing_balance: 1900, rows_in_file: 4, rows_added: 2, first_payment: '2026-11-02', last_payment: '2026-11-03',
        payment_months: ['2026-11'], balance_checked: 4, balance_consistent: 4, balance_check: { checked: 4, consistent: 4, balanced: true },
      }),
    ],
    accounts: [{
      id: 'acc_1', account_label: 'Salary account', name: 'Salary account', bank_name: 'generic', account_ref_last4: '0000', statement_count: 2,
      first_date: '2026-10-02', last_date: '2026-11-03', balance: 1900, balance_as_of: '2026-11-30',
    }],
    transactions,
    people: [{ id: 'p1', name: 'Upgrade Friend' }],
    groups: [{ id: 'g1', name: 'Upgrade dinner', members }],
    rules: [{ id: 'r1', pattern: 'bookstore', category: 'Shopping' }],
    policies: [],
    categories: [
      { id: 'cat_food', name: 'Food & Dining', parent_id: null },
      { id: 'cat_food_restaurants', name: 'Restaurants', parent_id: 'cat_food' },
    ],
    annotationRows: transactions.map(labelOf),
    learnedRules: [{ counterparty_key: 'GROCER', direction: 'debit', category: 'Food & Dining', payee: 'Weekly order' }],
    tidyUp: { duplicates: [], orphans: [] },
    reviewQueue: [],
    reviewCounts: { unsorted: 0, guesses: 0, set_aside: 0, set_aside_unsorted: 0 },
    settings: { config: { confidence_threshold: 0.85 }, llm: {} },
    schema: {
      appliedMigrations: ['044_transfer_pairing', '045_import_layouts'],
      tableRows: { payee_names: 1, review_undo: null, accounts: 1, transfer_unpaired: 0, import_layouts: 0, month_closes: 0, month_events: 0, statement_bin: 0, change_sets: 0, change_log: 0, assistant_permissions: 0, chat_conversations: 0, chat_messages: 0, chat_checks: 0 },
      addedColumns: ['transactions.display_name', 'transactions.user_note'],
      jobAttempts: [],
      lockTriggers: [...LOCK_TRIGGERS],
    },
    snoozedAt: [],
    changeSets: [],
    statementBin: [],
    assistant: { mode: null, hasToken: false, permissions: [] },
    askAi: { settings: [], traces: 0 },
  }
  const figure = (over) => ({
    in: 2000, out: 1000, invested: 500, kept: 500, keptHeadline: 500, otherIn: 0, unsortedIn: 0, comparison: null, comparisonNote: [], whatChanged: [],
    breakdown: [{ category: 'Food & Dining', net: 900 }], breakdownExtras: [{ key: 'transfers', label: 'Transfers and cash', total: 100, count: 1, guess: 0 }],
    recurringHeader: 0, committedEachMonth: 0, recurring: [], unexplained: { count: 0, total: 0 },
    topPayees: [{ name: 'Zomato', total: 900, count: 3 }, { name: 'Rent', total: 100, count: 1 }],
    pace: { days: 31, through: 3, current: [0, 400, 1000], previous: null }, keptTrend: { '2026-10': 500, '2026-11': 500 }, ...over,
  })
  const figures = {
    months: {
      '2026-10': figure({}),
      '2026-11': figure({
        comparison: { in: 2000, out: 1000, invested: 500, kept: 500 }, whatChanged: [{ category: 'Food & Dining', delta: 0, current: 900, previous: 900 }],
        pace: { days: 30, through: 3, current: [0, 400, 1000], previous: [0, 400, 1000] },
      }),
    },
    people: [{ id: 'p1', sent: 0, received: 0, count: 0, balance: 100, balanceByGroup: { g1: 60, g2: 40 } }],
    groups: [{ id: 'g1' }, { id: 'g2' }],
  }
  const restored = { transactions: structuredClone(transactions), accounts: structuredClone(facts.accounts) }
  const copies = { paymentAccounts: Object.fromEntries(transactions.map((t) => [t.id, 'acc_1'])), upgraded: structuredClone(restored), restored }
  return { facts, figures, copies }
}

const planted030 = { ids: {}, typedMerchant: null }
const compareStatements = (before, after, file = none) => compareSnapshots(before, after, file, { planted: planted030 }).problems

test('an unchanged ledger of statements passes every check', () => {
  const before = ledgerOfStatements()
  assert.deepEqual(compareStatements(before, structuredClone(before)), [])
})

// What a user typed, and what the ledger holds about statements and dedup, may not move or go.
for (const [name, damage, message] of [
  ['a payee name changes', (a) => { a.facts.transactions[2].payee_name = 'Weekly orders' }, /transactions\[T3\]\.payee_name: "Weekly order" -> "Weekly orders"/],
  ['a payee name is lost', (a) => { a.facts.transactions[3].payee_name = null }, /transactions\[T4\]\.payee_name/],
  ['a payment name changes', (a) => { a.facts.transactions[0].display_name = 'Dinner' }, /transactions\[T1\]\.display_name/],
  ['a note is lost', (a) => { a.facts.transactions[1].user_note = null }, /transactions\[T2\]\.user_note/],
  ['a note is made up', (a) => { a.facts.transactions[0].user_note = 'injected' }, /transactions\[T1\]\.user_note/],
  ['a statement balance moves', (a) => { a.facts.statements[1].closing_balance += 1 }, /statements\[s_nov\]\.closing_balance/],
  ['an account balance moves', (a) => { a.facts.accounts[0].balance += 1 }, /accounts\[acc_1\]\.balance/],
  ['a payment that the overlap should not add is added', (a) => { a.facts.transactions.push(txn('T5', { statement_id: 's_nov', txn_date: '2026-10-02' })) }, /transactions\[T5\]: added/],
  ['a statement says it added more than it did', (a) => { a.facts.statements[1].rows_added += 1 }, /statements\[s_nov\]\.rows_added/],
  ['a statement loses its payments', (a) => { a.facts.statements[1].txn_count = 0 }, /statements\[s_nov\]\.txn_count/],
  ['an account loses its name', (a) => { a.facts.accounts[0].name = null }, /accounts\[acc_1\]\.name/],
  ['a person is lost', (a) => { a.facts.people = [] }, /people/],
  ['a group member is lost', (a) => { a.facts.groups[0].members = [] }, /groups\[g1\]/],
  ['a figure moves', (a) => { a.figures.months['2026-11'].kept += 1 }, /months\.2026-11\.kept/],
  ['a month event is written by the upgrade', (a) => { a.facts.schema.tableRows.month_events = 2 }, /2 rows in month_events after the upgrade, 0 before/],
  ['a month is closed by the upgrade', (a) => { a.facts.schema.tableRows.month_closes = 1 }, /1 rows in month_closes after the upgrade, 0 before/],
  ['a statement is in the bin after the upgrade', (a) => { a.facts.schema.tableRows.statement_bin = 1 }, /1 statements in the bin after the upgrade, 0 before/],
  ['the upgrade lists a change nobody made', (a) => { a.facts.changeSets = [{ id: 'c1' }]; a.facts.schema.tableRows.change_sets = 1 }, /the change c1 is in the list and nothing deleted it/],
  ['the upgrade starts a conversation', (a) => { a.facts.schema.tableRows.chat_conversations = 1 }, /there are 1 conversations after the upgrade/],
  ['the upgrade writes a message', (a) => { a.facts.schema.tableRows.chat_messages = 2 }, /there are 2 messages after the upgrade/],
  ['the upgrade records a model check', (a) => { a.facts.schema.tableRows.chat_checks = 1 }, /there are 1 model checks after the upgrade/],
  ['a table of Solon is missing', (a) => { a.facts.schema.tableRows.chat_messages = null }, /the chat_messages table does not exist/],
  ['the upgrade agrees to an online model', (a) => { a.facts.askAi.settings = ['chat_consent'] }, /Solon has settings after the upgrade: chat_consent/],
  ['a message holds what was sent', (a) => { a.facts.askAi.traces = 1 }, /1 messages hold a record of what was sent/],
  ['what Solon stores is not read', (a) => { delete a.facts.askAi }, /what Solon stores was not read/],
  ['the old backup is not restored', (a) => { delete a.copies.restored }, /the backup of the previous release was not restored/],
  ['the old backup restores another ledger', (a) => { a.copies.restored.transactions.pop() }, /after restoring the previous release's backup, transactions differs/],
]) {
  test(`on a ledger of statements, ${name}: the comparison fails`, () => {
    const before = ledgerOfStatements()
    const after = structuredClone(before)
    damage(after)
    const problems = compareStatements(before, after)
    assert.ok(problems.some((p) => message.test(p)), `no problem matches ${message}:\n${problems.join('\n')}`)
  })
}

// A migration the file does not declare is a difference like any other.
test('a migration that ran on the old ledger and is not declared fails with its name', () => {
  const before = ledgerOfStatements()
  const after = structuredClone(before)
  after.facts.schema.appliedMigrations.push('046_a_new_table')
  assert.ok(compareStatements(before, after).some((p) => /unexpected stored change: schema\.appliedMigrations\[046_a_new_table\]: added/.test(p)))
})

test('a migration that vanished fails too', () => {
  const before = ledgerOfStatements()
  const after = structuredClone(before)
  after.facts.schema.appliedMigrations.pop()
  assert.ok(compareStatements(before, after).some((p) => /schema\.appliedMigrations\[045_import_layouts\]: removed/.test(p)))
})

test('the list for this release is built of exact paths and a reason', () => {
  const file = JSON.parse(readFileSync(new URL('./expected-changes.json', import.meta.url), 'utf8'))
  assert.equal('sameSchema' in file, false)
  const ids = new Set()
  for (const entry of file.changes) {
    assert.ok(!ids.has(entry.id), `${entry.id} is listed twice`)
    ids.add(entry.id)
    for (const path of [entry.path].flat()) assert.ok(!path.includes('**'), `${entry.id}: "${path}" is a broad wildcard`)
    assert.ok(entry.reason && entry.kinds?.length, `${entry.id}: a reason and the kinds of change it allows are required`)
  }
})

// Money Map lists ten top payees where 0.3.0 listed eight: the ninth and tenth are declared as added,
// and nothing else about a top payee may differ.
const releaseFile = JSON.parse(readFileSync(new URL('./expected-changes.json', import.meta.url), 'utf8'))
const eight = () => Array.from({ length: 8 }, (_, i) => ({ name: `Payee ${i + 1}`, total: 900 - i * 100, count: 2 }))
const topPayeeProblems = (damage, { start = eight } = {}) => {
  const before = ledgerOfStatements()
  before.figures.months['2026-10'].topPayees = start()
  const after = structuredClone(before)
  damage(after.figures.months['2026-10'].topPayees)
  return compareSnapshots(before, after, releaseFile, { planted: { ids: { person: 'p1' }, typedMerchant: null }, ledger: 'sample' }).problems.filter((p) => /topPayees|top payee/.test(p))
}

test('a ninth and tenth top payee of a full list of eight break no rule, and still have to be listed row by row', () => {
  const problems = topPayeeProblems((rows) => rows.push({ name: 'Ninth', total: 100, count: 1 }, { name: 'Tenth', total: 100, count: 1 }))
  assert.equal(problems.length, 2, problems.join('\n'))
  assert.ok(problems.every((p) => /^unexpected derived change: months\.2026-10\.topPayees\[(Ninth|Tenth)\]: added/.test(p)), problems.join('\n'))
})

test('a payee added to a list that was not full fails the comparison', () => {
  const problems = topPayeeProblems((rows) => rows.push({ name: 'Extra', total: 1, count: 1 }), { start: () => eight().slice(0, 5) })
  assert.ok(problems.some((p) => /added to a list of 5 top payees/.test(p)), problems.join('\n'))
})

test('an eleventh top payee fails the comparison', () => {
  const problems = topPayeeProblems((rows) => rows.push(...['A', 'B', 'C'].map((name) => ({ name, total: 50, count: 1 }))))
  assert.ok(problems.some((p) => /11 top payees after/.test(p)), problems.join('\n'))
})

test('an added payee that paid more than the eighth fails the comparison', () => {
  const problems = topPayeeProblems((rows) => rows.push({ name: 'Big', total: 5000, count: 1 }))
  assert.ok(problems.some((p) => /Big added with 5000, more than the eighth top payee's 200/.test(p)), problems.join('\n'))
})

test("a top payee's amount moving by a paisa fails the comparison", () => {
  const problems = topPayeeProblems((rows) => { rows[0].total += 0.01 })
  assert.ok(problems.some((p) => /unexpected derived change: months\.2026-10\.topPayees\[Payee 1\]\.total/.test(p)), problems.join('\n'))
})

test('a top payee that vanishes, or a count that changes, fails the comparison', () => {
  assert.ok(topPayeeProblems((rows) => rows.splice(1, 1)).some((p) => /topPayees\[Payee 2\]: removed/.test(p)))
  assert.ok(topPayeeProblems((rows) => { rows[1].count = 3 }).some((p) => /topPayees\[Payee 2\]\.count/.test(p)))
})

// The checks that read only the upgraded ledger: a fact that comes through the upgrade unchanged can
// still be wrong in itself, and the list of differences is empty then. Each of these is wrong in the
// ledger before and after alike, so only the invariant can fail it.
for (const [name, damage, message] of [
  ["an account balance is not its latest statement's", (l) => { l.facts.accounts[0].balance = 1800 }, /account acc_1 shows balance 1800 as of 2026-11-30, its latest statement closes at 1900/],
  ['the accounts table holds a different number of rows than the list', (l) => { l.facts.schema.tableRows.accounts = 2 }, /the accounts table has 2 rows, the API lists 1 accounts/],
  ['a group member shows another payee name than its payment', (l) => { l.facts.groups[0].members[0].payee_name = 'Someone else' }, /group g1 member T3: payee_name is "Someone else"/],
  ['a category id names another category than the label', (l) => { l.facts.annotationRows[0].category_id = 'cat_food_restaurants' }, /payment T1 is labelled "Food & Dining" but its category id cat_food_restaurants/],
  ['a payment sits in another account than its statement', (l) => { l.copies.paymentAccounts.T2 = 'acc_9' }, /payment T2 sits in account acc_9/],
  ['a statement says its payments are in another month', (l) => { l.facts.statements[1].payment_months = ['2026-12'] }, /statement s_nov says its payments are in \["2026-12"\]/],
  ['an account holds no statement', (l) => { l.facts.accounts.push({ ...l.facts.accounts[0], id: 'acc_2' }); l.facts.schema.tableRows.accounts = 2 }, /account acc_2 holds no statement/],
  ['a learned rule shows a payee its payments are not called', (l) => { l.facts.learnedRules[0].payee = 'Another name' }, /the learned rule for GROCER shows "Another name"/],
  ['the Kept headline is not Kept', (l) => { l.figures.months['2026-10'].keptHeadline = 1 }, /2026-10: the headline says 1 kept/],
  ['the month table is missing', (l) => { l.facts.schema.tableRows.month_closes = null }, /the month_closes table does not exist/],
  ['the bin table is missing', (l) => { l.facts.schema.tableRows.statement_bin = null }, /the statement_bin table does not exist/],
  ['a lock trigger is missing', (l) => { l.facts.schema.lockTriggers = l.facts.schema.lockTriggers.filter((n) => n !== 'lock_closed_links_update') }, /the trigger lock_closed_links_update is missing/],
  ['all lock triggers are missing', (l) => { l.facts.schema.lockTriggers = [] }, /the trigger lock_closed_transactions_insert is missing/],
  ['a person balance is not the sum of its groups', (l) => { l.figures.people[0].balance = 101 }, /person p1: the balance is 101, the groups add up to 100/],
  ['a person has no groups for its balance', (l) => { l.figures.people[0].balanceByGroup = {} }, /person p1: the balance is 100, the groups add up to 0/],
  ['the pace does not end at Went out', (l) => { l.figures.months['2026-10'].pace.current = [0, 400, 999] }, /2026-10: the pace ends at 999, Went out is 1000/],
  ['the pace has a previous line without a comparison', (l) => { l.figures.months['2026-10'].pace.previous = [0, 1] }, /2026-10: the pace has a previous month's line, the month has no comparison/],
  ['the pace has no previous line with a comparison', (l) => { l.figures.months['2026-11'].pace.previous = null }, /2026-11: the pace has no previous month's line, the month has a comparison/],
  ['the previous line ends elsewhere', (l) => { l.figures.months['2026-11'].pace.previous = [0, 400, 1001] }, /2026-11: the previous line ends at 1001/],
  ['the pace gets the month length wrong', (l) => { l.figures.months['2026-11'].pace.days = 28 }, /2026-11: the pace says the month has 28 days, it has 30/],
  ['the pace runs through another day than its values', (l) => { l.figures.months['2026-10'].pace.through = 4 }, /2026-10: the pace runs through day 4 but has 3 values/],
  ['the pace falls on a day', (l) => { l.figures.months['2026-10'].pace.current = [0, 1200, 1000] }, /2026-10: the pace falls from one day to the next/],
  ['the kept trend disagrees with the verdict', (l) => { l.figures.months['2026-11'].keptTrend['2026-11'] = 499 }, /2026-11: the kept trend says 499 for 2026-11, Kept is 500/],
  ["the kept trend's row for another month is off", (l) => { l.figures.months['2026-11'].keptTrend['2026-10'] += 1 }, /2026-11: the kept trend says 501 for 2026-10, Kept is 500/],
  ['the kept trend has a row too many', (l) => { l.figures.months['2026-11'].keptTrend['2026-12'] = 5 }, /the kept trend has a row for 2026-12, which is not a month/],
  ['the kept trend has no row for a month', (l) => { delete l.figures.months['2026-11'].keptTrend['2026-10'] }, /2026-11: the kept trend has no row for 2026-10/],
  ['a balance is made of a group that does not exist', (l) => { l.figures.people[0].balanceByGroup = { nope: 100 } }, /person p1: the balance is made of nope, which is not a group/],
  ['a balance is split across a group that does not exist', (l) => { l.figures.people[0].balanceByGroup = { g1: 60, nope: 40 } }, /made of nope, which is not a group/],
]) {
  test(`${name} in the ledger before and after: the comparison fails`, () => {
    const before = ledgerOfStatements()
    damage(before)
    const after = structuredClone(before)
    const problems = compareStatements(before, after)
    assert.ok(problems.some((p) => message.test(p)), `no problem matches ${message}:\n${problems.join('\n')}`)
  })
}

// What this release adds to each row and to the rows under the categories.
const declared = (before, after) =>
  compareSnapshots(before, after, releaseFile, { planted: { ids: { person: 'p1' }, typedMerchant: null }, ledger: 'sample' }).problems

test('a row the list does not name that turns into a best guess fails the comparison', () => {
  const before = ledgerOfStatements()
  const after = structuredClone(before)
  delete before.facts.transactions[0].guess
  Object.assign(after.facts.transactions[0], { guess: true })
  assert.ok(declared(before, after).some((p) => /unexpected stored change: transactions\[T1\]\.guess: added true/.test(p)))
})

test('a best guess part under the categories that is not the declared one fails the comparison', () => {
  const before = ledgerOfStatements()
  const after = structuredClone(before)
  delete before.figures.months['2026-10'].breakdownExtras[0].guess
  after.figures.months['2026-10'].breakdownExtras[0].guess = 1
  assert.ok(declared(before, after).some((p) => /unexpected derived change: months\.2026-10\.breakdownExtras\[0\]\.guess: added 1/.test(p)))
})

for (const [name, damage, message] of [
  ['a row under the categories loses its best guess part', (a) => { delete a.figures.months['2026-10'].breakdownExtras[0].guess }, /the row "Transfers and cash" of where it went has undefined/],
  ['where it went changes its order', (a) => { a.figures.months['2026-10'].breakdown.reverse() }, /the rows of breakdown are in another order/],
  ["a payment's tags change their order", (a) => { a.facts.transactions[0].tags.reverse() }, /payment T1's tags are in another order/],
]) {
  test(`on the new shape, ${name}: the comparison fails`, () => {
    const before = ledgerOfStatements()
    before.figures.months['2026-10'].breakdown.push({ category: 'Shopping', net: 100 })
    before.facts.transactions[0].tags = ['gift', 'work']
    const after = structuredClone(before)
    damage(after)
    const problems = compareStatements(before, after)
    assert.ok(problems.some((p) => message.test(p)), `no problem matches ${message}:\n${problems.join('\n')}`)
  })
}

test('a payee the bank line names may join a short list of top payees only as what its lines add up to', () => {
  const before = ledgerOfStatements()
  before.facts.transactions.push(txn('T9', { raw_description: 'POS/EXAMPLE BOOKSTORE', counterparty_key: null, amount: 250 }))
  const after = structuredClone(before)
  after.figures.months['2026-10'].topPayees.push({ name: 'EXAMPLE BOOKSTORE', total: 250, count: 1 })
  assert.ok(!compareStatements(before, after).some((p) => /top payees/.test(p)))
  after.figures.months['2026-10'].topPayees.at(-1).total = 260
  assert.ok(compareStatements(before, after).some((p) => /EXAMPLE BOOKSTORE added to a list of 2 top payees/.test(p)))
})

for (const [name, damage, message] of [
  ['a label a person gave is called a guess', (l) => { l.facts.transactions[0].guess = true }, /payment T1 says guess true, its label says false/],
  ['a machine label below the bar is not called a guess', (l) => { Object.assign(l.facts.transactions[0], { confidence: 0.4 }); Object.assign(l.facts.annotationRows[0], { confidence: 0.4 }) }, /payment T1 says guess false, its label says true/],
  ['a row says nothing about being a guess', (l) => { delete l.facts.transactions[1].guess }, /payment T2 says guess undefined/],
]) {
  test(`${name}: the comparison fails`, () => {
    const before = ledgerOfStatements()
    damage(before)
    const problems = compareStatements(before, structuredClone(before))
    assert.ok(problems.some((p) => message.test(p)), `no problem matches ${message}:\n${problems.join('\n')}`)
  })
}

// ---------------------------------------------------------------------------------------------
// A ledger with a closed month ("closed" in run.js): October was closed on the old release. After the
// upgrade it has to be closed, locked, and have the figures it was closed with.
// ---------------------------------------------------------------------------------------------

const OCT = '2026-10'
const REFUSED = 'month_closed'

/** What the app says changed in a month that was closed before a close kept that: nothing. */
const NO_CHANGES = { available: false, since: null, commitments: [], paid_twice: [], fees: { total: 0, items: [] } }

function ledgerWithAClosedMonth() {
  const ledger = ledgerOfStatements()
  const october = ledger.figures.months[OCT]
  const summary = {
    version: 1, month: OCT, checklist: { month_over: { done: true, days_left: 0 } }, learned: { count: 0, names: [] },
    figures: {
      verdict: { money_in: october.in, money_out: october.out, invested: october.invested, kept: october.kept },
      categories: structuredClone(october.breakdown), breakdown: { total: october.out, extras: structuredClone(october.breakdownExtras) },
    },
  }
  Object.assign(ledger.facts.schema.tableRows, { month_closes: 1, month_events: 3 })
  Object.assign(ledger.facts, {
    closedMonths: [{ id: OCT, closed_at: '2026-11-15 10:00:00', summary }],
    monthEvents: ['close', 'reopen', 'close'].map((event, i) => ({ id: String(i + 1), month: OCT, event, at: '2026-11-15 10:00:00' })),
    lock: { [OCT]: { 'payment amount': REFUSED, 'label category': REFUSED, 'transaction_links delete': REFUSED, 'group member kind': REFUSED, 'allowed: payment name': 'written', 'allowed: open month': 'written' } },
  })
  ledger.copies.closedMonths = { [OCT]: { state: 'closed', summary: structuredClone(summary), changes: structuredClone(NO_CHANGES), answers: { relabel: REFUSED, 'delete statement': REFUSED } } }
  return ledger
}

test('a closed month that comes through the upgrade whole passes every check', () => {
  const before = ledgerWithAClosedMonth()
  assert.deepEqual(compareStatements(before, structuredClone(before)), [])
})

/** Every difference is declared, so only what an upgrade may never do to a closed month can fail. */
const anythingGoes = { ...none, changes: ['stored', 'derived'].map((scope) => ({ id: `any-${scope}`, scope, path: '**', optional: true, reason: 'Everything is declared.' })) }

for (const [name, damage, message] of [
  // Closed.
  ['the month is no longer closed', (a) => { a.facts.closedMonths = []; a.facts.schema.tableRows.month_closes = 0 }, /2026-10 was closed before the upgrade and is not after it/],
  ['the app says the month is open', (a) => { a.copies.closedMonths = {} }, /2026-10 was closed before the upgrade and the app no longer says so/],
  ['the day it was closed moves', (a) => { a.facts.closedMonths[0].closed_at = '2026-12-01 10:00:00' }, /2026-10 was closed at 2026-11-15 10:00:00, the upgraded ledger says 2026-12-01/],
  ['the reopening is dropped from its history', (a) => { a.facts.monthEvents.splice(1, 1) }, /2026-10: its history of closing and reopening changed/],
  ['the upgrade closes another month', (a) => { a.facts.schema.tableRows.month_closes = 2 }, /2 rows in month_closes after the upgrade, 1 before/],
  ['the upgrade writes a month event', (a) => { a.facts.schema.tableRows.month_events = 4 }, /4 rows in month_events after the upgrade, 3 before/],
  // Locked.
  ['the app accepts a new label', (a) => { a.copies.closedMonths[OCT].answers.relabel = 'accepted' }, /the app answered "accepted" to: relabel/],
  ['a statement of the month can be deleted', (a) => { a.copies.closedMonths[OCT].answers['delete statement'] = 'accepted' }, /the app answered "accepted" to: delete statement/],
  ['the app refuses for another reason', (a) => { a.copies.closedMonths[OCT].answers.relabel = 'conflict' }, /the app answered "conflict" to: relabel/],
  ['a trigger is there by name and lets a payment change', (a) => { a.facts.lock[OCT]['payment amount'] = 'written' }, /the database answered "written" to: payment amount/],
  ['the ledger has no pair to try the lock on', (a) => { a.facts.lock[OCT]['transaction_links delete'] = 'no row' }, /the database answered "no row" to: transaction_links delete/],
  ['the lock covers the open months too', (a) => { a.facts.lock[OCT]['allowed: open month'] = REFUSED }, /the database answered "month_closed" to: allowed: open month \(expected "written"\)/],
  ['a lock trigger is missing', (a) => { a.facts.schema.lockTriggers.pop() }, /the trigger lock_closed_transactions_update is missing/],
  ['no write was tried in the database', (a) => { a.facts.lock = {} }, /no write to the closed month was tried in the database/],
  ['no change was tried in the app', (a) => { a.copies.closedMonths[OCT].answers = {} }, /no change to the closed month was tried in the app/],
  // The same figures.
  ['Kept moves by a paisa', (a) => { a.figures.months[OCT].kept += 0.01 }, /2026-10 is closed, but kept is 500\.01 after the upgrade and 500 before the upgrade/],
  ['Came in moves', (a) => { a.figures.months[OCT].in += 1 }, /but in is 2001 after the upgrade and 2000 before/],
  ['Went out moves', (a) => { a.figures.months[OCT].out -= 1 }, /but out is 999 after the upgrade and 1000 before/],
  ['Invested moves', (a) => { a.figures.months[OCT].invested = 0 }, /but invested is 0 after the upgrade and 500 before/],
  ['a category moves', (a) => { a.figures.months[OCT].breakdown[0].net = 800 }, /but category Food & Dining is 800 after the upgrade and 900 before/],
  ['a category appears', (a) => { a.figures.months[OCT].breakdown.push({ category: 'Travel', net: 5 }) }, /but category Travel is 5 after the upgrade and undefined before/],
  ['a line under the categories is lost', (a) => { a.figures.months[OCT].breakdownExtras = [] }, /but line Transfers and cash is undefined after the upgrade and 100 before/],
  ['the month has no figures any more', (a) => { delete a.figures.months[OCT] }, /2026-10 is closed and has no figures after the upgrade/],
  ['the saved summary is rewritten', (a) => { a.facts.closedMonths[0].summary.figures.verdict.kept = 400 }, /2026-10: the summary saved when it was closed changed in the upgrade/],
  ['the app shows another summary', (a) => { a.copies.closedMonths[OCT].summary.figures.verdict.kept = 400 }, /2026-10: the app shows another summary than the one saved/],
  // What changed in a month is kept at its close (summary.changes): the upgrade never writes it
  // into an older summary, and never works it out for a month that closed without it.
  ['the upgrade adds the changes to a saved summary', (a) => { a.facts.closedMonths[0].summary.changes = { ...NO_CHANGES, available: true } }, /2026-10: the summary saved when it was closed changed in the upgrade/],
  ['the app works out changes for a month closed without them', (a) => { a.copies.closedMonths[OCT].changes = { ...NO_CHANGES, available: true } }, /2026-10: the app says something else changed than its saved summary does/],
  ['the changes of a closed month cannot be asked for', (a) => { a.copies.closedMonths[OCT].changes = null }, /2026-10: the app says something else changed than its saved summary does/],
]) {
  test(`with a closed month, ${name}: the comparison fails, whatever the release declares`, () => {
    const before = ledgerWithAClosedMonth()
    const after = structuredClone(before)
    damage(after)
    const problems = compareStatements(before, after, anythingGoes)
    assert.ok(problems.some((p) => message.test(p)), `no problem matches ${message}:\n${problems.join('\n')}`)
  })
}

test('a closed month that kept its changes shows exactly those after an upgrade', () => {
  const before = ledgerWithAClosedMonth()
  const changes = { ...NO_CHANGES, available: true, fees: { total: 5, items: [{ id: 'T1', date: '2026-10-02', amount: 5, description: 'SMS CHARGES' }] } }
  before.facts.closedMonths[0].summary.changes = changes
  before.copies.closedMonths[OCT].summary.changes = changes
  before.copies.closedMonths[OCT].changes = structuredClone(changes)
  assert.deepEqual(compareStatements(before, structuredClone(before)), [])
  const after = structuredClone(before)
  after.copies.closedMonths[OCT].changes = structuredClone(NO_CHANGES)
  assert.ok(compareStatements(before, after).some((p) => /something else changed than its saved summary/.test(p)))
})

test('live figures that disagree with the saved summary before and after the upgrade fail the comparison', () => {
  const before = ledgerWithAClosedMonth()
  Object.assign(before.figures.months[OCT], { in: 2100, kept: 600, keptHeadline: 600 })
  const problems = compareStatements(before, structuredClone(before))
  assert.ok(problems.some((p) => /kept is 600 after the upgrade and 500 in the summary saved when it was closed/.test(p)), problems.join('\n'))
})

test('an entry may describe several ledgers, and is not looked for on another', () => {
  const before = ledgerOfStatements()
  const after = structuredClone(before)
  after.facts.rules = []
  const file = { ...none, changes: [{ id: 'rules-gone', scope: 'stored', path: 'rules[r1]', kinds: ['removed'], ledger: ['statements', 'sample'], reason: 'For the test.' }] }
  const problems = (ledger, now) => compareSnapshots(before, now, file, { planted: planted030, ledger }).problems
  assert.deepEqual(problems('sample', after), [])
  assert.deepEqual(problems('closed', before), [])
  assert.ok(problems('closed', after).some((p) => /unexpected stored change: rules\[r1\]: removed/.test(p)))
})

// ---------------------------------------------------------------------------------------------
// A ledger with a deleted statement ("bin" in run.js), made by a release that has the statement bin.
// The upgrade starts the list of changes from the bin, and the delete can be undone from it.
// ---------------------------------------------------------------------------------------------

const DELETED_AT = '2026-11-15 10:00:00'
const listed = { id: 'bin_s_gone', summary: 'Deleted SBI savings (Oct 2026), 2 transactions', status: 'applied', can_undo: true, undo_until: '2026-12-15 10:00:00' }

const ONCE = { counterparty_key: 'ONCE', direction: 'debit', category: 'Food & Dining', payee: 'ONCE', total: 1 }

/** The ledger as the old release leaves it after the delete, and the same ledger upgraded, the delete then undone. */
function ledgerWithABin() {
  const before = ledgerOfStatements()
  const whole = {
    transactions: [txn('G1'), txn('G2')], accounts: [{ id: 'acc_gone' }],
    feedbackStats: [{ source: 'llm', category: 'Shopping', confirmed: 1, refined: 0, corrected: 0, updated_at: DELETED_AT }],
    matchingVectors: 2, learnedRules: structuredClone(before.facts.learnedRules), reviewCounts: { unsorted: 2, guesses: 0 },
  }
  Object.assign(before.facts.schema.tableRows, { statement_bin: 1, change_sets: null, change_log: null, review_undo: 2, assistant_permissions: null, chat_conversations: null, chat_messages: null, chat_checks: null })
  before.facts.statementBin = [{ id: 's_gone', account_label: 'SBI savings', span: 'Oct 2026', payments: 2, deleted_at: DELETED_AT, contents: 'abc' }]
  before.copies.beforeDelete = structuredClone(whole)
  const after = structuredClone(before)
  delete after.copies.beforeDelete
  after.facts.schema.appliedMigrations.push('048_change_sets', '049_drop_review_undo', '050_proposals', '051_no_teach', '054_chat', '055_chat_checks')
  Object.assign(after.facts.schema.tableRows, { change_sets: 1, change_log: 0, review_undo: null, assistant_permissions: 0, chat_conversations: 0, chat_messages: 0, chat_checks: 0 })
  after.facts.schema.addedColumns.push('annotations.no_teach', 'change_sets.conversation_id', 'change_sets.decided_by', 'change_sets.consequence', 'change_sets.result_json', 'change_sets.error', 'chat_messages.trace_json')
  for (const label of after.facts.annotationRows) label.no_teach = 0
  // Payees answered fewer than three times are remembered now, and Check counts by month.
  after.facts.learnedRules.push(structuredClone(ONCE))
  after.facts.reviewCounts.months = {}
  after.facts.changeSets = [{
    id: 'bin_s_gone', action: 'delete_statement', input_json: '{"statement_id":"s_gone"}', summary: listed.summary, actor: 'ui', status: 'applied',
    transactions: 2, created_at: DELETED_AT, decided_at: DELETED_AT, reverted_at: null, expires_at: null, remember_json: null, forgotten: 0,
    conversation_id: null, decided_by: null, consequence: null, result_json: null, error: null,
  }]
  after.copies.binUndo = { listed: [{ ...listed }], answer: { restored: 2, already_there: 0, groups_missing: 0, left: [] }, ledger: structuredClone(whole) }
  Object.assign(after.copies.binUndo.ledger, { learnedRules: [...whole.learnedRules, structuredClone(ONCE)], reviewCounts: { ...whole.reviewCounts, months: { '2026-10': 2 } } })
  return { before, after }
}

const compareBin = (before, after) =>
  compareSnapshots(before, after, releaseFile, { planted: { ids: { binned: 's_gone' }, typedMerchant: null }, ledger: 'bin' }).problems

test('a ledger with a deleted statement, upgraded as this release declares, passes', () => {
  const { before, after } = ledgerWithABin()
  assert.deepEqual(compareBin(before, after), [])
})

const change = (a) => a.facts.changeSets[0]
const shown = (a) => a.copies.binUndo.listed[0]
for (const [name, damage, message] of [
  ['the deleted statement gets no change', (a) => { a.facts.changeSets = []; a.facts.schema.tableRows.change_sets = 0 }, /the change bin_s_gone is not in the list after the upgrade/],
  ['the change says something else', (a) => { change(a).summary = 'Deleted SBI savings, Oct 2026 (2 transactions)' }, /bin_s_gone: summary is/],
  ['the change names another action', (a) => { change(a).action = 'add_note' }, /bin_s_gone: action is "add_note"/],
  ['the change names another statement', (a) => { change(a).input_json = '{"statement_id":"s_oct"}' }, /bin_s_gone: input_json is/],
  ['the change counts other transactions', (a) => { change(a).transactions = 0 }, /bin_s_gone: transactions is 0, not 2/],
  ['the change is dated at the upgrade', (a) => { change(a).decided_at = '2026-12-01 09:00:00' }, /bin_s_gone: decided_at is/],
  ['the change is not applied', (a) => { change(a).status = 'pending' }, /bin_s_gone: status is "pending"/],
  ['the change is not the person\'s', (a) => { change(a).actor = 'mcp' }, /bin_s_gone: actor is "mcp"/],
  ['a second change is invented', (a) => { a.facts.changeSets.push({ ...change(a), id: 'bin_other' }) }, /the change bin_other is in the list and nothing deleted it/],
  ['the upgrade turns access on', (a) => { a.facts.assistant.mode = 'change' }, /access for assistants is change after the upgrade/],
  ['the upgrade makes a token', (a) => { a.facts.assistant.hasToken = true }, /there is a token for assistants/],
  ['the upgrade allows a kind of change', (a) => { a.facts.assistant.permissions.push(['add_note', 'mcp']); a.facts.schema.tableRows.assistant_permissions = 1 }, /1 kinds of change are always allowed/],
  ['a change waits after the upgrade', (a) => { a.facts.changeSets.push({ ...change(a), id: 'w1', status: 'pending' }) }, /the change w1 waits for approval/],
  ['a label stops teaching', (a) => { a.facts.annotationRows[0].no_teach = 1 }, /has no_teach 1 after the upgrade/],
  ['the upgrade records changed rows', (a) => { a.facts.schema.tableRows.change_log = 3 }, /3 rows in change_log after the upgrade/],
  ['the list of changes table is missing', (a) => { a.facts.schema.tableRows.change_sets = null }, /the change_sets table does not exist/],
  ['the record of rows table is missing', (a) => { a.facts.schema.tableRows.change_log = null }, /the change_log table does not exist/],
  ["Check's undo table stays", (a) => { a.facts.schema.tableRows.review_undo = 2 }, /the review_undo table is still there/],
  ['migration 048 does not run', (a) => { a.facts.schema.appliedMigrations = a.facts.schema.appliedMigrations.filter((m) => !m.startsWith('048')) }, /"stored-migration-048" \(stored\) did not happen/],
  ['migration 049 does not run', (a) => { a.facts.schema.appliedMigrations = a.facts.schema.appliedMigrations.filter((m) => !m.startsWith('049')) }, /"stored-migration-049" \(stored\) did not happen/],
  ['the upgrade empties the bin', (a) => { a.facts.statementBin = []; a.facts.schema.tableRows.statement_bin = 0 }, /0 statements in the bin after the upgrade, 1 before/],
  ['the upgrade rewrites what the bin holds', (a) => { a.facts.statementBin[0].contents = 'abd' }, /what the statement bin holds changed/],
  ['the delete is not tried', (a) => { delete a.copies.binUndo }, /was not tried from the list of changes/],
  ['the app does not list the delete', (a) => { a.copies.binUndo.listed = [] }, /is not in the list of changes the app shows/],
  ['the delete cannot be undone', (a) => { shown(a).can_undo = false }, /can_undo is false/],
  ['the delete can be undone for longer than the bin keeps it', (a) => { shown(a).undo_until = '2027-11-15 10:00:00' }, /can be undone until 2027-11-15/],
  ['the undo brings back fewer transactions', (a) => { a.copies.binUndo.answer.restored = 1 }, /2 transactions were deleted/],
  ['the undo leaves a transaction behind', (a) => { a.copies.binUndo.answer.left = [{ name: 'x' }] }, /undoing the delete of SBI savings answered/],
  ['the undo gets no answer', (a) => { a.copies.binUndo.answer = null }, /undoing the delete of SBI savings answered/],
  ['a label does not come back', (a) => { a.copies.binUndo.ledger.transactions[0].category = null }, /after undoing the delete, transactions\[G1\]\.category/],
  ['a transaction does not come back', (a) => { a.copies.binUndo.ledger.transactions.pop() }, /after undoing the delete, transactions\[G2\]/],
  ['the account does not come back', (a) => { a.copies.binUndo.ledger.accounts = [] }, /after undoing the delete, accounts\[acc_gone\]/],
  ['the app lists a second change', (a) => { a.copies.binUndo.listed.push({ ...listed, id: 'chg_other' }) }, /2 changes in the list the app shows, 1 expected/],
  ['the undo leaves what was learned changed', (a) => { a.copies.binUndo.ledger.feedbackStats[0].confirmed = 2 }, /after undoing the delete, feedbackStats/],
  ['the undo makes up a payee with enough answers', (a) => { a.copies.binUndo.ledger.learnedRules.at(-1).total = 3 }, /after undoing the delete, learnedRules\[ONCE\]/],
  ['the undo forgets a payee', (a) => { a.copies.binUndo.ledger.learnedRules.shift() }, /after undoing the delete, learnedRules\[GROCER\]/],
  ['the undo changes what waits in Check', (a) => { a.copies.binUndo.ledger.reviewCounts.unsorted = 1 }, /after undoing the delete, reviewCounts\.unsorted/],
  ['Check by month does not add up', (a) => { a.facts.reviewCounts.months = { '2026-11': 1 } }, /Check counts 1 by month and 0 in all/],
  ['the undo loses a matching vector', (a) => { a.copies.binUndo.ledger.matchingVectors = 1 }, /after undoing the delete, matchingVectors/],
]) {
  test(`with a deleted statement, ${name}: the comparison fails`, () => {
    const { before, after } = ledgerWithABin()
    damage(after)
    const problems = compareBin(before, after)
    assert.ok(problems.some((p) => message.test(p)), `no problem matches ${message}:\n${problems.join('\n')}`)
  })
}
