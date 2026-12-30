// What a list of changed paths cannot say about an upgrade. expected-changes.json
// says WHERE a value may change; each check here says what the new value must be
// in relation to the old one, so a change that happens in an allowed place but
// is wrong (a payee renamed to something else, an id pointing at the wrong
// category, a panel emptied) still fails.
//
// Every check takes the two snapshots (see run.js: `facts` and `figures`, with
// each payment's upi_meta already parsed by compare.js) and returns the problems
// it finds, as sentences.

import { isDeepStrictEqual } from 'node:util'
import { expectedAccounts, lastFour } from './accounts-oracle.js'
import { diff } from './diff.js'

const cents = (n) => Math.round(n * 100) / 100
const sum = (rows, pick) => cents(rows.reduce((total, row) => total + pick(row), 0))
const isSample = (id) => id.startsWith('demo_')

/** Migration 036 only ever writes the id of the category or subcategory the label names. */
function categoryIdsNameTheirLabel(before, after) {
  const problems = []
  const categories = new Map(after.facts.categories.map((c) => [c.id, c]))
  const payments = new Map(after.facts.transactions.map((t) => [t.id, t]))
  for (const row of after.facts.annotationRows) {
    const payment = payments.get(row.transaction_id)
    if (!payment) {
      problems.push(`an annotation belongs to payment ${row.transaction_id}, which is not in the ledger`)
      continue
    }
    const category = row.category_id === null ? null : categories.get(row.category_id)
    if (row.category_id !== null && (!category || category.parent_id !== null || category.name !== payment.category)) {
      problems.push(`payment ${payment.id} is labelled "${payment.category}" but its category id ${row.category_id} names "${category?.name}"`)
    }
    const sub = row.subcategory_id === null ? null : categories.get(row.subcategory_id)
    if (row.subcategory_id !== null && (!sub || sub.name !== payment.subcategory || sub.parent_id !== row.category_id)) {
      problems.push(
        `payment ${payment.id} is labelled "${payment.category} / ${payment.subcategory}" but its subcategory id ${row.subcategory_id} names "${sub?.name}"`,
      )
    }
  }
  return problems
}

/**
 * A payment's upi_meta may only gain keys (the bank and the shape the parser
 * recognised) and, for sample data, replace the hand-written note. Key by key
 * this is what the expected changes say; what is left is a meta that vanishes.
 */
function upiMetaOnlyLosesSampleNotes(before, after) {
  const problems = []
  const wasEmpty = (meta) => meta === null || meta === undefined
  const check = (label, id, was, now) => {
    if (wasEmpty(was) || !wasEmpty(now)) return
    const lost = Object.keys(was).filter((key) => key !== 'note')
    if (!isSample(id) || lost.length > 0) problems.push(`${label} ${id} lost its upi_meta (${JSON.stringify(was)})`)
  }
  const now = new Map(after.facts.transactions.map((t) => [t.id, t]))
  for (const t of before.facts.transactions) if (now.has(t.id)) check('payment', t.id, t.upi_meta, now.get(t.id).upi_meta)
  for (const g of before.facts.groups) {
    const kept = after.facts.groups.find((x) => x.id === g.id)
    for (const m of g.members) {
      const member = kept?.members.find((x) => x.id === m.id)
      if (member) check(`group ${g.id} member`, m.id, m.upi_meta, member.upi_meta)
    }
  }
  return problems
}

/**
 * Money Map lists ten top payees where 0.3.0 listed eight. A payee may be added to a month's list only
 * when the old list was full (exactly eight rows), the new one holds at most ten, and the added payee
 * paid no more than the old list's eighth row: it is a ninth or tenth place, not a payee that should
 * have ranked higher.
 *
 * A shorter list grows one other way: 0.3.0 listed only UPI payees and merchants, and a payee the bank
 * line names is listed now. Such a row must be exactly the month's payments without a UPI payee whose
 * line says that name.
 */
function topPayeesOnlyGrowAtTheTail(before, after) {
  const problems = []
  for (const [month, now] of Object.entries(after.figures.months)) {
    const was = before.figures.months[month]?.topPayees
    if (!was) continue
    const known = new Set(was.map((p) => p.name))
    const added = now.topPayees.filter((p) => !known.has(p.name))
    if (added.length === 0) continue
    if (was.length < 8 && added.every((p) => isItsBankLines(after, month, p))) continue
    if (was.length !== 8) problems.push(`${month}: ${added.map((p) => p.name).join(', ')} added to a list of ${was.length} top payees (only a list of 8 grows)`)
    if (now.topPayees.length > 10) problems.push(`${month}: ${now.topPayees.length} top payees after, at most 10 allowed`)
    const eighth = was.at(7)?.total
    for (const p of added) {
      if (eighth !== undefined && p.total > eighth) problems.push(`${month}: ${p.name} added with ${p.total}, more than the eighth top payee's ${eighth}`)
    }
  }
  return problems
}

/** Whether a top payee row is the month's payments without a UPI payee whose bank line says its name. */
function isItsBankLines(after, month, payee) {
  const words = (text) => ` ${text.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim()} `
  const lines = (after.facts.transactions ?? []).filter((t) => t.debit_credit === 'debit' && !t.counterparty_key
    && t.txn_date.startsWith(month) && words(t.raw_description).includes(words(payee.name)))
  return lines.length === payee.count && sum(lines, (t) => t.amount) === cents(payee.total)
}

/** Unsorted only widened (a payment with no label now counts), so it cannot shrink. */
function unsortedOnlyGrows(before, after) {
  const problems = []
  for (const [month, now] of Object.entries(after.figures.months)) {
    const was = before.figures.months[month]?.unexplained
    if (!was) continue
    if (now.unexplained.count < was.count) problems.push(`${month}: ${now.unexplained.count} unsorted payments after, ${was.count} before`)
    if (now.unexplained.total < was.total) problems.push(`${month}: ${now.unexplained.total} unsorted after, ${was.total} before`)
  }
  return problems
}

/**
 * Money in that is not sorted yet used to be counted in with refunds and paybacks. Now it has its own
 * figure, and the refunds and paybacks figure falls by exactly that much, in every month: nothing is
 * lost from In, and nothing else moves out of it.
 */
function unsortedMoneyInLeavesRefundsAndPaybacks(before, after) {
  const problems = []
  for (const [month, now] of Object.entries(after.figures.months)) {
    const was = before.figures.months[month]
    if (!was) continue
    if (!(now.unsortedIn >= 0)) problems.push(`${month}: ${now.unsortedIn} of money in is not sorted yet`)
    else if (cents(was.otherIn - now.otherIn) !== cents(now.unsortedIn)) {
      problems.push(`${month}: refunds and paybacks went from ${was.otherIn} to ${now.otherIn} but ${now.unsortedIn} is not sorted yet`)
    }
  }
  return problems
}

/** The headline, the recurring total and the breakdown must agree with the figures beside them. */
function figuresAgreeWithEachOther(before, after) {
  const problems = []
  for (const [month, m] of Object.entries(after.figures.months)) {
    if (m.keptHeadline !== m.kept) problems.push(`${month}: the headline says ${m.keptHeadline} kept, the Kept figure is ${m.kept}`)
    if (m.committedEachMonth !== m.recurringHeader) {
      problems.push(`${month}: "spoken for each month" is ${m.committedEachMonth}, the Money Map recurring header is ${m.recurringHeader}`)
    }
    const rows = sum(m.breakdown, (r) => r.net) + sum(m.breakdownExtras ?? [], (r) => r.total)
    if (cents(rows) !== cents(m.out)) problems.push(`${month}: where it went adds up to ${cents(rows)}, Out is ${m.out}`)
  }
  return problems
}

