// The whole comparison of J15, apart from starting the two releases: hold the
// differences between two snapshots against expected-changes.json, then run the
// checks a list of paths cannot express (invariants.js). run.js calls this, and
// compare.test.js injects regressions into a snapshot pair to prove it fails.
import { diff, explain } from './diff.js'
import { checkFigureInvariants, checkInvariants, checkLedgerInvariants } from './invariants.js'

/** A payment's upi_meta is stored as JSON text; parsed, a change reads key by key. */
function parseUpiMeta(facts) {
  const parse = (row) => {
    if (typeof row.upi_meta === 'string') row.upi_meta = JSON.parse(row.upi_meta)
  }
  facts.transactions.forEach(parse)
  facts.groups.forEach((g) => g.members.forEach(parse))
}

/**
 * "sameSchema": true in expected-changes.json says the release changes nothing in the ledger: no
 * migration runs and nothing is declared. A release that lists changes is not that, and the claim
 * would hold it to checks that skip what a migration did.
 */
const claimProblems = (expected) =>
  expected.sameSchema && expected.changes.length > 0
    ? [`expected-changes.json says sameSchema but lists ${expected.changes.length} change(s): a release that changes data declares them and drops sameSchema, so the checks about a migration's work run`]
    : []

/** Stop before a ledger is made when the file claims both that nothing changes and that something does. */
export function refuseSameSchema(expected) {
  const [problem] = claimProblems(expected)
  if (problem) throw new Error(problem)
}

/** Migrations that ran on the old ledger are a schema change, whatever the file says. */
function migrationProblems(was, now) {
  const [a, b] = [was.facts.schema?.appliedMigrations, now.facts.schema?.appliedMigrations]
  if (!a || !b) return ['sameSchema needs the applied migrations of both ledgers, and a snapshot has none']
  const ran = b.filter((m) => !a.includes(m))
  const gone = a.filter((m) => !b.includes(m))
  return ran.length + gone.length === 0
    ? []
    : [`expected-changes.json says sameSchema but the migrations differ (ran: ${ran.join(', ') || 'none'}; gone: ${gone.join(', ') || 'none'}): declare what they change and drop sameSchema`]
}

/**
 * @param {{ facts: object, figures: object }} before the snapshot taken on the previous release
 * @param {{ facts: object, figures: object }} after the snapshot taken on the release under test
 * @param {{ version: string, from: string, sameSchema?: boolean, changes: object[] }} expected expected-changes.json. With
 *   sameSchema the release changes no schema: no migration may have run, the checks about a migration's work are left out,
 *   the ones that read only the upgraded ledger run, and every stored fact has to match
 * @param {{ planted: object }} context What the journey planted for the migrations to repair, and the merchant a user typed
 *   that must survive. Nothing here is a date: the verdict is about the ledger (fixed) and never about the day it is opened on
 * @returns {{ problems: string[], report: string[] }}
 */
export function compareSnapshots(before, after, expected, { planted }) {
  const sameSchema = expected.sameSchema === true
  const [was, now] = [structuredClone(before), structuredClone(after)]
  for (const snapshot of [was, now]) parseUpiMeta(snapshot.facts)

  const months = Object.keys(was.figures.months).sort()
  const vars = {
    // The ledger's own first and last months. The last is the one its newest statement stops in the
    // middle of, so a month in progress is the same month whichever day the ledger is opened on.
    firstMonth: months[0],
    lastMonth: months.at(-1),
    ...planted.ids,
  }
  const problems = []
  const report = []
  for (const scope of ['stored', 'derived']) {
    const [a, b] = scope === 'stored' ? [was.facts, now.facts] : [was.figures, now.figures]
    const changes = diff(a, b)
    const entries = expected.changes.filter((c) => c.scope === scope)
    const { unexplained, hits, unused } = explain(changes, entries, vars)
    report.push(`\n${scope}: ${changes.length} differences, ${changes.length - unexplained.length} expected`)
    for (const [entry, matched] of hits) {
      if (matched.length > 0) report.push(`  [${entry.id}] ${matched.length} x ${[entry.path].flat().join(' | ')}`)
    }
    for (const entry of unused) problems.push(`expected change "${entry.id}" (${scope}) did not happen: remove it, or find out why it stopped`)
    for (const change of unexplained) problems.push(`unexpected ${scope} change: ${describeChange(change)}`)
  }
  if (sameSchema) {
    problems.push(...claimProblems(expected), ...migrationProblems(was, now), ...checkFigureInvariants(was, now), ...checkLedgerInvariants(was, now))
  } else {
    problems.push(...checkInvariants(was, now))
  }

  // What the migrations must leave alone: a merchant name the user typed, even with two slashes in it.
  const typed = planted.typedMerchant && now.facts.transactions.find((t) => t.id === planted.typedMerchant.id)
  if (planted.typedMerchant && typed?.merchant !== planted.typedMerchant.value) {
    problems.push(`the merchant "${planted.typedMerchant.value}" typed by hand on payment ${planted.typedMerchant.id} is now ${JSON.stringify(typed?.merchant)}`)
  }
  return { problems, report }
}

function describeChange(change) {
  const show = (v) => JSON.stringify(v)
  if (change.kind === 'added') return `${change.path}: added ${show(change.to)}`
  if (change.kind === 'removed') return `${change.path}: removed (was ${show(change.from)})`
  return `${change.path}: ${show(change.from)} -> ${show(change.to)}`
}
