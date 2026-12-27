import { payeeName, groupName } from '../components/PayeeHeading.jsx'

// How Check groups what is waiting when there is a lot of it: one row per payee and
// category, so one answer never covers money going both ways or two different categories.

// A guess of Uncategorized, or no guess at all, is not an answer to vouch for.
export const isRealCategory = category => !!category && category !== 'Uncategorized'

export const sameAnswer = (a, b) =>
  a.group_key === b.group_key && (a.category ?? '') === (b.category ?? '') && (a.subcategory ?? '') === (b.subcategory ?? '')

// The server's line for a weak guess (WEAK_GUESS_BELOW in pipeline/suggestions.py).
const WEAK_BELOW = 0.5

// Worth confirming without reading each: a real, firm guess about a business, with nothing
// else the card would ask (a possible transfer between one's own accounts).
function fairlySure(item) {
  return isRealCategory(item.category) && item.category !== 'Unknown' && item.subcategory !== 'Unknown'
    && item.payee_kind !== 'person' && (item.confidence ?? 0) >= WEAK_BELOW
    && !(item.suggestions ?? []).some(s => s.pair_with)
}

// A reason is shown on the list only when it tells the person something: their own earlier
// answer, a rule, a known payee. What a model says about a payment does not.
const TELLS = /^(You(r)? |Remembered payee|Similar to .+, which you|Matches |\d+ similar transactions? you )/

function reasonOf(item) {
  if (!isRealCategory(item.category)) return null
  if ((item.suggestions ?? []).some(s => s.pair_with)) return 'Could be a transfer between your own accounts'
  const guess = (item.suggestions ?? []).find(s => s.category === item.category)
  return [guess?.why, guess?.reason].find(line => line && TELLS.test(line)) ?? null
}

// The bank's name for the payee, where the name shown is another: two rows called Zomato may be
// printed ZOMATO LTD and ETERNAL LIMITED. Not where the person chose the name themselves.
const letters = text => (text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
function printedOf(item, name) {
  if (item.payee_name || item.display_name) return null
  const [bank, shown] = [letters(item.printed), letters(name)]
  return !bank || bank.includes(shown) || shown.includes(bank) ? null : item.printed
}

export function checkGroups(queue) {
  const groups = []
  for (const item of queue) {
    const group = groups.find(g => sameAnswer(g.items[0], item))
    if (group) group.items.push(item)
    else groups.push({ items: [item] })
  }
  return groups.map(({ items }) => {
    const [first] = items
    const pair = items.some(it => (it.suggestions ?? []).some(s => s.pair_with))
    const name = items.length > 1 ? groupName(first) : payeeName(first)
    return {
      key: `${first.group_key}|${first.category ?? ''}|${first.subcategory ?? ''}`,
      name,
      printed: printedOf(first, name),
      items,
      total: items.reduce((t, it) => t + Math.abs(it.amount), 0),
      category: isRealCategory(first.category) ? first.category : null,
      // Agreeing from the list is offered only where the row says all there is to agree to.
      canAgree: isRealCategory(first.category) && !pair,
      sure: items.every(fairlySure),
      reason: reasonOf(first),
    }
  })
}
