import { ChevronRight } from 'lucide-react'
import { dotDigits } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'

// What was looked at on the way to an answer, folded above it.
export default function Steps({ steps }) {
  const { hidden } = usePrivacy()
  if (!steps.length) return null
  const words = step => {
    const label = plainDirection(step.label)
    return <><bdi>{hidden ? dotDigits(label) : label}</bdi>{step.failed && ' (did not work)'}</>
  }
  const [first, ...rest] = steps
  if (!rest.length) return <p className="mb-2 text-sm text-muted">{words(first)}</p>
  return (
    <details className="group/steps mb-2 text-sm text-muted">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-control py-0.5 hover:text-ink pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
        <span>{words(first)} and {rest.length} more</span>
        <ChevronRight size={16} aria-hidden="true" className="shrink-0 group-open/steps:rotate-90" />
      </summary>
      <ol className="mt-1.5 border-l border-rule pl-4">
        {steps.map((step, i) => <li key={i} className="py-0.5">{words(step)}</li>)}
      </ol>
    </details>
  )
}
