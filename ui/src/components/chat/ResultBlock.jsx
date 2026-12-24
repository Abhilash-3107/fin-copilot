import { useId } from 'react'
import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import Amount, { dotDigits, maskRupees } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'
import { count } from '../../lib/plural.js'
import { categoryName } from '../../lib/categoryName.js'

const inApp = link => typeof link === 'string' && link.startsWith('/') && !link.startsWith('//') && !link.startsWith('/\\')
const whole = value => (Number.isInteger(value) ? 0 : 2)

// Where a block's link goes, by the first part of its path. Anywhere else gets no link.
const PLACES = {
  transactions: 'See in Transactions', month: 'This month', 'money-map': 'Money Map',
  statements: 'Statements', people: 'People', check: 'Check',
}
const placeOf = link => (inApp(link) ? PLACES[link.split(/[/?#]/)[1]] : undefined)
const moneyIn = direction => direction === 'in' || direction === 'credit'

function Row({ name, note, amount, direction, decimals }) {
  return (
    <li className="flex min-h-11 items-center justify-between gap-4 border-t border-rule py-2">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className="text-[0.9375rem] text-ink"><bdi>{name}</bdi></p>
        {note && <p className="text-sm text-muted">{note}</p>}
      </div>
      <bdi dir="ltr" className="text-[0.9375rem]">
        <Amount value={amount} decimals={decimals} debitCredit={direction} />
      </bdi>
    </li>
  )
}

// The rows behind an answer, from the stored result and never from the model's words.
export default function ResultBlock({ block }) {
  const { hidden } = usePrivacy()
  const titleId = useId()
  const words = text => {
    const plain = plainDirection(text)
    return hidden ? maskRupees(plain) : plain
  }
  const payments = block.kind === 'payments'
  const place = placeOf(block.link)
  // A category is called as the Transactions list calls it, wherever it appears.
  const named = text => words(text.replaceAll('Uncategorized', categoryName('Uncategorized')))
  const title = plainDirection(block.title).replaceAll('Uncategorized', categoryName('Uncategorized'))
  return (
    <section aria-labelledby={titleId} className="mt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 pb-2">
        <h3 id={titleId} className="text-base font-medium text-ink [overflow-wrap:anywhere]"><bdi>{hidden ? dotDigits(title) : title}</bdi></h3>
        {payments && (
          <p className="text-sm text-muted">
            {count(block.count, 'transaction')}, total <Amount value={block.total} decimals={whole(block.total)} />
            {block.total_note && ` ${block.total_note}`}
          </p>
        )}
      </div>
      <ul>
        {block.rows.map((row, i) => (payments
          ? (
            <Row
              key={row.id}
              name={words(row.name)}
              note={`${dayjs(row.date).format('D MMM YYYY')}, ${named(row.category)}`}
              amount={row.amount}
              // As the Transactions list: money in has a plus, money out no sign.
              direction={moneyIn(row.direction) ? 'credit' : undefined}
            />
          )
          : <Row key={i} name={named(row.name)} note={row.count != null && count(row.count, 'transaction')} amount={row.amount} decimals={whole(row.amount)} />))}
      </ul>
      {(block.more > 0 || place) && (
        <div className="flex flex-wrap items-center gap-x-4 border-t border-rule pt-1 text-sm">
          {block.more > 0 && <p className="py-2 text-muted">{block.more} more</p>}
          {place && (
            <Link to={block.link} className="ml-auto rounded-control py-2 font-medium text-accent hover:underline pointer-coarse:min-h-11 pointer-coarse:content-center">
              {place}
            </Link>
          )}
        </div>
      )}
    </section>
  )
}
