// The payee, and the note on the payment, as the lead of a payment. The API resolves the names: `payee` is this payment's, `payee_all`
// what every payment to the payee is called (use it for anything said about the
// whole group). A payment with no readable payee still arrives with its printed line.
export const payeeName = item => item.payee || item.raw_description
export const groupName = item => item.payee_all || payeeName(item)
// The server resolves the note: the one the user wrote on the payment, else the
// UPI note. Money out carries what the user typed in their payment app, which is
// theirs too; money in carries what the sender typed.
export const noteLabel = item => (item.note_is_yours || item.debit_credit !== 'credit' ? 'Your note' : 'Note')

export default function PayeeHeading({ item }) {
  return (
    <div className="min-w-0">
      <h2 title={payeeName(item)} className="line-clamp-2 break-words text-2xl font-medium leading-snug text-ink">{payeeName(item)}</h2>
      {item.note && (
        <p className="mt-1 break-words text-sm text-muted">
          {noteLabel(item)}: <span className="text-ink">{item.note}</span>
        </p>
      )}
    </div>
  )
}
