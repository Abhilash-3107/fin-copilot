import dayjs from 'dayjs'
import Amount from './Amount.jsx'
import PaymentLabel from './PaymentLabel.jsx'
import CategoryPill from './CategoryPill.jsx'
import { sourceLabel } from '../lib/sources.js'
import { useDevMode } from '../contexts/DevModeContext.jsx'
import { Checkbox, DataTable } from './ui'
import { useMediaQuery } from '../lib/useMediaQuery.js'

// Developer mode only: where the category came from and how sure the guess was, as the
// quiet second line of the Category cell. A hand label and a pair are facts, so a
// confidence beside either would read as a contradiction; a guess held back is not an
// answer, so it has none. Colour is for the rows that need a look.
function SourceLine({ source, confidence }) {
  const sure = confidence != null && Math.round(confidence * 100)
  const tone = confidence >= 0.8 ? 'text-muted' : confidence >= 0.5 ? 'text-warning' : 'text-negative'
  return (
    <span className="flex items-center gap-1 text-xs text-muted">
      <span>{sourceLabel(source)}</span>
      {sure !== false && (
        <>
          <span aria-hidden="true">·</span>
          <span className={`num ${tone}`}>{sure}%</span>
        </>
      )}
    </span>
  )
}

// The category of a transaction, and in developer mode where that came from.
function CategoryCell({ txn, ann }) {
  const devMode = useDevMode()
  // A guess held back is not an answer: no source or confidence of its own.
  const src = txn.waiting_on_pair ? 'pending' : (ann?.source ?? 'pending')
  const quiet = ann?.confidence == null || txn.waiting_on_pair || src === 'manual' || src === 'pair'
  return (
    <span className="flex flex-col items-start gap-0.5">
      <CategoryPill txn={txn} ann={ann} />
      {devMode && <SourceLine source={src} confidence={quiet ? null : ann.confidence} />}
    </span>
  )
}

// The list of transactions as a table that sorts, selects and opens from the keyboard:
// date, payee, category, amount. Under 1024px there is no room for them all beside the
// menu, so the category moves under the payee and the amount stays in view. Under 640px
// each row also folds into a card (the kit's stacked mode). The account is named under
// the payee when several are shown; the balance is on the transaction's own panel.
export default function TransactionTable({
  transactions, annotationMap = {}, activeId, onSelect,
  selectable = false, selected, onToggle, onToggleAll, selectAllRef, sort, order, onSort,
  showAccount = false,
}) {
  const compact = useMediaQuery('(max-width: 1023px)')
  const stacked = useMediaQuery('(max-width: 639px)')
  if (!transactions.length) return null

  const selectedCount = selectable ? transactions.filter(t => selected?.has(t.id)).length : 0
  const allSelected = selectedCount === transactions.length
  // A year is written only when a row is from another year than this one.
  const thisYear = String(new Date().getFullYear())
  const dateFormat = transactions.every(t => t.txn_date.startsWith(thisYear)) ? 'D MMM' : 'D MMM YY'
  const dateOf = txn => dayjs(txn.txn_date).format(dateFormat)

  const selectBox = txn => (
    <Checkbox aria-label="Select transaction" checked={!!selected?.has(txn.id)} onChange={() => onToggle(txn.id)} />
  )

  const columns = [
    selectable && {
      key: 'select',
      label: 'Select',
      // The checkbox sits in a box one text line tall, so it is level with the first line of the row.
      header: (
        <span className="flex h-5 items-center">
          <Checkbox
            ref={selectAllRef}
            aria-label="Select all"
            checked={allSelected}
            indeterminate={selectedCount > 0 && !allSelected}
            onChange={onToggleAll}
          />
        </span>
      ),
      // On a phone the checkbox is a 44px target at the card's top-left corner, level with the title's first
      // line, and the title is indented to clear it. It stays a cell of its own, so the payee's name is the
      // payee's alone.
      cell: txn => (stacked
        ? <label className="flex size-11 cursor-pointer items-center justify-center">{selectBox(txn)}</label>
        : <span className="flex h-5 items-center">{selectBox(txn)}</span>),
      valign: 'top',
      stackRole: 'lead',
      className: 'sm:w-10',
    },
    {
      key: 'date',
      header: 'Date',
      sortable: Boolean(onSort),
      // On a phone the date leads the line under the payee instead.
      cell: txn => (stacked ? null : <span className="whitespace-nowrap text-sm text-muted">{dateOf(txn)}</span>),
      stackHidden: true,
      className: 'sm:w-24',
    },
    {
      key: 'payee',
      header: 'Payee',
      rowHeader: true,
      stackRole: 'title',
      // The payee takes the room that is left and truncates, so the amount stays in view.
      className: 'font-normal! sm:w-full sm:max-w-0',
      cell: txn => (
        <>
          <PaymentLabel txn={txn} data-txn-id={txn.id} date={stacked ? dateOf(txn) : undefined} />
          {showAccount && <div className="truncate text-sm text-muted">{txn.account_label}</div>}
          {compact && <div className="mt-1"><CategoryCell txn={txn} ann={annotationMap[txn.id]} /></div>}
        </>
      ),
    },
    !compact && {
      key: 'category',
      header: 'Category',
      cell: txn => <div className="w-56"><CategoryCell txn={txn} ann={annotationMap[txn.id]} /></div>,
    },
    {
      key: 'amount',
      header: 'Amount',
      align: 'right',
      sortable: Boolean(onSort),
      stackRole: 'amount',
      className: 'whitespace-nowrap',
      // Money in carries a plus; money out is the figure alone.
      cell: txn => <Amount value={txn.amount} debitCredit={txn.debit_credit === 'credit' ? 'credit' : undefined} />,
    },
  ].filter(Boolean)

  return (
    <DataTable
      caption="Transactions"
      columns={columns}
      rows={transactions}
      rowKey={txn => txn.id}
      sort={onSort ? { key: sort, dir: order } : undefined}
      onSort={onSort}
      onRowClick={onSelect}
      selectedKey={activeId}
      stackBelow
      // From 1024 to 1279 the menu leaves less room: tighter cells keep the category in view.
      className="lg:max-xl:[&_td]:px-2 lg:max-xl:[&_th]:px-2"
    />
  )
}
