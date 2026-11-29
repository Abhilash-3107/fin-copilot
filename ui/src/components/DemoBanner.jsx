import { Sparkles } from 'lucide-react'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { Button } from './ui'
import RemoveSampleData from './RemoveSampleData.jsx'

const strip = 'flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-border bg-raised px-4 py-2 text-sm text-ink'

// The persistent strip above every page while the ledger holds sample data.
// On the hosted demo instance it is the local-first promise stated plainly:
// this box holds sample data and can't accept real statements - the API blocks
// them, not just the UI. On your own install it says the same about the sample
// ledger and offers the way out.
export default function DemoBanner() {
  const { hosted, removable, mixed } = useDemoData()

  if (hosted) {
    return (
      <div className={strip}>
        <Sparkles size={14} aria-hidden="true" className="shrink-0 text-muted" />
        <span>Sample data. You can't add your own statements to this demo.</span>
        <Button
          as="a"
          size="sm"
          href="https://github.com/Abhilash-3107/fin-copilot#finance-copilot"
          target="_blank"
          rel="noreferrer"
        >
          Run it locally
        </Button>
      </div>
    )
  }
  if (!removable) return null
  return (
    <div className={strip}>
      <Sparkles size={14} aria-hidden="true" className="shrink-0 text-muted" />
      <span>{mixed ? 'Sample data is mixed in with your statements.' : "You're looking at sample data."}</span>
      <RemoveSampleData className="inline-flex h-7 shrink-0 items-center rounded-control border border-control bg-surface px-2.5 text-xs font-medium text-ink transition-colors duration-base hover:bg-raised disabled:cursor-not-allowed disabled:text-muted pointer-coarse:min-h-11" />
    </div>
  )
}