/**
 * A month either shows a comparison or says why it does not, and what it shows is one set of figures:
 * every delta is this month's figure minus the previous month's to the paisa, the four tiles are
 * measured from the same accounts and days (Kept is In minus Out minus Invested on both sides, so a
 * base that differed from the figure shown on any tile would break it), and a month with no
 * comparison lists nothing under What changed. Only the first month of a ledger has no comparison
 * and nothing to say about it.
 */
function comparisonsAreHonest(before, after) {
  const problems = []
  const months = Object.keys(after.figures.months).sort()
  for (const [month, m] of Object.entries(after.figures.months)) {
    const note = m.comparisonNote ?? []
    if (m.comparison === null) {
      if (month !== months[0] && note.length === 0) problems.push(`${month}: no comparison and no reason given`)
      if (m.whatChanged.length > 0) problems.push(`${month}: no comparison, yet What changed lists ${m.whatChanged.length} rows`)
      continue
    }
    if (note.length > 0) problems.push(`${month}: a comparison is shown and also a reason for having none (${note.join('; ')})`)
    const was = m.comparison
    if (cents(m.kept - (m.in - m.out - m.invested)) !== 0) problems.push(`${month}: Kept ${m.kept} is not In - Out - Invested`)
    if (cents(was.kept - (was.in - was.out - was.invested)) !== 0) {
      problems.push(`${month}: the previous month's Kept ${was.kept} is not its In - Out - Invested (the tiles are not measured from one set of payments)`)
    }
    for (const row of m.whatChanged) {
      if (cents(row.delta) !== cents(row.current - row.previous)) {
        problems.push(`${month}: ${row.category} moved by ${row.delta}, but ${row.current} less ${row.previous} is ${cents(row.current - row.previous)}`)
      }
    }
  }
  return problems
}

/** Teach Me holds every payment with no category, so each one it newly holds had none. */
function queueOnlyGainsUnsortedPayments(before, after) {
  const unsorted = new Set(
    before.facts.transactions.filter((t) => t.annotation_id === null || t.category === null || t.category === 'Uncategorized').map((t) => t.id),
  )
  const held = new Set(before.facts.reviewQueue)
  return after.facts.reviewQueue
    .filter((id) => !held.has(id) && !unsorted.has(id))
    .map((id) => `Teach Me newly holds payment ${id}, which already had a category`)
}

// Sources of a label a machine made and a person has not vouched for. Below the
// confidence bar such a label is a guess Teach Me asks about. This is written out
// here on purpose, apart from the app's own list (pipeline/sources.py), so the
// journey counts "sorted" without trusting the code it checks.
const MACHINE_SOURCES = new Set(['llm', 'rag_prompted', 'rag_direct', 'learned_rule', 'policy', 'rule', 'model'])
const UNSORTED_CATEGORY = 'Uncategorized'

/** A payment is sorted when it has a real category and is not a machine guess below the bar. */
function isSorted(t, bar) {
  if (t.annotation_id === null || t.category === null || t.category === UNSORTED_CATEGORY) return false
  return !(MACHINE_SOURCES.has(t.source) && t.confidence < bar)
}

/**
 * A row says it is a best guess exactly when it has a real category, a machine chose it below
 * the confidence bar, and nobody has checked it.
 */
function guessFollowsTheLabel(before, after) {
  const bar = after.facts.settings.config.confidence_threshold
  return after.facts.transactions.flatMap((t) => {
    const real = t.annotation_id !== null && t.category !== null && t.category !== UNSORTED_CATEGORY
    const want = real && !isSorted(t, bar)
    return t.guess === want ? [] : [`payment ${t.id} says guess ${JSON.stringify(t.guess)}, its label says ${want}`]
  })
}

/**
 * A statement's sorted count is what Teach Me is not waiting on, counted from the
 * payments themselves. The count it replaces was every labelled payment, and sorted
 * can only be fewer.
 */
function sortedCountsFollowTeachMe(before, after) {
  const problems = []
  const bar = after.facts.settings.config.confidence_threshold
  const labelled = new Map()
  for (const t of before.facts.transactions) if (t.annotation_id !== null) labelled.set(t.statement_id, (labelled.get(t.statement_id) ?? 0) + 1)
  const wasLabelled = new Map(before.facts.statements.map((s) => [s.id, s.annotated_count]))
  for (const s of after.facts.statements) {
    const mine = after.facts.transactions.filter((t) => t.statement_id === s.id)
    const sorted = mine.filter((t) => isSorted(t, bar)).length
    if (s.sorted_count !== sorted) problems.push(`statement ${s.id} reports ${s.sorted_count} sorted payments, its payments hold ${sorted}`)
    if (wasLabelled.has(s.id) && wasLabelled.get(s.id) !== (labelled.get(s.id) ?? 0)) {
      problems.push(`statement ${s.id} reported ${wasLabelled.get(s.id)} annotated payments, ${labelled.get(s.id) ?? 0} were labelled`)
    }
    if (s.sorted_count > (wasLabelled.get(s.id) ?? Infinity)) problems.push(`statement ${s.id} has ${s.sorted_count} sorted payments and had only ${wasLabelled.get(s.id)} labelled ones`)
  }
  return problems
}

// How a line names its channel, written out here on purpose (the app's own
// mapping is parsers/description.py channel_of) so the journey does not trust
// the code it checks. UPI and its reversals need something after the head.
const OTHER_CHANNELS = { NEFT: 'NEFT', IMPS: 'IMPS', RTGS: 'RTGS', POS: 'Card', ATM: 'ATM' }
const CHANNEL_WORDS = new Set([...Object.keys(OTHER_CHANNELS), 'UPI', 'REV-UPI'])

