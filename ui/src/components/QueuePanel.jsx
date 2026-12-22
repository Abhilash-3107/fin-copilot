import { useEffect, useRef } from 'react'
import { Check, CircleDashed, SkipForward } from 'lucide-react'
import dayjs from 'dayjs'
import Amount from './Amount.jsx'
import { payeeName } from './PayeeHeading.jsx'

// How each payment stands, as a mark and as words (the mark is never the only signal).
const STATE = {
  done: { Icon: Check, words: 'Sorted', tone: 'text-positive' },
  skipped: { Icon: SkipForward, words: 'Set aside', tone: 'text-muted' },
  waiting: { Icon: CircleDashed, words: 'Waiting', tone: 'text-faint' },
}

// The sort queue in a compressed form: one line per payment with its payee, date, amount and
// state. The one on screen is marked and kept in view; a click jumps to any other. It shows
// nothing about how a payment was labelled.
export default function QueuePanel({ entries, currentId, onJump }) {
  const listRef = useRef(null)

  useEffect(() => {
    listRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [currentId])

  return (
    <ol ref={listRef} aria-label="Payments in this session" className="grid gap-0.5">
      {entries.map(({ item, state }) => {
        const { Icon, words, tone } = STATE[state]
        const current = item.transaction_id === currentId
        return (
          <li key={item.transaction_id} className="min-w-0">
            <button
              type="button"
              aria-current={current ? 'true' : undefined}
              onClick={() => onJump(item.transaction_id)}
              className={`flex min-h-9 w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-sm pointer-coarse:min-h-11 ${current ? 'bg-active text-ink' : 'text-muted hover:bg-raised hover:text-ink'}`}
            >
              <Icon size={14} aria-hidden="true" className={`shrink-0 ${tone}`} />
              <span className="sr-only">{words}: </span>
              <span title={payeeName(item)} className={`min-w-0 flex-1 truncate ${current ? 'font-medium text-ink' : ''}`}>{payeeName(item)}</span>
              <span className="num w-12 shrink-0 text-xs text-faint">{dayjs(item.txn_date).format('DD MMM')}</span>
              <Amount value={item.amount} debitCredit={item.debit_credit} decimals={0} className="min-w-[4.75rem] shrink-0 whitespace-nowrap text-right text-xs text-muted" />
            </button>
          </li>
        )
      })}
    </ol>
  )
}
