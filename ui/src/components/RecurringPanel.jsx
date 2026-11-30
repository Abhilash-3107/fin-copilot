import { useNavigate } from 'react-router-dom'
import dayjs from 'dayjs'
import Amount from './Amount.jsx'
import Block from './Block.jsx'
import { DataTable, Pill } from './ui'
import { cx } from './ui/cx.js'
import { txnFilterPath } from '../lib/txnLink.js'
import { useLedger } from '../contexts/LedgerContext.jsx'

// The committed-money panel on Money Map. Fed by the server's recurrence
// detection (insights.recurring): charges of the same amount from the same
// counterparty across months - SIPs, subscriptions, rent-like transfers.
// The header is the server's recurring_summary and is exactly the active
// monthly rows listed first; irregular and stopped charges follow under their
// own headings and are not in it.
export default function RecurringPanel({ items = [], summary = { monthly_total: 0, count: 0 } }) {
  const navigate = useNavigate()
  const { accountId } = useLedger()
  // By the key the row was grouped on, never by its name: a name is only a label.
  const open = item => navigate(txnFilterPath({ payeeKeys: item.keys, account: accountId }), { state: { payeeName: item.name } })

  const monthly = items.filter(i => i.active && i.cadence === 'monthly')
  const irregular = items.filter(i => i.active && i.cadence !== 'monthly')
  const stopped = items.filter(i => !i.active)

  // A stopped charge reads quieter than a running one.
  const quiet = item => cx(!item.active && 'text-muted')
  const columns = [
    { key: 'name', header: 'Payee', rowHeader: true, stackRole: 'title', cell: item => <span className={quiet(item)}>{item.name}</span> },
    { key: 'category', header: 'Category', cell: item => item.category && <Pill>{item.category}</Pill> },
    {
      key: 'cadence', header: 'How often',
      cell: item => <span className="text-muted">{item.cadence === 'monthly' ? 'Monthly' : `${item.months_seen}× seen`}</span>,
    },
    { key: 'last', header: 'Last paid', cell: item => <span className="whitespace-nowrap text-muted">last {dayjs(item.last_date).format('DD MMM')}</span> },
    {
      key: 'amount', header: 'Amount', align: 'right', stackRole: 'amount',
      cell: item => <Amount value={item.amount} decimals={0} className={quiet(item)} />,
    },
  ]
  const table = (caption, rows) => (
    <DataTable
      caption={caption}
      columns={columns}
      rows={rows}
      rowKey={item => `${item.keys[0]}-${item.amount}`}
      onRowClick={open}
      stackBelow
    />
  )
  const subheading = text => <h3 className="px-5 pb-1 pt-4 text-sm text-muted">{text}</h3>

  return (
    <Block
      title="Recurring and subscriptions"
      meta={summary.count > 0 && (
        <span>
          <Amount value={summary.monthly_total} decimals={0} className="font-medium text-ink" />
          <span>/mo across {summary.count}</span>
        </span>
      )}
    >
      {items.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-muted">
          No recurring charges detected yet - they surface once a payee bills you across a few months.
        </p>
      ) : (
        <>
          {monthly.length > 0 && table('Monthly charges', monthly)}
          {irregular.length > 0 && (
            <>
              {subheading('Regular but not monthly - not in the monthly total')}
              {table('Regular but not monthly', irregular)}
            </>
          )}
          {stopped.length > 0 && (
            <>
              {subheading('Stopped')}
              {table('Stopped charges', stopped)}
            </>
          )}
        </>
      )}
    </Block>
  )
}
