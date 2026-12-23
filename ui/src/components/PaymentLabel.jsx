import { Fragment } from 'react'

// A payment as a list row names it: the payee in ink, and on one quiet line beneath it
// the note and, where several accounts are shown, the account. How it was paid is on the
// transaction's own panel. The server resolves the
// name (the user's rename, the sorted merchant, the payee as printed, or the
// printed line when nothing parsed), so a row never derives one itself and
// never comes out empty. The printed line itself is on the payment's panel.
// A payment paired with one in another of the user's accounts says so first, in
// the server's words ("Moved to SBI savings"): it is not spending or income.
// A list with no column for the date or the category (a narrow screen) passes them as `date`
// and `lead`, to start the line beneath: a row stays two lines at every width. The date is
// first, so it is never the part that is cut off.
export function PaymentDetail({ txn, lead, date, account, className = '' }) {
  const detail = [txn.note, account].filter(Boolean).join(' · ')
  const parts = [
    date,
    // In a line of text, so that a long category is cut with an ellipsis like the rest.
    lead && <span key="lead" className="[&_span]:inline [&>span]:inline [&_svg]:mr-1.5 [&_svg]:inline [&_svg]:align-text-bottom">{lead}</span>,
    txn.transfer && <span key="transfer" className="font-medium text-ink">{txn.transfer.text}</span>,
    detail,
  ].filter(Boolean)
  if (!parts.length) return null
  return (
    <div className={`min-w-0 truncate text-sm text-muted ${className}`}>
      {parts.map((part, i) => <Fragment key={i}>{i > 0 && ' · '}{part}</Fragment>)}
    </div>
  )
}

// `second={false}` leaves the line beneath to the caller.
export default function PaymentLabel({ txn, lead, date, account, second = true, className = '', ...rest }) {
  return (
    <div {...rest} className={`min-w-0 ${className}`}>
      <div className="truncate text-ink">{txn.payee || txn.raw_description}</div>
      {second && <PaymentDetail txn={txn} lead={lead} date={date} account={account} />}
    </div>
  )
}
