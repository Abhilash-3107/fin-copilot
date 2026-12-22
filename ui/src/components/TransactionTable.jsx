import dayjs from 'dayjs'
import Amount from './Amount.jsx'
import PaymentLabel from './PaymentLabel.jsx'
import CategoryPill from './CategoryPill.jsx'
import { sourceLabel } from '../lib/sources.js'
import { useDevMode } from '../contexts/DevModeContext.jsx'
import { Checkbox, DataTable } from './ui'
import { useMediaQuery } from '../lib/useMediaQuery.js'

// Where the category came from and how sure the guess was, as the quiet second line of
// the Category cell. A hand label and a pair are facts, so a confidence beside either
// would read as a contradiction; a guess held back is not an answer, so it has none.
// Colour is for the rows that need a look: below 80% is warning, below 50% negative.
function SourceLine({ source, confidence }) {
  const devMode = useDevMode()
  // Which stage labelled it and how sure it was are internals (dev mode). Whether it is still to sort is not.
  if (!devMode) return source === 'pending' ? <span className="text-xs text-muted">{sourceLabel(source)}</span> : null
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

// The category of a payment, and under it where that came from and how sure the guess was.
function CategoryCell({ txn, ann, inline = false }) {
  // A guess held back is not an answer: the row reads as not sorted, with no source or confidence of its own.
  const src = txn.waiting_on_pair ? 'pending' : (ann?.source ?? 'pending')
  const quiet = ann?.confidence == null || txn.waiting_on_pair || src === 'manual' || src === 'pair'
  return (
    <span className={inline ? 'flex flex-wrap items-center gap-x-2 gap-y-0.5' : 'flex flex-col items-start gap-0.5'}>
      {ann && <CategoryPill txn={txn} ann={ann} />}
      <SourceLine source={src} confidence={quiet ? null : ann.confidence} />
    </span>
  )
}

// The ledger as a table that sorts, selects and opens from the keyboard. Under 1024px there
// is no room for every column beside the sidebar, so the category and the account move under
// the payee and the amount stays in view. Under 640px each row also folds into a card (the
// kit's stacked mode) of three lines: the checkbox and payee with the amount, the date and
// note beneath, then the category.
export default function TransactionTable({
  transactions, annotationMap = {}, activeId, onSelect,
  selectable = false, selected, onToggle, onToggleAll, selectAllRef, sort, order, onSort,
  showAccount = false, showBalance = false,
}) {
  const compact = useMediaQuery('(max-width: 1023px)')
  const stacked = useMediaQuery('(max-width: 639px)')
  if (!transactions.length) return null

  const selectedCount = selectable ? transactions.filter(t => selected?.has(t.id)).length : 0
  const allSelected = selectedCount === transactions.length

  const selectBox = txn => (
    <Checkbox aria-label="Select payment" checked={!!selected?.has(txn.id)} onChange={() => onToggle(txn.id)} />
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
      cell: txn => (stacked ? null : <span className="whitespace-nowrap text-muted">{dayjs(txn.txn_date).format('DD MMM YY')}</span>),
      stackHidden: true,
    },
    {
      key: 'payee',
      header: 'Payee',
      rowHeader: true,
      stackRole: 'title',
      // Compact: the payee takes the room that is left and truncates, so the amount stays in view.
      className: compact ? 'sm:w-full sm:max-w-0' : 'max-w-[28rem]',
      cell: txn => {
        const label = (
          <>
            <PaymentLabel txn={txn} data-txn-id={txn.id} date={stacked ? dayjs(txn.txn_date).format('DD MMM YY') : undefined} />
            {compact && (
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <CategoryCell txn={txn} ann={annotationMap[txn.id]} inline />
                {showAccount && <span className="text-xs text-muted">{txn.account_label}</span>}
              </div>
            )}
          </>
        )
        return label
      },
    },
    showAccount && !compact && {
      key: 'account',
      header: 'Account',
      cell: txn => <span className="whitespace-nowrap text-xs text-muted">{txn.account_label}</span>,
    },
    {
      key: 'amount',
      header: 'Amount',
      align: 'right',
      sortable: Boolean(onSort),
      stackRole: 'amount',
      className: 'whitespace-nowrap font-medium',
      cell: txn => <Amount value={txn.amount} debitCredit={txn.debit_credit} />,
    },
    showBalance && !compact && {
      key: 'balance',
      header: 'Balance',
      align: 'right',
      className: 'whitespace-nowrap text-xs text-muted',
      cell: txn => (txn.running_balance != null ? <Amount value={txn.running_balance} tone="neutral" /> : '-'),
    },
    !compact && {
      key: 'category',
      header: 'Category',
      cell: txn => <CategoryCell txn={txn} ann={annotationMap[txn.id]} />,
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
      // From 1024 to 1279 the sidebar leaves 736 to 992px for six columns: tighter cells keep the category in view.
      className="lg:max-xl:[&_td]:px-2 lg:max-xl:[&_th]:px-2"
    />
  )
}
