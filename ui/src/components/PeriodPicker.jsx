import dayjs from 'dayjs'
import { usePeriod, ALL_TIME } from '../contexts/PeriodContext.jsx'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import { Select } from './ui'

// Which month Transactions lists, or all of them. The period is shared: the month chosen
// on This month (MonthPicker) is the one this opens on, and the other way round.
export default function PeriodPicker({ className = 'w-44 max-w-full' }) {
  const { month, setMonth, months } = usePeriod()
  const { isClosed } = useMonthStates()

  return (
    <div className={className}>
      <Select value={month ?? ALL_TIME} onChange={e => setMonth(e.target.value)} aria-label="Period">
        <option value={ALL_TIME}>All time</option>
        {months.map(m => (
          <option key={m} value={m}>{dayjs(m).format('MMM YYYY')}{isClosed(m) ? ' (closed)' : ''}</option>
        ))}
      </Select>
    </div>
  )
}
