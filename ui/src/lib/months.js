import dayjs from 'dayjs'
import { joinWords } from './plural.js'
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

// Check, on one month, or on a transfer question asked in another month (`elsewhere`) when
// that is what is open. Every month without either.
export const checkPath = (month, elsewhere) => (
  elsewhere ? `/check?pair=${elsewhere}` : month ? `/check?month=${month}` : '/check')

// What stops a month that is over from being closed, in one line with the way to deal
// with it, or null when nothing does. Open guesses never do.
// Where the month's transactions with no category are. `count` also takes in open transfer
// questions asked in another month (`elsewhere` of them, in `other_months`): those are said
// apart, so no month is told it holds a transaction it does not.
export function uncategorisedParts({ count: all = 0, elsewhere = 0, other_months: months = [] } = {}) {
  return { all, here: all - elsewhere, elsewhere, where: joinWords(months.map(monthName)) }
}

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
    const { all, here, elsewhere, where } = uncategorisedParts(uncategorised)
    const has = n => `${n} ${n === 1 ? 'transaction has' : 'transactions have'} a category`
    const needed = !elsewhere ? has(here)
      : here ? `${has(here)}, and ${elsewhere} in ${where}`
        : `${elsewhere} ${elsewhere === 1 ? 'transaction' : 'transactions'} in ${where} ${elsewhere === 1 ? 'has' : 'have'} a category`
    return {
      text: `${name} can close once ${needed}.`,
      to: checkPath(month, uncategorised.other_months?.[0]),
      action: `Categorise ${all === 1 ? 'it' : 'them'}`,
    }
  }
  return null
}
