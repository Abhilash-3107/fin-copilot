import dayjs from 'dayjs'
import { parseStoredTime } from './dates.js'

// Words and rules about months being open or closed, in one place so every screen says
// the same thing. The server owns the state (GET /api/months); this only names it.

export const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/

export const monthName = month => dayjs(`${month}-01`).format('MMMM')
export const monthTitle = month => dayjs(`${month}-01`).format('MMMM YYYY')
export const monthOf = date => (date ? String(date).slice(0, 7) : '')

// A date never breaks across lines: "15 Nov", "1-15 Oct" (a word joiner after the hyphen) and "4 Dec 2026".
export const nb = text => String(text).replace(/(\d)-(\d)/g, '$1-\u2060$2').replace(/(\d) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/g, '$1\u00a0$2').replace(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4})\b/g, '$1\u00a0$2')

// A time the ledger stored (UTC, no zone written) as the person's own clock shows it.
const stored = at => dayjs(parseStoredTime(at))
export const closedDay = at => nb(stored(at).format('D MMM'))
export const storedWhen = at => nb(stored(at).format('D MMM YYYY, h:mm A'))

// What a payment in a closed month says about its category controls.
export const closedMessage = month => `${month ? monthName(month) : 'That month'} is closed. Reopen it to change this.`

// "6 payees will be categorised on their own from now on."
export function learnedSentence(learned) {
  const n = learned?.count ?? 0
  if (n === 0) return 'No new payee to remember this month.'
  return `${n} ${n === 1 ? 'payee' : 'payees'} will be categorised on ${n === 1 ? 'its' : 'their'} own from now on.`
}

// What stops a month that is over from being closed, in one line with the way to deal
// with it, or null when nothing does. Open guesses never do.
export function closeBlocker(checklist, month) {
  if (!checklist) return null
  const { statements, uncategorised } = checklist
  const name = monthName(month)
  if (!statements.done) {
    const off = statements.accounts.filter(a => a.balanced === false).map(a => a.name)
    return off.length
      ? { text: `${name} cannot close: a ${off[0]} statement does not add up.`, to: '/statements', action: 'Open Statements' }
      : { text: `${name} has no statement, so it cannot close.`, to: '/add', action: 'Add a statement' }
  }
  if (!uncategorised.done) {
    const n = uncategorised.count
    const elsewhere = uncategorised.other_months?.[0]
    return {
      text: `${name} can close once ${n} ${n === 1 ? 'transaction has' : 'transactions have'} a category.`,
      to: elsewhere ? `/month/${elsewhere}` : '/check',
      action: elsewhere ? `Go to ${monthName(elsewhere)}` : `Categorise ${n === 1 ? 'it' : 'them'}`,
    }
  }
  return null
}

export function stepsDone(checklist) {
  if (!checklist) return 0
  return [checklist.statements, checklist.uncategorised, checklist.to_confirm, checklist.month_over].filter(s => s.done).length
}
