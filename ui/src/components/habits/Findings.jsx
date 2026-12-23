import Amount from '../Amount.jsx'
import { joinWords } from '../../lib/plural.js'
import { cx } from '../ui/cx.js'
import { categoryLabel, monthWords, recentWords } from './words.js'

const Money = ({ value }) => <Amount value={value} decimals={0} />

// The server says what stands out and with which numbers; the words are built here. Never a
// judgement: what changed, and what it adds up to.
function words(finding, { compared, invests }) {
  if (finding.type === 'rising') {
    return {
      title: `${categoryLabel(finding.label)} has gone up`,
      detail: <><Money value={finding.recent} /> a month in {recentWords(compared)}, up from <Money value={finding.earlier} /></>,
    }
  }
  if (finding.type === 'unusual_month') {
    const names = finding.rows.map(r => categoryLabel(r.label))
    return {
      title: <>{monthWords(finding.month)} was <Money value={finding.difference} /> above average</>,
      detail: names.length > 0 ? `Mostly ${joinWords(names)}` : null,
    }
  }
  return {
    title: <><Money value={finding.monthly} /> repeats every month</>,
    detail: <><Money value={finding.yearly} /> a year{invests ? ', not counting investments' : ''}</>,
  }
}

// At most three, each a button that shows its evidence.
export default function Findings({ findings, compared, invests, chosen, onShow }) {
  if (findings.length === 0) return null
  return (
    <div role="group" aria-label="What stands out" className="grid grid-cols-1 gap-3 lg:grid-flow-col lg:grid-cols-none lg:auto-cols-fr lg:gap-4">
      {findings.map(f => {
        const { title, detail } = words(f, { compared, invests })
        return (
          <button
            key={f.type}
            type="button"
            aria-current={chosen === f.type || undefined}
            onClick={() => onShow(f)}
            className={cx(
              'flex min-w-0 cursor-pointer flex-col justify-start break-words rounded-panel bg-tint px-5 py-4 text-left ring-accent ring-inset',
              chosen === f.type ? 'ring-2' : 'hover:ring-1',
            )}
          >
            <span className="font-medium text-ink">{title}</span>
            {detail && <span className="text-sm text-muted">{detail}</span>}
          </button>
        )
      })}
    </div>
  )
}