function channelOf(line) {
  const tokens = line.trim().split('/')
  const head = tokens[0].trim().toUpperCase()
  if (tokens.length >= 2 && head === 'UPI') return 'UPI'
  if (tokens.length >= 2 && head === 'REV-UPI') return 'UPI reversal'
  const first = line.replace(/\//g, ' ').trim().split(/\s+/)[0].toUpperCase()
  return OTHER_CHANNELS[first] ?? null
}

/** The line as the bank printed it, minus a leading channel word it names ("POS/", "NEFT/"). */
function withoutChannel(line) {
  const text = line.trim()
  const slash = text.indexOf('/')
  const rest = slash < 0 ? '' : text.slice(slash + 1).trim()
  return slash >= 0 && CHANNEL_WORDS.has(text.slice(0, slash).trim().toUpperCase()) && rest ? rest : text
}

/**
 * Nothing is renamed in this journey, so a payment is called by its merchant, or
 * else the payee exactly as the bank printed it, which is the payee the key names.
 * A label that is not the key's own payee (SWIGGY ORDER 412 for SWIGGY) would split
 * one payee into two names. Labels are shown as printed, so comparisons are exact,
 * with one explicit exception: a UPI handle is kept in capitals in the key and
 * shown lower-cased. A payment with no key has no payee to share: it is called its
 * printed line without the channel word, and "every payment to this payee" is nothing.
 */
function payeeLabelsNameTheirKey(before, after) {
  const problems = []
  const payments = after.facts.transactions
  const merchantsByKey = new Map()
  for (const t of payments) {
    if (!t.merchant || !t.counterparty_key) continue
    const counts = merchantsByKey.get(t.counterparty_key) ?? new Map()
    counts.set(t.merchant.trim(), (counts.get(t.merchant.trim()) ?? 0) + 1)
    merchantsByKey.set(t.counterparty_key, counts)
  }
  // What every payment to a key is called: its most common merchant (ties to the
  // first alphabetically), else the key's own payee, a UPI handle lower-cased.
  const labelOfKey = (key) => {
    const counts = merchantsByKey.get(key)
    if (counts) return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0]
    return key.includes('@') ? key.toLowerCase() : key
  }
  for (const t of payments) {
    if (typeof t.payee !== 'string' || t.payee.trim() === '') problems.push(`payment ${t.id} has no name`)
    else if (t.merchant && t.payee !== t.merchant) problems.push(`payment ${t.id} is called "${t.payee}" but its merchant is "${t.merchant}"`)
    else if (!t.merchant && t.counterparty_key && !merchantsByKey.has(t.counterparty_key)) {
      if (t.payee !== labelOfKey(t.counterparty_key)) {
        problems.push(`payment ${t.id} is called "${t.payee}" but its payee key is "${t.counterparty_key}"`)
      }
    } else if (!t.merchant && !t.counterparty_key) {
      const printed = withoutChannel(t.raw_description)
      const fine = /^UPI\//i.test(t.raw_description) ? t.raw_description.toLowerCase().includes(t.payee.toLowerCase()) : t.payee === printed
      if (!fine) problems.push(`payment ${t.id} has no payee key and is called "${t.payee}", not its line "${printed}"`)
    }
    if (t.counterparty_key ? t.payee_all !== labelOfKey(t.counterparty_key) : t.payee_all !== null) {
      problems.push(`payment ${t.id} says every payment to its payee is called ${JSON.stringify(t.payee_all)}, not ${JSON.stringify(t.counterparty_key ? labelOfKey(t.counterparty_key) : null)}`)
    }
    if (t.channel !== channelOf(t.raw_description)) {
      problems.push(`payment ${t.id} has channel ${JSON.stringify(t.channel)} for the line "${t.raw_description}", which says ${JSON.stringify(channelOf(t.raw_description))}`)
    }
  }
  return problems
}

/** A group member shows the same payment as the ledger does, so every field it gained is its payment's. */
function groupMembersAgreeWithTheirPayment(before, after) {
  const problems = []
  const payments = new Map(after.facts.transactions.map((t) => [t.id, t]))
  for (const g of after.facts.groups) {
    for (const m of g.members) {
      const t = payments.get(m.transaction_id)
      if (!t) continue
      for (const field of ['counterparty_key', 'merchant', 'payee', 'payee_all', 'channel', 'display_name', 'payee_name', 'note', 'user_note', 'note_is_yours']) {
        if (m[field] !== t[field]) problems.push(`group ${g.id} member ${m.id}: ${field} is ${JSON.stringify(m[field])}, its payment says ${JSON.stringify(t[field])}`)
      }
    }
  }
  return problems
}

/** The payee a learned rule shows is the name its payee goes by on its payments. */
function learnedRulePayeesAreThePayeesNames(before, after) {
  const problems = []
  for (const rule of after.facts.learnedRules) {
    const names = new Set(after.facts.transactions.filter((t) => t.counterparty_key === rule.counterparty_key).map((t) => t.payee_all ?? t.payee))
    if (names.size > 0 && !names.has(rule.payee)) {
      problems.push(`the learned rule for ${rule.counterparty_key} shows "${rule.payee}", its payments are called ${[...names].map((n) => `"${n}"`).join(' or ')}`)
    }
  }
  return problems
}

/**
 * Recurring rows are named after the payee. A row may change its name, in case only
 * (the bank's printing for the title case it used to get), and every name in the
 * upgraded ledger is one a payment goes by. Its amount, cadence and category never move.
 */
function recurringRowsOnlyChangeTheirCase(before, after) {
  const problems = []
  const names = new Set(after.facts.transactions.flatMap((t) => [t.payee, t.payee_all]).filter(Boolean))
  for (const [month, now] of Object.entries(after.figures.months)) {
    const was = before.figures.months[month]?.recurring ?? []
    const wasByName = new Map(was.map((r) => [r.name.toLowerCase(), r]))
    for (const row of now.recurring) {
      if (!names.has(row.name)) problems.push(`${month}: the recurring row "${row.name}" is not what any payment is called`)
      const old = wasByName.get(row.name.toLowerCase())
      if (old && JSON.stringify({ ...old, name: row.name }) !== JSON.stringify(row)) {
        problems.push(`${month}: the recurring row "${row.name}" changed more than its name (was ${JSON.stringify(old)}, is ${JSON.stringify(row)})`)
      }
    }
    if (was.length !== now.recurring.length) problems.push(`${month}: ${was.length} recurring rows before and ${now.recurring.length} after`)
  }
  return problems
}

/**
 * Migration 041 puts every statement in an account: each statement names an account
 * that exists, no account is empty, the counts add up, and the label an account is
 * shown by never carries a full account number (only the last four digits).
 */
function accountsHoldEveryStatement(before, after) {
  const accounts = after.facts.accounts
  if (!accounts) return []
  const problems = []
  const byId = new Map(accounts.map((a) => [a.id, a]))
  const held = new Map()
  for (const s of after.facts.statements) {
    const account = byId.get(s.account_id)
    if (!account) {
      problems.push(`statement ${s.id} belongs to account ${s.account_id}, which is not in the ledger`)
      continue
    }
    held.set(account.id, (held.get(account.id) ?? 0) + 1)
    if (s.account_label !== account.account_label) {
      problems.push(`statement ${s.id} calls its account "${s.account_label}", the account is called "${account.account_label}"`)
    }
  }
  for (const a of accounts) {
    if ((held.get(a.id) ?? 0) === 0) problems.push(`account ${a.id} holds no statement`)
    else if (a.statement_count !== held.get(a.id)) problems.push(`account ${a.id} says it has ${a.statement_count} statements, ${held.get(a.id)} belong to it`)
    if (/\d{5,}/.test(a.account_label) || (a.account_ref_last4 ?? '').length > 4) problems.push(`account ${a.id} shows more than the last four digits of its number`)
  }
  return problems
}

/**
 * Migration 041 groups the statements the previous release held by the rule the
 * balance chart used, folding text typed with the old Rename into its bank. The
 * grouping is worked out again here from the statements before the upgrade
 * (accounts-oracle.js), and each upgraded account must be exactly one such group:
 * no split, no merge, the bank and last four digits the group has, a name only
 * where somebody typed one, and a label that is a name or a display name, never a
 * raw bank key.
 */
