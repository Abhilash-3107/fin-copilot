import { monthName, monthTitle } from '../../lib/months.js'
import { joinWords } from '../../lib/plural.js'
import { stillRunning } from '../habits/words.js'

// "April 2026 to March 2027", or "2026" for a calendar year.
export const yearTitle = year => (year.kind === 'calendar'
  ? year.key
  : `${monthTitle(year.start.slice(0, 7))} to ${monthTitle(year.end.slice(0, 7))}`)

// The year's months as they are drawn and named. A month with no statement is a gap only
// between two months that have one (`ledger` is every month with transactions, of any year).
// Before the first and after the last there is nothing to show and nothing is said.
export function yearMonths(months, ledger) {
  const known = [...ledger, ...months.filter(m => m.status !== 'missing').map(m => m.month)].sort()
  const shown = m => m.status !== 'missing' || (m.month > known[0] && m.month < known.at(-1))
  const first = months.findIndex(shown)
  return first < 0 ? [] : months.slice(first, months.findLastIndex(shown) + 1).map(m => ({ ...m, rows: [] }))
}

// What the statements do not cover, one sentence each. A month still running is partial
// for that reason alone, which "so far" already says.
export function gapSentences(months) {
  const names = list => joinWords(list.map(m => monthName(m.month)))
  const missing = months.filter(m => m.status === 'missing')
  const part = months.filter(m => m.status === 'partial' && !stillRunning(m.month))
  return [
    missing.length > 0 && `No statement for ${names(missing)}.`,
    part.length > 0 && `Statements cover only part of ${names(part)}.`,
  ].filter(Boolean)
}
