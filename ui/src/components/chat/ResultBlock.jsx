import { useId } from 'react'
import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import Amount, { dotDigits, maskRupees } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'
import { count } from '../../lib/plural.js'
import { categoryName } from '../../lib/categoryName.js'
import { cx } from '../ui/cx.js'
import { moneyIn } from './copy.js'

const inApp = link => typeof link === 'string' && link.startsWith('/') && !link.startsWith('//') && !link.startsWith('/\\')
const whole = value => (Number.isInteger(value) ? 0 : 2)

// Where a block's link goes, by the first part of its path. Anywhere else gets no link.
const PLACES = {
  transactions: 'See in Transactions', month: 'This month', 'money-map': 'Money Map',
  statements: 'Statements', people: 'People', check: 'Check',
}
const placeOf = link => (inApp(link) ? PLACES[link.split(/[/?#]/)[1]] : undefined)

const HEAD = 'border-b border-rule pb-2 pr-4 text-left text-sm font-normal text-muted last:pr-0'
const CELL = 'border-b border-rule py-2.5 pr-4 align-top last:pr-0'
const END = 'w-px whitespace-nowrap text-right tabular-nums'
// In a narrow column the date and the category go under the payee.
const WIDE_ONLY = '@max-[35rem]:hidden'

function Money({ amount, direction, decimals }) {
  return (
    <td className={cx(CELL, END)}>
      <bdi dir="ltr"><Amount value={amount} decimals={decimals} debitCredit={direction} /></bdi>
    </td>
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
  const link = place && (
    <Link to={block.link} className="ml-auto rounded-control py-2 font-medium text-accent hover:underline pointer-coarse:min-h-11 pointer-coarse:content-center">
      {place}
    </Link>
  )
  // The answer's own table holds these rows: only the way to them is added.
  if (block.in_answer) return place ? <div className="mt-1 flex text-sm">{link}</div> : null
  return (
    <section aria-labelledby={titleId} className="mt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 pb-3">
        <h3 id={titleId} className="text-base font-medium text-ink [overflow-wrap:anywhere]"><bdi>{hidden ? dotDigits(title) : title}</bdi></h3>
        {payments && (
          <p className="text-sm text-muted">
            {count(block.count, 'transaction')}, total <Amount value={block.total} decimals={whole(block.total)} />
            {block.total_note && ` ${block.total_note}`}
          </p>
        )}
      </div>
      <table aria-labelledby={titleId} className="w-full border-collapse text-[0.9375rem] leading-snug text-ink [overflow-wrap:anywhere]">
        <thead>
          <tr>
            {payments && <th scope="col" className={cx(HEAD, 'w-px whitespace-nowrap', WIDE_ONLY)}>Date</th>}
            <th scope="col" className={HEAD}>{payments ? 'Payee' : 'Name'}</th>
            {payments && <th scope="col" className={cx(HEAD, WIDE_ONLY)}>Category</th>}
            <th scope="col" className={cx(HEAD, END)}>Amount</th>
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, i) => {
            if (!payments) {
              return (
                <tr key={i}>
                  <td className={CELL}>
                    <bdi>{named(row.name)}</bdi>
                    {row.count != null && <span className="block text-sm text-muted">{count(row.count, 'transaction')}</span>}
                  </td>
                  <Money amount={row.amount} decimals={whole(row.amount)} />
                </tr>
              )
            }
            const date = dayjs(row.date).format('D MMM YYYY')
            return (
              <tr key={row.id}>
                <td className={cx(CELL, 'whitespace-nowrap text-muted', WIDE_ONLY)}>{date}</td>
                <td className={CELL}>
                  <bdi>{words(row.name)}</bdi>
                  <span className="hidden text-sm text-muted @max-[35rem]:block">{date}, {named(row.category)}</span>
                </td>
                <td className={cx(CELL, 'text-muted', WIDE_ONLY)}>{named(row.category)}</td>
                {/* As the Transactions list: money in has a plus, money out no sign. */}
                <Money amount={row.amount} direction={moneyIn(row.direction) ? 'credit' : undefined} />
              </tr>
            )
          })}
        </tbody>
      </table>
      {(block.more > 0 || place) && (
        <div className="flex flex-wrap items-center gap-x-4 pt-1 text-sm">
          {block.more > 0 && <p className="py-2 text-muted">{block.more} more</p>}
          {link}
        </div>
      )}
    </section>
  )
}
