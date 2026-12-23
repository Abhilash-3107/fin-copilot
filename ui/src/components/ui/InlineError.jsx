import { AlertCircle } from 'lucide-react'
import { errorReason } from '../../lib/errors.js'
import Button from './Button.jsx'
import { cx } from './cx.js'

/**
 * A block that could not load says so, in words, and offers Retry. It stands where
 * the data would have been, so a failure never reads as "you have none".
 *
 * - what: what failed to load, as a noun phrase: "your statements".
 * - error: the thrown error; a refused request adds the server's reason, anything
 *   else a plain line about the app not answering.
 * - onRetry: shows the Retry button; `retrying` disables it and says "Retrying…".
 * - compact: one line of small text with a link-style Retry, for a spot beside
 *   other controls.
 * It is an alert, so it is announced when it appears.
 */
export default function InlineError({ what, error, onRetry, retrying = false, compact = false, className }) {
  const reason = errorReason(error)
  if (compact) {
    return (
      <p role="alert" className={cx('flex items-center gap-2 text-sm text-negative', className)}>
        <span>Couldn't load {what}.{reason && ` ${reason}`}</span>
        {onRetry && (
          <button type="button" onClick={onRetry} disabled={retrying} className="rounded-control underline underline-offset-2 hover:text-ink disabled:opacity-60">
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
        )}
      </p>
    )
  }
  return (
    <div
      role="alert"
      className={cx('flex flex-wrap items-center gap-x-4 gap-y-2 rounded-panel border border-negative bg-surface px-4 py-3', className)}
    >
      <AlertCircle size={16} aria-hidden="true" className="shrink-0 text-negative" />
      <p className="min-w-48 flex-1 text-base text-ink">
        Couldn't load {what}.{reason && <span className="text-muted"> {reason}</span>}
      </p>
      {onRetry && (
        <Button size="sm" onClick={onRetry} disabled={retrying}>
          {retrying ? 'Retrying…' : 'Retry'}
        </Button>
      )}
    </div>
  )
}