function accountsFollowTheOldStatements(before, after) {
  const accounts = after.facts.accounts
  if (!accounts || !before.facts.statements.every((s) => 'bank_name' in s)) return []
  const problems = []
  const expected = expectedAccounts(before.facts.statements)
  const byId = new Map(accounts.map((a) => [a.id, a]))
  const afterStatements = new Map(after.facts.statements.map((s) => [s.id, s]))
  const idOfGroup = new Map()
  const groupOfId = new Map()
  for (const [statementId, want] of expected) {
    const now = afterStatements.get(statementId)
    if (!now) continue
    if (idOfGroup.has(want.key) && idOfGroup.get(want.key) !== now.account_id) {
      problems.push(`statements of one account (${want.label}) were split across ${idOfGroup.get(want.key)} and ${now.account_id}`)
    }
    idOfGroup.set(want.key, idOfGroup.get(want.key) ?? now.account_id)
    if (groupOfId.has(now.account_id) && groupOfId.get(now.account_id) !== want.key) {
      problems.push(`account ${now.account_id} holds statements of different accounts (${want.label} and another)`)
    }
    groupOfId.set(now.account_id, want.key)
    const account = byId.get(now.account_id)
    if (!account) continue
    if (account.bank_name !== want.bank) problems.push(`account ${account.id} is at bank "${account.bank_name}", its statements say "${want.bank}"`)
    if (account.account_ref_last4 !== lastFour(want.ref)) {
      problems.push(`account ${account.id} ends in ${account.account_ref_last4}, its statements' number ends in ${lastFour(want.ref)}`)
    }
    if (account.name !== want.name) problems.push(`account ${account.id} is named ${JSON.stringify(account.name)}, expected ${JSON.stringify(want.name)}: only text typed with the old Rename may become a name`)
    if (account.account_label !== want.label) problems.push(`account ${account.id} is labelled "${account.account_label}", expected "${want.label}"`)
    if (account.name === null && (account.account_label === account.bank_name || /^[a-z]/.test(account.account_label))) {
      problems.push(`account ${account.id} is labelled by a raw key, "${account.account_label}"`)
    }
  }
  if (accounts.length !== idOfGroup.size) problems.push(`${accounts.length} accounts after the upgrade, the statements before make ${idOfGroup.size}`)
  return problems
}

/**
 * A payment row says which account it is in, and that is its statement's: the copy the list
 * shows must never drift from the statement the payment belongs to (J15 compares the statements'
 * accounts, and the rows' own copy is left out of the stored facts for that reason).
 */
function paymentsAreInTheirStatementsAccount(before, after) {
  const copy = after.copies?.paymentAccounts
  if (!copy) return []
  const accountOf = new Map(after.facts.statements.map((s) => [s.id, s.account_id]))
  const problems = []
  for (const t of after.facts.transactions) {
    if (!(t.id in copy)) {
      problems.push(`payment ${t.id} has no account on its row`)
    } else if (copy[t.id] !== accountOf.get(t.statement_id)) {
      problems.push(`payment ${t.id} sits in account ${copy[t.id]}, its statement ${t.statement_id} is in ${accountOf.get(t.statement_id)}`)
    }
  }
  return problems
}

/**
 * An account's balance is the closing balance of its statement with the latest
 * period end, as of that day: worked out again here from the statements.
 */
function accountBalancesAreTheirLatestStatements(before, after) {
  const accounts = after.facts.accounts
  if (!accounts || !after.facts.statements.every((s) => 'closing_balance' in s)) return []
  const problems = []
  for (const a of accounts) {
    const latest = after.facts.statements
      .filter((s) => s.account_id === a.id && s.closing_balance !== null && s.period_end !== null)
      .sort((x, y) => `${y.period_end}|${y.uploaded_at}` < `${x.period_end}|${x.uploaded_at}` ? -1 : 1)[0]
    const [balance, asOf] = latest ? [latest.closing_balance, latest.period_end] : [null, null]
    if (a.balance !== balance || a.balance_as_of !== asOf) {
      problems.push(`account ${a.id} shows balance ${a.balance} as of ${a.balance_as_of}, its latest statement closes at ${balance} on ${asOf}`)
    }
  }
  return problems
}

/** The accounts table holds exactly the accounts the API lists. */
function accountsTableMatchesTheList(before, after) {
  const rows = after.facts.schema?.tableRows?.accounts
  const accounts = after.facts.accounts
  if (accounts == null || rows == null) return []
  return rows === accounts.length ? [] : [`the accounts table has ${rows} rows, the API lists ${accounts.length} accounts`]
}

/**
 * /statements stops carrying the whole account number and carries its last four
 * digits instead: each statement's new last four are the last four of the old number.
 */
function accountNumbersAreOnlyTheirLastFour(before, after) {
  const problems = []
  const now = new Map(after.facts.statements.map((s) => [s.id, s]))
  for (const s of before.facts.statements) {
    const kept = now.get(s.id)
    if (!kept || !('account_ref' in s)) continue
    if ('account_ref' in kept) problems.push(`statement ${s.id} still carries its whole account number`)
    if (kept.account_ref_last4 !== lastFour(s.account_ref)) {
      problems.push(`statement ${s.id} shows last four digits ${JSON.stringify(kept.account_ref_last4)}, its number ends in ${JSON.stringify(lastFour(s.account_ref))}`)
    }
  }
  return problems
}

/**
 * Migration 043 records, for each statement the ledger already held, what its file
 * held and what it added: every payment, both times, since an older statement brought
 * all of its file. The balance check it stores is the check the list showed before
 * (checked and consistent steps), and the balanced result of a statement never moves.
 */
function statementsKeepTheirPaymentsAndBalance(before, after) {
  const problems = []
  const was = new Map(before.facts.statements.map((s) => [s.id, s]))
  for (const s of after.facts.statements) {
    if (!was.has(s.id)) continue
    if (s.rows_in_file !== s.txn_count) problems.push(`statement ${s.id} says its file held ${s.rows_in_file} payments, it has ${s.txn_count}`)
    if (s.rows_added !== s.txn_count) problems.push(`statement ${s.id} says it added ${s.rows_added} payments, it has ${s.txn_count}`)
    const shown = s.balance_check
    if (s.balance_checked !== shown.checked || s.balance_consistent !== shown.consistent) {
      problems.push(
        `statement ${s.id} stores a balance check of ${s.balance_consistent} of ${s.balance_checked}, the list shows ${shown.consistent} of ${shown.checked}`,
      )
    }
    const old = was.get(s.id).balance_check
    if (old && (old.checked !== shown.checked || old.consistent !== shown.consistent || old.balanced !== shown.balanced)) {
      problems.push(`statement ${s.id} was ${old.consistent} of ${old.checked} (balanced ${old.balanced}) and is now ${shown.consistent} of ${shown.checked} (balanced ${shown.balanced})`)
    }
    if (shown.balanced !== (shown.consistent === shown.checked)) problems.push(`statement ${s.id} is called balanced ${shown.balanced} at ${shown.consistent} of ${shown.checked}`)
  }
  return problems
}

/**
 * The list says where each statement's own payments are: the first and last day and
 * the months they fall in. They are worked out again here from the payments, so a
 * statement never offers a month it has nothing in, or hides one it has.
 */
function statementsSayWhereTheirPaymentsAre(before, after) {
  const problems = []
  for (const s of after.facts.statements) {
    if (s.first_payment === undefined) continue
    const days = after.facts.transactions.filter((t) => t.statement_id === s.id).map((t) => t.txn_date).sort()
    const months = [...new Set(days.map((d) => d.slice(0, 7)))]
    const first = days[0] ?? null
    const last = days.at(-1) ?? null
    if (s.first_payment !== first || s.last_payment !== last) {
      problems.push(`statement ${s.id} says its payments run ${s.first_payment} to ${s.last_payment}, they run ${first} to ${last}`)
    }
    if (JSON.stringify(s.payment_months) !== JSON.stringify(months)) {
      problems.push(`statement ${s.id} says its payments are in ${JSON.stringify(s.payment_months)}, they are in ${JSON.stringify(months)}`)
    }
  }
  return problems
}

