import dayjs from 'dayjs'
import { usePeriod, ALL_TIME } from '../contexts/PeriodContext.jsx'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import { Select } from './ui'

// The single month selector shared across This month and
// the Ledger. Whatever the user picks follows them between those pages.
//
// Month screens (This month) pass allowAll={false}: they answer "how
// was this month", so "All time" is not offered, and if the shared period is
// All time when the user arrives they show the latest month and the picker
// says so, never a value the data does not honour. They pass `shown` (the
// month the page is displaying) and `months` (every month the server reports,
// ascending) so the options and the value come from the data itself, not from
// statement metadata that can disagree with it.
export default function PeriodPicker({ className = 'w-44 max-w-full', allowAll = true, shown, months: dataMonths, onPick }) {
  const { month, setMonth, months: ledgerMonths } = usePeriod()
  const { isClosed } = useMonthStates()
  const months = dataMonths ? [...dataMonths].reverse() : ledgerMonths
  const chosen = month && month !== ALL_TIME ? month : null
  let value
  if (allowAll) value = month ?? ALL_TIME
  else if (chosen && months.includes(chosen)) value = chosen
  else if (shown && months.includes(shown)) value = shown
  else value = months[0] ?? ''

  return (
    <div className={className}>
      <Select value={value} onChange={e => { setMonth(e.target.value); onPick?.(e.target.value) }} aria-label="Period">
        {allowAll && <option value={ALL_TIME}>All time</option>}
        {months.map(m => (
          <option key={m} value={m}>{dayjs(m).format('MMM YYYY')}{isClosed(m) ? ' (closed)' : ''}</option>
        ))}
      </Select>
    </div>
  )
}
