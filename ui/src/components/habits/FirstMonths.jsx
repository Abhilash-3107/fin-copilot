import { Link } from 'react-router-dom'
import { Button, Card } from '../ui'
import { cx } from '../ui/cx.js'
import { monthWords } from './words.js'

const COMING = [
  ['What is creeping up', 'Categories that keep growing'],
  ['What repeats', 'Rent, bills and subscriptions, for the year'],
  ['Where you go most', 'How often, and what it adds up to'],
  ['What made a month unusual', 'Compared with your normal month'],
]

// Too little to show habits from: what is coming, and how to get there.
export default function FirstMonths({ months }) {
  const whole = months.filter(m => m.status === 'complete')
  const added = months.filter(m => m.status !== 'missing')
  const first = (whole.at(-1) ?? added.at(-1))?.month
  const steps = [
    first ? { title: monthWords(first), sub: 'Added', done: true } : { title: 'First month', sub: 'Where it went' },
    { title: 'Second month', sub: 'Compare the two' },
    { title: 'Third month', sub: 'What changed' },
    { title: 'Fourth month', sub: 'Habits' },
  ]
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)] lg:gap-6">
      <Card className="flex flex-col">
        <h2 className="font-medium text-ink">Your habits show up after four months</h2>
        <p className="text-muted">One month tells you where the money went. Three show what changed, and four your habits.</p>
        <div className="@container mb-7 mt-7">
        <ol className="grid grid-cols-2 gap-3 @min-[28rem]:grid-cols-4">
          {steps.map(s => (
            <li key={s.title} className={cx('min-w-0 border-t-[3px] pt-2', s.done ? 'border-accent text-ink' : 'border-rule text-muted')}>
              <span data-step-name className="block">{s.title}</span>
              <span className="block text-sm text-muted">{s.sub}</span>
            </li>
          ))}
        </ol>
        </div>
        {added.length > 0 && whole.length === 0 && (
          <p className="mb-2 text-muted">A month counts once it is over and the statements of each account in it cover all of it.</p>
        )}
        <p className="mb-6 text-ink">Older statements count too, so you can add them today.</p>
        <div className="mt-auto flex flex-wrap gap-2">
          <Button as={Link} variant="primary" to="/add">Add statements</Button>
          {first && <Button as={Link} to={`/money-map/${first}`}>See {monthWords(first)}</Button>}
        </div>
      </Card>
      <Card as="section" aria-labelledby="coming">
        <h2 id="coming" className="mb-3 font-medium text-ink">What you will see here</h2>
        <ul>
          {COMING.map(([title, sub]) => (
            <li key={title} className="border-t border-rule py-3">
              <p className="text-ink">{title}</p>
              <p className="text-sm text-muted">{sub}</p>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  )
}