/**
 * Every column the table stores, read from the file (db.js), not only the ones the
 * API shows: id, merchant, annotated_at, reasoning and the category ids as well.
 * Migration 036 may fill a category id that was empty, and migration 030 may clear a
 * merchant a machine copied from the bank line (both are declared in
 * expected-changes.json and checked by their own invariants); nothing else about a
 * label may differ after the rebuild.
 */
function everyColumnOfEveryLabelSurvives(before, after) {
  const problems = []
  const now = new Map(after.facts.annotationRows.map((r) => [r.transaction_id, r]))
  const byHand = new Set(['manual', 'imported', 'user_rule'])
  for (const was of before.facts.annotationRows) {
    const kept = now.get(was.transaction_id)
    if (!kept) continue // the count check says a label is missing
    for (const [column, value] of Object.entries(was)) {
      if ((column === 'category_id' || column === 'subcategory_id') && value === null) continue
      if (column === 'merchant' && !byHand.has(was.source)) continue
      if (JSON.stringify(kept[column]) !== JSON.stringify(value)) {
        problems.push(
          `the label of payment ${was.transaction_id} changed in the upgrade: column ${column} was ${JSON.stringify(value)}, is ${JSON.stringify(kept[column])}`,
        )
      }
    }
  }
  return problems
}

/**
 * Migration 044 rebuilds the table that holds every label, and pairing runs when a
 * statement is added, never on an upgrade. So each label the ledger had is whole
 * after it (same id, category, source, confidence, tags), no label counts fewer,
 * and nothing is paired or remembered as unpaired.
 */
function labelsSurviveTheRebuildAndNothingIsPaired(before, after) {
  const problems = []
  const now = new Map(after.facts.transactions.map((t) => [t.id, t]))
  for (const t of before.facts.transactions) {
    const kept = now.get(t.id)
    if (!kept || t.annotation_id === null) continue
    for (const field of ['annotation_id', 'category', 'subcategory', 'confidence', 'source', 'original_source', 'tags']) {
      if (JSON.stringify(kept[field]) !== JSON.stringify(t[field])) {
        problems.push(`payment ${t.id}'s label changed in the upgrade: ${field} was ${JSON.stringify(t[field])}, is ${JSON.stringify(kept[field])}`)
      }
    }
  }
  if (after.facts.annotationRows.length !== before.facts.annotationRows.length) {
    problems.push(
      `${after.facts.annotationRows.length} labels after the upgrade, ${before.facts.annotationRows.length} before`,
    )
  }
  problems.push(...everyColumnOfEveryLabelSurvives(before, after))
  for (const t of after.facts.transactions) {
    if (t.transfer) problems.push(`payment ${t.id} is paired as a transfer after the upgrade; pairing never runs on upgrade`)
    if (t.source === 'pair') problems.push(`payment ${t.id} carries a pair label after the upgrade; pairing never runs on upgrade`)
  }
  const unpaired = after.facts.schema?.tableRows?.transfer_unpaired
  if (unpaired) problems.push(`${unpaired} unpaired transfers are remembered after the upgrade, the user took none apart`)
  return problems
}

/**
 * Migration 045 adds the table of remembered spreadsheet layouts. A layout is only ever
 * learned from a file the user adds, so an upgrade starts with none.
 */
function noSpreadsheetLayoutIsRememberedOnUpgrade(before, after) {
  const layouts = after.facts.schema?.tableRows?.import_layouts
  return layouts ? [`${layouts} remembered spreadsheet layouts after the upgrade, the user added no spreadsheet`] : []
}

/**
 * The names of the triggers that lock a closed month (migration 046), written out here on purpose,
 * apart from the app's own list, so a trigger a later migration forgets to recreate shows as missing.
 */
export const LOCK_TRIGGERS = [
  'lock_closed_annotations_delete', 'lock_closed_annotations_insert', 'lock_closed_annotations_update',
  'lock_closed_group_members_delete', 'lock_closed_group_members_insert', 'lock_closed_group_members_update',
  'lock_closed_links_delete', 'lock_closed_links_insert', 'lock_closed_links_update',
  'lock_closed_transactions_delete', 'lock_closed_transactions_insert', 'lock_closed_transactions_update',
]

/** An upgrade closes no month and writes no event: the two tables hold as many rows as before, none where the old release had no such table. */
function noMonthIsClosedOnUpgrade(before, after) {
  const problems = []
  for (const table of ['month_closes', 'month_events']) {
    const had = before.facts.schema?.tableRows?.[table] ?? 0
    const rows = after.facts.schema?.tableRows?.[table]
    if (rows === null || rows === undefined) problems.push(`the ${table} table does not exist after the upgrade`)
    else if (rows !== had) problems.push(`${rows} rows in ${table} after the upgrade, ${had} before`)
  }
  return problems
}

const LOCKED = 'month_closed'

// What the app says changed in a month that closed without that being kept: nothing.
const NO_CHANGES = { available: false, since: null, commitments: [], paid_twice: [], fees: { total: 0, items: [] } }

/**
 * A month the user closed is still closed: the row, the day it was closed, the saved summary and its
 * history are the ones the old release wrote, the app says closed and shows that summary, and what it
 * says changed in the month is what the summary kept, or nothing when it kept none. Held
 * whatever expected-changes.json declares.
 */
function closedMonthsStayClosed(before, after) {
  const problems = []
  const now = new Map((after.facts.closedMonths ?? []).map((m) => [m.id, m]))
  const history = (snapshot, month) => snapshot.facts.monthEvents.filter((e) => e.month === month)
  for (const was of before.facts.closedMonths ?? []) {
    const month = was.id
    const kept = now.get(month)
    const shown = after.copies?.closedMonths?.[month]
    if (!kept) problems.push(`${month} was closed before the upgrade and is not after it`)
    else {
      if (kept.closed_at !== was.closed_at) problems.push(`${month} was closed at ${was.closed_at}, the upgraded ledger says ${kept.closed_at}`)
      if (!isDeepStrictEqual(kept.summary, was.summary)) problems.push(`${month}: the summary saved when it was closed changed in the upgrade`)
    }
    if (!isDeepStrictEqual(history(after, month), history(before, month))) problems.push(`${month}: its history of closing and reopening changed in the upgrade`)
    if (shown?.state !== 'closed') problems.push(`${month} was closed before the upgrade and the app no longer says so`)
    else if (!isDeepStrictEqual(shown.summary, was.summary)) problems.push(`${month}: the app shows another summary than the one saved when it was closed`)
    if (shown && !isDeepStrictEqual(shown.changes, was.summary.changes ?? NO_CHANGES)) {
      problems.push(`${month}: the app says something else changed than its saved summary does`)
    }
  }
  return problems
}

/**
 * A closed month is still locked, tried and not only read off the trigger names: the app refuses each
 * change a person could make to its figures, the database refuses each write under the app, and a
 * payment's name and the open months can still be changed.
 */
