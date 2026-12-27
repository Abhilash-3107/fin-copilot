import dayjs from 'dayjs'
import { dotDigits, formatRupees, HIDDEN_FIGURE, maskRupees } from '../Amount.jsx'
import { plainDirection } from '../../lib/bidi.js'
import { categoryName } from '../../lib/categoryName.js'

export const moneyIn = direction => direction === 'in' || direction === 'credit'

// The rows under an answer, as tab-separated lines. Hidden amounts stay hidden in them.
function rows(block, hidden) {
  const words = text => {
    const plain = plainDirection(text).replaceAll('Uncategorized', categoryName('Uncategorized'))
    return hidden ? maskRupees(plain) : plain
  }
  const money = (value, direction) => (hidden ? HIDDEN_FIGURE : formatRupees(value, { debitCredit: direction, decimals: Number.isInteger(value) && !direction && block.kind !== 'payments' ? 0 : 2 }))
  const lines = block.rows.map(row => (block.kind === 'payments'
    ? [dayjs(row.date).format('D MMM YYYY'), words(row.name), words(row.category), money(row.amount, moneyIn(row.direction) ? 'credit' : undefined)]
    : [words(row.name), row.count != null && row.count, money(row.amount)]).filter(part => part !== false).join('\t'))
  const title = words(block.title)
  return [hidden ? dotDigits(title) : title, ...lines, block.more > 0 && `${block.more} more`].filter(Boolean).join('\n')
}

// An answer as it is copied: its words as they were written, then the figures no result
// holds, then the rows.
export function answerText(message, hidden) {
  const show = text => (hidden ? dotDigits(plainDirection(text)) : plainDirection(text))
  const unfound = (message.figures ?? []).filter(f => !f.found).map(f => show(message.text.slice(f.start, f.end)))
  return [
    show(message.text),
    unfound.length > 0 && `Not found in your transactions: ${unfound.join(', ')}`,
    ...(message.blocks ?? []).filter(b => b.rows && !b.in_answer).map(b => rows(b, hidden)),
  ].filter(Boolean).join('\n\n')
}

// Puts words on the clipboard. Over plain HTTP from another machine there is no clipboard
// API, so the old way is tried then.
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const field = document.createElement('textarea')
    field.value = text
    field.style.cssText = 'position:fixed;opacity:0'
    const home = document.activeElement?.closest('dialog') ?? document.body
    home.append(field)
    field.select()
    const done = document.execCommand('copy')
    field.remove()
    if (!done) throw new Error('Could not copy')
  }
}
