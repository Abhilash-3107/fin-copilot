import { Fragment } from 'react'
import dayjs from 'dayjs'
import Amount from '../Amount.jsx'
import { monthName, nb } from '../../lib/months.js'

// The accountant's double rule under the final total: a closed month's Kept carries it.
export function KeptFigure({ value, closed }) {
  const figure = <Amount value={value} decimals={0} />
  return closed
    ? <span className="inline-block border-b-[5px] border-double border-ink pb-0.5" data-double-rule>{figure}</span>
    : figure
}

const NOT_SORTED = 'No category'
export const categoryLabel = name => (name === 'Uncategorized' ? NOT_SORTED : name)

function ordinal(n) {
  const rest = n % 100
  if (rest >= 11 && rest <= 13) return `${n}th`
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`
}

// Active monthly commitments, one row per payee (the four SIP legs of one platform are one
// commitment). Their total is the server's recurring_summary, so the header is the rows.
export function commitments(recurring) {
  const byName = new Map()
  for (const r of recurring.filter(r => r.active && r.cadence === 'monthly')) {
    const g = byName.get(r.name) ?? { name: r.name, amount: 0, units: 0, paid: 0, keys: [], paidOn: null, usualDay: r.usual_day, instead: [] }
    g.amount += r.amount
    g.units += 1
    g.keys.push(...r.keys)
    if (r.paid_on) {
      g.paid += 1
      if (!g.paidOn || r.paid_on > g.paidOn) g.paidOn = r.paid_on
    } else if (r.charged_instead) {
      g.instead.push(r.charged_instead)
    }
    byName.set(r.name, g)
  }
  return [...byName.values()].sort((a, b) => b.amount - a.amount)
}

// "Charged ₹799 on 5 Nov". A charge that several units name is said once. It is not plain text:
// the amount follows Hide amounts.
function chargedWords(charges) {
  const each = [...new Map(charges.map(c => [`${c.date} ${c.amount}`, c])).values()]
  return (
    <>
      Charged{' '}
      {each.map(({ amount, date }, i) => (
        <Fragment key={`${date} ${amount}`}>
          {i > 0 && (i === each.length - 1 ? ' and ' : ', ')}
          <Amount value={amount} decimals={Number.isInteger(amount) ? 0 : 2} /> {nb(`on ${dayjs(date).format('D MMM')}`)}
        </Fragment>
      ))}
    </>
  )
}

// `over` is true for a month that has ended: what was not paid then will not be, so it reads
// as not paid rather than still to come.
export function commitmentStatus(c, { over = false, month = null } = {}) {
  if (c.paid === c.units) return { paid: true, text: nb(`Paid ${dayjs(c.paidOn).format('D MMM')}`) }
  // Another amount went to this payee for every unit not paid: that is said, with no reason claimed.
  if (c.instead.length === c.units - c.paid) return { paid: false, text: chargedWords(c.instead) }
  if (over) {
    const name = month ? monthName(month) : 'the month'
    if (c.paid > 0) return { paid: false, text: `${c.paid} of ${c.units} paid in ${name}` }
    return { paid: false, text: `Not paid in ${name}` }
  }
  if (c.paid > 0) return { paid: false, text: `${c.paid} of ${c.units} paid, the rest around the ${ordinal(c.usualDay)}` }
  return { paid: false, text: `Still to come, around the ${ordinal(c.usualDay)}` }
}

// One line per account under the statements step, in words.
export function accountWords(a, month) {
  const name = monthName(month)
  const day = d => nb(dayjs(d).format('D MMM'))
  if (a.state === 'missing') return `No statement for ${name}`
  const covered = a.state === 'in' ? 'The whole month' : `${a.from && a.from !== `${month}-01` ? `From ${day(a.from)} ` : ''}${a.through ? `to ${day(a.through)}` : ''}`.trim()
  const check = a.balanced === true ? 'balances check out' : a.balanced === false ? 'a balance does not check out' : 'no balances to check'
  return `${covered}, ${check}`
}