function closedMonthsStayLocked(before, after) {
  const problems = []
  for (const { id: month } of before.facts.closedMonths ?? []) {
    const answers = Object.entries(after.copies?.closedMonths?.[month]?.answers ?? {})
    const writes = Object.entries(after.facts.lock?.[month] ?? {})
    if (answers.length === 0) problems.push(`${month}: no change to the closed month was tried in the app`)
    if (writes.length === 0) problems.push(`${month}: no write to the closed month was tried in the database`)
    for (const [change, answer] of answers) {
      if (answer !== LOCKED) problems.push(`${month} is closed, but the app answered "${answer}" to: ${change}`)
    }
    for (const [write, answer] of writes) {
      const wanted = write.startsWith('allowed: ') ? 'written' : LOCKED
      if (answer !== wanted) problems.push(`${month} is closed, but the database answered "${answer}" to: ${write} (expected "${wanted}")`)
    }
  }
  return problems
}

/**
 * A closed month has the figures it was closed with: what the app works out for it now is what it
 * worked out before the upgrade and what the saved summary says. A release may move the figures of
 * an open month by declaring it; nothing it declares may move a closed one.
 */
function closedMonthsKeepTheirFigures(before, after) {
  const problems = []
  const pick = (m) => ({
    in: m.in, out: m.out, invested: m.invested, kept: m.kept,
    ...Object.fromEntries(m.breakdown.map((c) => [`category ${c.category}`, c.net])),
    ...Object.fromEntries((m.breakdownExtras ?? []).map((e) => [`line ${e.label}`, e.total])),
  })
  for (const { id: month, summary } of before.facts.closedMonths ?? []) {
    const [was, now] = [before.figures.months[month], after.figures.months[month]]
    if (!now) {
      problems.push(`${month} is closed and has no figures after the upgrade`)
      continue
    }
    const { verdict, categories, breakdown } = summary.figures
    const saved = pick({
      in: verdict.money_in, out: verdict.money_out, invested: verdict.invested, kept: verdict.kept,
      breakdown: categories, breakdownExtras: breakdown.extras,
    })
    const live = pick(now)
    for (const [whose, figures] of [['before the upgrade', pick(was)], ['in the summary saved when it was closed', saved]]) {
      for (const key of new Set([...Object.keys(figures), ...Object.keys(live)])) {
        if (figures[key] !== live[key]) problems.push(`${month} is closed, but ${key} is ${live[key]} after the upgrade and ${figures[key]} ${whose}`)
      }
    }
  }
  return problems
}

/** A closed month is locked by the database itself: every trigger is there, and no other lock is. */
function everyLockTriggerIsInPlace(before, after) {
  const have = new Set(after.facts.schema?.lockTriggers ?? [])
  const missing = LOCK_TRIGGERS.filter((name) => !have.has(name))
  const extra = [...have].filter((name) => !LOCK_TRIGGERS.includes(name))
  return [
    ...missing.map((name) => `the trigger ${name} is missing after the upgrade, so a closed month would not be locked on that write`),
    ...extra.map((name) => `the trigger ${name} is not one the lock is made of`),
  ]
}

/** One balance per person, and it is made of the parts shown on the groups: they add up to it to the paisa. */
function personBalanceIsTheSumOfItsGroups(before, after) {
  const problems = []
  const groupIds = new Set(after.figures.groups.map((g) => g.id))
  for (const p of after.figures.people) {
    if (p.balance === undefined || typeof p.balanceByGroup !== 'object' || p.balanceByGroup === null) {
      problems.push(`person ${p.id} has no balance or no list of the groups it is made of`)
    } else if (Object.keys(p.balanceByGroup).some((id) => !groupIds.has(id))) {
      problems.push(`person ${p.id}: the balance is made of ${Object.keys(p.balanceByGroup).filter((id) => !groupIds.has(id)).join(', ')}, which is not a group`)
    } else if (cents(p.balance) !== sum(Object.values(p.balanceByGroup), (net) => net)) {
      problems.push(`person ${p.id}: the balance is ${p.balance}, the groups add up to ${sum(Object.values(p.balanceByGroup), (net) => net)}`)
    }
  }
  return problems
}

/**
 * The spending pace is drawn from the same payments as the verdict. This month's line has one value per
 * day up to `through`, never falls, and ends at Went out. The previous month's line exists exactly when
 * the strip compares with a previous month, and ends at that month's Went out. `days` is the month's length.
 */
function paceAgreesWithTheVerdict(before, after) {
  const problems = []
  for (const [month, m] of Object.entries(after.figures.months)) {
    const pace = m.pace
    if (!pace) {
      problems.push(`${month}: no spending pace`)
      continue
    }
    const [year, mm] = month.split('-').map(Number)
    const length = new Date(Date.UTC(year, mm, 0)).getUTCDate()
    if (pace.days !== length) problems.push(`${month}: the pace says the month has ${pace.days} days, it has ${length}`)
    if (pace.current.length !== pace.through) problems.push(`${month}: the pace runs through day ${pace.through} but has ${pace.current.length} values`)
    if (pace.current.some((v, i) => i > 0 && cents(v) < cents(pace.current[i - 1]))) problems.push(`${month}: the pace falls from one day to the next`)
    const end = pace.current.at(-1) ?? 0
    if (cents(end) !== cents(m.out)) problems.push(`${month}: the pace ends at ${end}, Went out is ${m.out}`)
    if ((pace.previous === null) !== (m.comparison === null)) {
      problems.push(`${month}: the pace ${pace.previous === null ? 'has no' : 'has a'} previous month's line, the month ${m.comparison === null ? 'has no' : 'has a'} comparison`)
    } else if (pace.previous !== null && cents(pace.previous.at(-1) ?? 0) !== cents(m.comparison.out)) {
      problems.push(`${month}: the previous line ends at ${pace.previous.at(-1)}, the previous month's Went out is ${m.comparison.out}`)
    }
  }
  return problems
}

/**
 * Every row under the categories in "where it went" says how much of it is still a best guess:
 * 0.3.0 sent no such figure, so a row that lost it would read the same as before.
 */
function everyExtraRowSaysItsGuess(before, after) {
  const problems = []
  for (const [month, m] of Object.entries(after.figures.months)) {
    for (const row of m.breakdownExtras ?? []) {
      if (!Number.isFinite(row.guess) || row.guess < 0 || cents(row.guess) > cents(row.total)) {
        problems.push(`${month}: the row "${row.label}" of where it went has ${JSON.stringify(row.guess)} as its best guess part, its total is ${row.total}`)
      }
    }
  }
  return problems
}

/** Where it went, and the tags of a payment, keep the order they had: a list of changed paths reads rows by their name. */
function ordersDoNotChange(before, after) {
  const problems = []
  const moved = (was, now) => {
    const kept = now.filter((key) => was.includes(key))
    return JSON.stringify(was.filter((key) => now.includes(key))) !== JSON.stringify(kept)
  }
  for (const [month, m] of Object.entries(after.figures.months)) {
    const old = before.figures.months[month]
    if (!old) continue
    for (const [list, key] of [['breakdown', 'category'], ['breakdownExtras', 'key']]) {
      if (moved((old[list] ?? []).map((r) => r[key]), (m[list] ?? []).map((r) => r[key]))) {
        problems.push(`${month}: the rows of ${list} are in another order`)
      }
    }
  }
  const was = new Map(before.facts.transactions.map((t) => [t.id, t]))
  for (const t of after.facts.transactions) {
    if (moved(was.get(t.id)?.tags ?? [], t.tags ?? [])) problems.push(`payment ${t.id}'s tags are in another order`)
  }
  return problems
}

