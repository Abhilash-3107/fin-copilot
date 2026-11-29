import dayjs from 'dayjs'
import Amount from './Amount.jsx'
import PaymentLabel from './PaymentLabel.jsx'
import CategoryPill from './CategoryPill.jsx'
import { sourceLabel } from '../lib/sources.js'
import { Checkbox, DataTable } from './ui'
import { useMediaQuery } from '../lib/useMediaQuery.js'

// Where the category came from and how sure the guess was, as the quiet second line of
// the Category cell. A hand label and a pair are facts, so a confidence beside either
// would read as a contradiction; a guess held back is not an answer, so it has none.
// Colour is for the rows that need a look: below 80% is warning, below 50% negative.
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

// The category of a payment, and under it where that came from and how sure the guess was.
function CategoryCell({ txn, ann }) {
  // A guess held back is not an answer: the row reads as not sorted, with no source or confidence of its own.
  const src = txn.waiting_on_pair ? 'pending' : (ann?.source ?? 'pending')
  const quiet = ann?.confidence == null || txn.waiting_on_pair || src === 'manual' || src === 'pair'
  return (
    <span className="flex flex-col items-start gap-0.5">
      {ann && <CategoryPill txn={txn} ann={ann} />}
      <SourceLine source={src} confidence={quiet ? null : ann.confidence} />
    </span>
  )
}

// The ledger as a table that sorts, selects and opens from the keyboard. Under 640px each
// row folds into a card (the kit's stacked mode): payee and amount first, then the rest.
// From 640 to 1023px there is no room for every column beside the sidebar, so the category
// and the account move under the payee and the amount stays in view.
export default function TransactionTable({
  transactions, annotationMap = {}, activeId, onSelect,
  selectable = false, selected, onToggle, onToggleAll, sort, order, onSort,
  showAccount = false, showBalance = false,
}) {
  const compact = useMediaQuery('(min-width: 640px) and (max-width: 1023px)')
  if (!transactions.length) return null

  const selectedCount = selectable ? transactions.filter(t => selected?.has(t.id)).length : 0
  const allSelected = selectedCount === transactions.length

  const columns = [
    selectable && {
      key: 'select',
      label: 'Select',
      header: (
        <Checkbox
          aria-label="Select all"
          checked={allSelected}
          indeterminate={selectedCount > 0 && !allSelected}
          onChange={onToggleAll}
        />
      ),
      cell: txn => <Checkbox aria-label="Select payment" checked={!!selected?.has(txn.id)} onChange={() => onToggle(txn.id)} />,
      className: 'sm:w-10 align-middle!',
    },
    {
      key: 'date',
      header: 'Date',
      sortable: Boolean(onSort),
      cell: txn => <span className="whitespace-nowrap text-muted">{dayjs(txn.txn_date).format('DD MMM YY')}</span>,
    },
    {
      key: 'payee',
      header: 'Payee',
      rowHeader: true,
      stackRole: 'title',
      // Compact: the payee takes the room that is left and truncates, so the amount stays in view.
      className: compact ? 'sm:w-full sm:max-w-0' : 'max-w-[28rem]',
      cell: txn => (
        <>
          <PaymentLabel txn={txn} data-txn-id={txn.id} />
          {compact && (
            <div className="mt-1.5">
              <CategoryCell txn={txn} ann={annotationMap[txn.id]} />
              {showAccount && <span className="mt-0.5 block text-xs text-muted">{txn.account_label}</span>}
            </div>
          )}
        </>
      ),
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
    />
  )
}
