import Amount from '../Amount.jsx'
import { joinWords } from '../../lib/plural.js'
import { categoryLabel, monthWords } from './words.js'

const Money = ({ value }) => <Amount value={value} decimals={0} />

// The server says what stands out and with which numbers; the words are built here. Never a
// judgement: what changed, and what it adds up to.
function words(finding, { latest, invests }) {
  if (finding.type === 'rising') {
    return {
      title: `${categoryLabel(finding.label)} has gone up`,
      detail: <><Money value={finding.recent} /> a month lately, up from <Money value={finding.earlier} /></>,
    }
  }
  if (finding.type === 'unusual_month') {
    const names = finding.rows.map(r => (r.key === 'paid_back' ? 'fewer refunds' : categoryLabel(r.label)))
    return {
      title: <>{monthWords(finding.month, latest)} was <Money value={finding.difference} /> above average</>,
      detail: names.length > 0 ? `Mostly ${joinWords(names)}` : 'Compared with your average month',
    }
  }
  return {
    title: <><Money value={finding.monthly} /> repeats every month</>,
    detail: <><Money value={finding.yearly} /> a year{invests ? ', not counting investments' : ''}</>,
  }
}

// At most three, each a button that shows its evidence.
export default function Findings({ findings, latest, invests, onShow }) {
  if (findings.length === 0) return null
  return (
    <div role="group" aria-label="What stands out" className="grid gap-3 lg:grid-flow-col lg:auto-cols-fr lg:gap-4">
      {findings.map(f => {
        const { title, detail } = words(f, { latest, invests })
        return (
          <button
            key={f.type}
            type="button"
            onClick={() => onShow(f)}
            className="flex cursor-pointer flex-col justify-start rounded-panel bg-tint px-5 py-4 text-left ring-accent ring-inset hover:ring-1"
          >
            <span className="font-medium text-ink">{title}</span>
            <span className="text-sm text-muted">{detail}</span>
          </button>
        )
      })}
    </div>
  )
}