/**
 * Migration 047 adds the statement bin. Only a delete the user makes fills it, so an upgrade leaves in
 * it what was there, the saved rows included, and nothing where the old release had no bin.
 */
function theBinIsLeftAlone(before, after) {
  const rows = after.facts.schema?.tableRows?.statement_bin
  if (rows === null || rows === undefined) return ['the statement_bin table does not exist after the upgrade']
  const had = before.facts.schema?.tableRows?.statement_bin ?? 0
  const problems = rows === had ? [] : [`${rows} statements in the bin after the upgrade, ${had} before`]
  if (!isDeepStrictEqual(after.facts.statementBin ?? [], before.facts.statementBin ?? [])) {
    problems.push('what the statement bin holds changed in the upgrade')
  }
  return problems
}

/**
 * Migration 048 adds the list of changes. It starts with one change for each statement already in the
 * bin, applied, dated when the statement was deleted, and with nothing else in it: no edit made
 * before the upgrade is in the list, and there is no row by row record of one.
 * The sentence is written out here, apart from the migration and the app.
 */
function theChangeListStartsWithTheBin(before, after) {
  const tables = after.facts.schema?.tableRows ?? {}
  const problems = ['change_sets', 'change_log']
    .filter((table) => tables[table] === null || tables[table] === undefined)
    .map((table) => `the ${table} table does not exist after the upgrade`)
  if (tables.review_undo !== null && tables.review_undo !== undefined) problems.push('the review_undo table is still there after the upgrade')
  if (problems.length > 0) return problems
  if (tables.change_log !== (before.facts.schema?.tableRows?.change_log ?? 0)) problems.push(`${tables.change_log} rows in change_log after the upgrade`)
  const had = before.facts.schema?.tableRows?.change_sets ?? null
  const want = had === null
    ? (before.facts.statementBin ?? []).map((b) => ({
      id: `bin_${b.id}`, action: 'delete_statement', input_json: { statement_id: b.id },
      summary: `Deleted ${b.account_label} (${b.span}), ${b.payments} transaction${b.payments === 1 ? '' : 's'}`,
      actor: 'ui', status: 'applied', transactions: b.payments, created_at: b.deleted_at, decided_at: b.deleted_at,
      reverted_at: null, expires_at: null, remember_json: null, forgotten: 0,
      conversation_id: null, decided_by: null, consequence: null, result_json: null, error: null,
    }))
    : before.facts.changeSets
  const have = (after.facts.changeSets ?? []).map((c) => (had === null ? { ...c, input_json: JSON.parse(c.input_json) } : c))
  if (tables.change_sets !== want.length) problems.push(`${tables.change_sets} changes in change_sets after the upgrade, ${want.length} expected`)
  for (const change of want) {
    const found = have.find((c) => c.id === change.id)
    if (!found) problems.push(`the change ${change.id} is not in the list after the upgrade`)
    else {
      for (const key of new Set([...Object.keys(change), ...Object.keys(found)])) {
        if (!isDeepStrictEqual(found[key], change[key])) problems.push(`the change ${change.id}: ${key} is ${JSON.stringify(found[key])}, not ${JSON.stringify(change[key])}`)
      }
    }
  }
  for (const change of have) if (!want.some((c) => c.id === change.id)) problems.push(`the change ${change.id} is in the list and nothing deleted it`)
  return problems
}

/**
 * Migrations 050 and 051 bring assistants in. An upgrade lets nobody in and allows nothing: access
 * stays absent or off with no token, nothing is always allowed, no change waits for approval, and no
 * label is marked as teaching nothing.
 */
function nobodyIsLetIn(before, after) {
  const access = after.facts.assistant
  if (!access) return ['the access for assistants was not read after the upgrade']
  const problems = []
  if (access.mode !== null && access.mode !== 'off') problems.push(`access for assistants is ${access.mode} after the upgrade`)
  if (access.hasToken) problems.push('there is a token for assistants after the upgrade')
  if (access.permissions.length > 0) problems.push(`${access.permissions.length} kinds of change are always allowed after the upgrade`)
  for (const change of after.facts.changeSets ?? []) {
    if (change.status === 'pending') problems.push(`the change ${change.id} waits for approval after the upgrade`)
  }
  for (const label of after.facts.annotationRows) {
    if ((label.no_teach ?? 0) !== 0) problems.push(`the label of ${label.transaction_id} has no_teach ${label.no_teach} after the upgrade`)
  }
  return problems
}

/**
 * Migrations 054 and 055 bring Solon in. An upgrade turns none of it on: nothing is asked of a
 * model, agreed to or recorded, so there is no conversation, no check, no setting and no record
 * of what was sent.
 */
function askAiIsNotTurnedOn(before, after) {
  const stored = after.facts.askAi
  if (!stored) return ['what Solon stores was not read after the upgrade']
  const rows = after.facts.schema.tableRows
  const problems = []
  for (const [table, what] of [['chat_conversations', 'conversations'], ['chat_messages', 'messages'], ['chat_checks', 'model checks']]) {
    if (rows[table] === null || rows[table] === undefined) problems.push(`the ${table} table does not exist after the upgrade`)
    else if (rows[table] > 0) problems.push(`there are ${rows[table]} ${what} after the upgrade`)
  }
  if (stored.settings.length > 0) problems.push(`Solon has settings after the upgrade: ${stored.settings.join(', ')}`)
  if (stored.traces > 0) problems.push(`${stored.traces} messages hold a record of what was sent after the upgrade`)
  return problems
}

/**
 * A backup made by the previous release, restored in the new one after everything else was read,
 * gives the ledger the upgrade gave.
 */
function theOldBackupRestores(before, after) {
  const restored = after.copies.restored
  if (!restored) return ['the backup of the previous release was not restored']
  return Object.keys(restored)
    .filter((key) => !isDeepStrictEqual(restored[key], after.copies.upgraded[key]))
    .map((key) => `after restoring the previous release's backup, ${key} differs from the upgraded ledger`)
}

/** The bin keeps a statement this long, and its delete can be undone for as long. */
const BIN_DAYS = 30

/** The previous release remembered a payee from this many answers on. */
const ANSWERS_BEFORE = 3

/**
 * What the new release says about the same ledger and the old one did not: the count of Check by month,
 * and the payees with too few answers for the old release to remember.
 */
function isNewInTheAnswer({ kind, path, to }) {
  if (kind !== 'added') return false
  return path === 'reviewCounts.months' || (/^learnedRules\[[^\]]*\]$/.test(path) && to.total < ANSWERS_BEFORE)
}

/**
 * A statement deleted before the upgrade can be put back from the list of changes, and the ledger is
 * then the one there was before the delete: every stored fact, its payments' labels and notes, its
 * account and the pairs the delete took apart.
 */
