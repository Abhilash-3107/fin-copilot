// Which months the statements cover, for the Statements list. A statement touches every
// month from its first day to its last (what it prints, or else its first and last
// transaction). A month between two such months that none touches is the only thing
// that is ever shown as missing: nothing is assumed about which accounts a person has.
import dayjs from 'dayjs'

// A date a century out (a year read wrongly) must not fill the list: a month is called
// missing only within five years of the newest, and no one statement runs longer than that.
const LOOKBACK = 60
const monthsBefore = (month, n) => dayjs(`${month}-01`).subtract(n, 'month').format('YYYY-MM')

function between(first, last) {
  const months = []
  for (let m = dayjs(`${first}-01`); months.at(-1) !== last && months.length < 1200; m = m.add(1, 'month')) {
    months.push(m.format('YYYY-MM'))
  }
  return months
}

export function statementMonthsOf(statement) {
  const starts = [statement.printed_start ?? statement.period_start, statement.first_payment].filter(Boolean).sort()
  const ends = [statement.printed_end ?? statement.period_end, statement.last_payment].filter(Boolean).sort()
  if (!starts.length || !ends.length) return /^\d{4}-\d{2}$/.test(statement.statement_month) ? [statement.statement_month] : []
  const first = String(starts[0]).slice(0, 7)
  const last = String(ends.at(-1)).slice(0, 7)
  if (first > last) return [first]
  return first < monthsBefore(last, LOOKBACK) ? [first, last] : between(first, last)
}

// The row for the statements that have no date to go under.
export const UNDATED = 'undated'

/**
 * [{month, statements}] newest first; a month without any has an empty list. Statements
 * without a date come last, under UNDATED, so that none is left out.
 */
export function monthsWithStatements(statements) {
  const byMonth = new Map()
  const undated = []
  for (const statement of statements) {
    const covered = statementMonthsOf(statement)
    if (!covered.length) undated.push(statement)
    for (const month of covered) {
      if (!byMonth.has(month)) byMonth.set(month, [])
      byMonth.get(month).push(statement)
    }
  }
  const held = [...byMonth.keys()].sort()
  const months = []
  if (held.length) {
    const floor = monthsBefore(held.at(-1), LOOKBACK)
    const older = held.filter(month => month < floor)
    const recent = between(held[0] < floor ? floor : held[0], held.at(-1))
    for (const month of [...older, ...recent].reverse()) months.push({ month, statements: byMonth.get(month) ?? [] })
  }
  return undated.length ? [...months, { month: UNDATED, statements: undated }] : months
}
