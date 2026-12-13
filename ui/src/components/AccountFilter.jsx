import { useLedger } from '../contexts/LedgerContext.jsx'
import { Select } from './ui'

// The account the Dashboard, Money Map and Transactions look at: every account, or
// one. Shared like the period is, so it follows the user between those pages. It is
// there only when there is a choice to make (two accounts or more). `className` sizes
// the box it sits in.
export default function AccountFilter({ className = 'w-56 max-w-full' }) {
  const { accounts, multiple, accountId, setAccountId } = useLedger()
  if (!multiple) return null
  return (
    <div className={className}>
      <Select value={accountId} onChange={e => setAccountId(e.target.value)} aria-label="Account">
        <option value="">All accounts</option>
        {accounts.map(a => (
          <option key={a.id} value={a.id}>{a.account_label}</option>
        ))}
      </Select>
    </div>
  )
}