function aDeleteCanStillBeUndone(before, after) {
  const binned = before.facts.statementBin ?? []
  if (binned.length === 0) return []
  const undo = after.copies?.binUndo
  if (!undo || !before.copies?.beforeDelete) return ['the delete made before the upgrade was not tried from the list of changes']
  const problems = []
  if (undo.listed.length !== binned.length) problems.push(`${undo.listed.length} changes in the list the app shows, ${binned.length} expected`)
  for (const b of binned) {
    const change = undo.listed.find((c) => c.id === `bin_${b.id}`)
    if (!change) {
      problems.push(`the delete of ${b.account_label} is not in the list of changes the app shows`)
      continue
    }
    const until = new Date(Date.parse(`${b.deleted_at.replace(' ', 'T')}Z`) + BIN_DAYS * 86_400_000).toISOString().slice(0, 19).replace('T', ' ')
    if (change.status !== 'applied' || change.can_undo !== true) problems.push(`the delete of ${b.account_label} is ${change.status} and can_undo is ${change.can_undo}`)
    if (change.undo_until !== until) problems.push(`the delete of ${b.account_label} can be undone until ${change.undo_until}, the bin keeps it until ${until}`)
    const answer = undo.answer ?? {}
    if (answer.restored !== b.payments || answer.already_there !== 0 || answer.groups_missing !== 0 || answer.left?.length !== 0) {
      problems.push(`undoing the delete of ${b.account_label} answered ${JSON.stringify({ ...answer, transactions: undefined })}, ${b.payments} transactions were deleted`)
    }
  }
  for (const change of diff(before.copies.beforeDelete, undo.ledger)) {
    if (isNewInTheAnswer(change)) continue
    problems.push(`after undoing the delete, ${change.path} is not as it was before it: ${JSON.stringify(change.from)} -> ${JSON.stringify(change.to)}`)
  }
  return problems
}

/** What waits in Check, counted by month, adds up to what waits in all. */
function reviewMonthsAddUp(before, after) {
  const { unsorted, guesses, months } = after.facts.reviewCounts
  if (!months) return []
  const total = Object.values(months).reduce((sum, n) => sum + n, 0)
  return total === unsorted + guesses ? [] : [`Check counts ${total} by month and ${unsorted + guesses} in all`]
}

/** The kept trend lists exactly the ledger's months, each with that month's Kept. */
function keptTrendAgreesWithTheVerdict(before, after) {
  const problems = []
  const months = Object.keys(after.figures.months)
  for (const [month, m] of Object.entries(after.figures.months)) {
    const trend = m.keptTrend ?? {}
    const keys = Object.keys(trend)
    for (const k of months) {
      if (trend[k] === undefined) problems.push(`${month}: the kept trend has no row for ${k}`)
      else if (cents(trend[k]) !== cents(after.figures.months[k].kept)) problems.push(`${month}: the kept trend says ${trend[k]} for ${k}, Kept is ${after.figures.months[k].kept}`)
    }
    for (const k of keys) if (!months.includes(k)) problems.push(`${month}: the kept trend has a row for ${k}, which is not a month of the ledger`)
  }
  return problems
}

/**
 * What a ledger that already has accounts (0.3.0 and later) must keep: the figures agree with each
 * other, a comparison is only made where it is fair, and the queue holds only payments not yet sorted.
 * The rest of checkInvariants is about what migrations 027 to 045 did to a ledger of an older release
 * (it reads that release's all-time figures and counters), and means nothing on a ledger they already ran on.
 * @returns {string[]}
 */
export function checkFigureInvariants(before, after) {
  return [
    ...unsortedOnlyGrows(before, after),
    ...topPayeesOnlyGrowAtTheTail(before, after),
    ...figuresAgreeWithEachOther(before, after),
    ...comparisonsAreHonest(before, after),
    ...queueOnlyGainsUnsortedPayments(before, after),
  ]
}

/**
 * What a ledger already in the new shape must hold in itself, whoever made it: the checks that read
 * only the upgraded ledger (an account's balance is its latest statement's, a group member shows its
 * payment, a category id names its label), and what the month close adds (nothing closed by the upgrade,
 * a month the user closed still closed, locked and with its figures, every lock trigger, one balance per person, a pace and a kept trend that agree with the verdict). A fact that
 * came through the upgrade unchanged could still be wrong in itself. Checks that assume nothing was
 * renamed (payeeLabelsNameTheirKey) or that a statement brought all its file
 * (statementsKeepTheirPaymentsAndBalance) are about a migration's work and stay out.
 * @returns {string[]}
 */
export function checkLedgerInvariants(before, after) {
  return [
    ...accountsHoldEveryStatement(before, after),
    ...paymentsAreInTheirStatementsAccount(before, after),
    ...accountsTableMatchesTheList(before, after),
    ...accountBalancesAreTheirLatestStatements(before, after),
    ...statementsSayWhereTheirPaymentsAre(before, after),
    ...groupMembersAgreeWithTheirPayment(before, after),
    ...learnedRulePayeesAreThePayeesNames(before, after),
    ...categoryIdsNameTheirLabel(before, after),
    ...reviewMonthsAddUp(before, after),
    ...noMonthIsClosedOnUpgrade(before, after),
    ...closedMonthsStayClosed(before, after),
    ...closedMonthsStayLocked(before, after),
    ...closedMonthsKeepTheirFigures(before, after),
    ...everyLockTriggerIsInPlace(before, after),
    ...personBalanceIsTheSumOfItsGroups(before, after),
    ...paceAgreesWithTheVerdict(before, after),
    ...theBinIsLeftAlone(before, after),
    ...theChangeListStartsWithTheBin(before, after),
    ...aDeleteCanStillBeUndone(before, after),
    ...keptTrendAgreesWithTheVerdict(before, after),
    ...guessFollowsTheLabel(before, after),
    ...everyExtraRowSaysItsGuess(before, after),
    ...ordersDoNotChange(before, after),
    ...nobodyIsLetIn(before, after),
    ...askAiIsNotTurnedOn(before, after),
    ...theOldBackupRestores(before, after),
  ]
}

/** @returns {string[]} */
export function checkInvariants(before, after) {
  return [
    ...accountsHoldEveryStatement(before, after),
    ...paymentsAreInTheirStatementsAccount(before, after),
    ...accountsFollowTheOldStatements(before, after),
    ...accountsTableMatchesTheList(before, after),
    ...noSpreadsheetLayoutIsRememberedOnUpgrade(before, after),
    ...accountBalancesAreTheirLatestStatements(before, after),
    ...accountNumbersAreOnlyTheirLastFour(before, after),
    ...statementsKeepTheirPaymentsAndBalance(before, after),
    ...statementsSayWhereTheirPaymentsAre(before, after),
    ...labelsSurviveTheRebuildAndNothingIsPaired(before, after),
    ...sortedCountsFollowTeachMe(before, after),
    ...payeeLabelsNameTheirKey(before, after),
    ...groupMembersAgreeWithTheirPayment(before, after),
    ...learnedRulePayeesAreThePayeesNames(before, after),
    ...recurringRowsOnlyChangeTheirCase(before, after),
    ...categoryIdsNameTheirLabel(before, after),
    ...upiMetaOnlyLosesSampleNotes(before, after),
    ...unsortedOnlyGrows(before, after),
    ...topPayeesOnlyGrowAtTheTail(before, after),
    ...unsortedMoneyInLeavesRefundsAndPaybacks(before, after),
    ...figuresAgreeWithEachOther(before, after),
    ...comparisonsAreHonest(before, after),
    ...queueOnlyGainsUnsortedPayments(before, after),
    ...guessFollowsTheLabel(before, after),
    ...everyExtraRowSaysItsGuess(before, after),
    ...ordersDoNotChange(before, after),
  ]
}
