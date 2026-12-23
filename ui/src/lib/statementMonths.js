// Which months the statements cover, for the Statements list. A statement touches every
// month from its first day to its last (what it prints, or else its first and last
// transaction). A month between two such months that none touches is the only thing
// that is ever shown as missing: nothing is assumed about which accounts a person has.
import dayjs from 'dayjs'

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
  if (!starts.length || !ends.length) return statement.statement_month ? [statement.statement_month] : []
  const first = String(starts[0]).slice(0, 7)
  const last = String(ends.at(-1)).slice(0, 7)
  return first <= last ? between(first, last) : [first]
}

/** [{month, statements}] newest first; a month without any has an empty list. */
export function monthsWithStatements(statements) {
  const byMonth = new Map()
  for (const statement of statements) {
    for (const month of statementMonthsOf(statement)) {
      if (!byMonth.has(month)) byMonth.set(month, [])
      byMonth.get(month).push(statement)
    }
  }
  const held = [...byMonth.keys()].sort()
  if (!held.length) return []
  return between(held[0], held.at(-1)).reverse().map(month => ({ month, statements: byMonth.get(month) ?? [] }))
}
