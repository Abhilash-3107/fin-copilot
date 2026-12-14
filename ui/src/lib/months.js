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

// "6 payees will sort themselves from now on."
export function learnedSentence(learned) {
  const n = learned?.count ?? 0
  if (n === 0) return 'No payee needed teaching this month.'
  return `${n} ${n === 1 ? 'payee' : 'payees'} will sort ${n === 1 ? 'itself' : 'themselves'} from now on.`
}

// The first open step of a month's checklist, as the reason Close is waiting. Words, not a
// tooltip: the reason sits beside the disabled button.
export function closeReason(checklist) {
  if (!checklist) return ''
  const { statements, uncategorised, to_confirm: confirm, month_over: over } = checklist
  if (!statements.done) {
    return statements.accounts.length === 0
      ? 'Add a statement for this month to close it.'
      : 'Every account needs statements covering the whole month, and balanced, to close it.'
  }
  if (!uncategorised.done) {
    return `Sort the ${uncategorised.count} ${uncategorised.count === 1 ? 'payment' : 'payments'} with no category to close it.`
  }
  if (!confirm.done) {
    return `Check the ${confirm.count} ${confirm.count === 1 ? 'guess' : 'guesses'} waiting in To sort to close it.`
  }
  if (!over.done) {
    return `The month is not over yet: ${over.days_left} ${over.days_left === 1 ? 'day' : 'days'} still to come.`
  }
  return ''
}

export function stepsDone(checklist) {
  if (!checklist) return 0
  return [checklist.statements, checklist.uncategorised, checklist.to_confirm, checklist.month_over].filter(s => s.done).length
}
