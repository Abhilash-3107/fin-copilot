import { maskRupees } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'

// What was looked at on the way to an answer, folded above it.
export default function Steps({ steps }) {
  const { hidden } = usePrivacy()
  if (!steps.length) return null
  const words = step => {
    const label = plainDirection(step.label)
    return <><bdi>{hidden ? maskRupees(label) : label}</bdi>{step.failed && ' (did not work)'}</>
  }
  const [first, ...rest] = steps
  if (!rest.length) return <p className="mb-2 text-sm text-muted">{words(first)}</p>
  return (
    <details className="mb-2 text-sm text-muted">
      <summary className="w-fit cursor-pointer rounded-control py-0.5 pointer-coarse:min-h-11 pointer-coarse:content-center">
        {words(first)} and {rest.length} more
      </summary>
      <ol className="mt-1.5 border-l border-rule pl-4">
        {steps.map((step, i) => <li key={i} className="py-0.5">{words(step)}</li>)}
      </ol>
    </details>
  )
}
