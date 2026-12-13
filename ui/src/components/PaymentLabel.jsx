import { Fragment } from 'react'

// A payment as a list row names it: the payee in ink, and beneath it in muted text
// the user's own UPI note and the channel it moved on. The server resolves the
// name (the user's rename, the sorted merchant, the payee as printed, or the
// printed line when nothing parsed), so a row never derives one itself and
// never comes out empty. The printed line itself is on the payment's panel.
// A payment paired with one in another of the user's accounts says so first, in
// the server's words ("Moved to SBI savings"): it is not spending or income.
// A list with no column for the date (a phone) passes it as `date`, to lead the line beneath.
export default function PaymentLabel({ txn, date, className = '', ...rest }) {
  const detail = [txn.note, txn.channel].filter(Boolean).join(' · ')
  const parts = [
    date,
    txn.transfer && <span key="transfer" className="font-medium text-ink">{txn.transfer.text}</span>,
    detail,
  ].filter(Boolean)
  return (
    <div {...rest} className={`min-w-0 ${className}`}>
      <div className="truncate text-ink">{txn.payee || txn.raw_description}</div>
      {parts.length > 0 && (
        <div className="truncate text-xs text-muted">
          {parts.map((part, i) => <Fragment key={i}>{i > 0 && ' · '}{part}</Fragment>)}
        </div>
      )}
    </div>
  )
}
