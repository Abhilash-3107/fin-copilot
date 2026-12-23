import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { Sparkles, ArrowRight } from 'lucide-react'

// What each background job kind is doing, in the user's words, and where the
// card leads. A re-embed (model switch, or an embed-format upgrade on launch)
// updates how payments are matched; it sorts nothing, so it must not say it does. A
// model download blocks sorting on this computer, so it shows here too: its
// numbers are bytes. A kind this list has not met still gets a plain card.
const KINDS = {
  annotate: { title: 'Categorising your transactions', to: '/transactions' },
  reembed: { title: 'Updating matching', to: '/settings/categorising' },
  model_download: { title: 'Downloading the AI model', to: '/settings/categorising', bytes: true },
}
const UNKNOWN_KIND = { title: 'Working in the background', to: '/settings' }

function gigabytesOrMegabytes(n) {
  return n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`
}

// Floating realtime progress card for a running background job.
// `job` is the polled annotation_jobs row ({status, processed, total, kind}) or
// null. Renders nothing when there is no active job.
export default function AnnotationProgress({ job: running, files = [] }) {
  // Files of a drop still to be sent, and ones that are waiting on the person.
  const toCome = files.filter(f => f.status === 'ready' || f.status === 'uploading').length
  const needYou = files.filter(f => f.status === 'needs' || (f.status === 'failed' && !f.seen)).length
  if (!running && !toCome && needYou) {
    return createPortal(
      <Link to="/add" className="fixed bottom-5 right-4 max-nav:bottom-20 z-dropdown block w-80 max-w-[calc(100vw-2rem)] rounded-panel border border-warning bg-surface px-4 py-3.5 text-ink shadow-popover">
        {needYou === 1 ? '1 file needs you' : `${needYou} files need you`}
        <span className="block text-sm text-muted">Open to see why.</span>
      </Link>,
      document.body,
    )
  }
  const job = running ?? (toCome ? { kind: 'annotate', status: 'queued' } : null)
  if (!job) return null
  const kind = KINDS[job.kind] ?? UNKNOWN_KIND
  const { title, bytes } = kind
  const to = toCome || needYou ? '/add' : kind.to

  const total = job.total ?? 0
  const processed = job.processed ?? 0
  // total is 0 until the pipeline counts the batch - show an indeterminate bar.
  const indeterminate = total === 0 || job.status === 'queued'
  const pct = indeterminate ? 0 : Math.min(100, Math.round((processed / total) * 100))

  return createPortal(
    <Link
      to={to}
      className="group fixed bottom-5 right-4 max-nav:bottom-20 z-dropdown block w-80 max-w-[calc(100vw-2rem)] rounded-panel border border-border bg-surface px-4 py-3.5 shadow-popover transition-colors duration-base hover:border-control"
    >
      <div className="mb-2.5 flex items-center gap-2">
        <Sparkles size={16} aria-hidden="true" className="shrink-0 text-muted" />
        <span className="text-sm font-medium text-ink">{title}</span>
        <ArrowRight
          size={16}
          aria-hidden="true"
          className="ml-auto shrink-0 text-muted opacity-0 transition-opacity duration-base group-hover:opacity-100 group-focus-visible:opacity-100"
        />
      </div>

      {/* The bar is a progress bar to a screen reader; with the batch not yet counted it has no value to read. */}
      <div
        role="progressbar"
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={indeterminate ? undefined : pct}
        className="h-1.5 overflow-hidden rounded-full bg-active"
      >
        {indeterminate ? (
          <div className="h-full w-1/3 animate-progress-indeterminate rounded-full bg-accent" />
        ) : (
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-slow ease-out"
            style={{ width: `${pct}%` }}
          />
        )}
      </div>

      <div className="num mt-2 flex justify-between text-sm text-muted">
        <span>
          {indeterminate
            ? 'Getting started…'
            : bytes
              ? `${gigabytesOrMegabytes(processed)} of ${gigabytesOrMegabytes(total)}`
              : `${processed} of ${total}`}
        </span>
        {!indeterminate && <span>{pct}%</span>}
      </div>
      {toCome > 0 && <p className="mt-1 text-sm text-muted">{toCome === 1 ? '1 more file to come' : `${toCome} more files to come`}</p>}
      {needYou > 0 && <p className="mt-1 text-sm text-warning">{needYou === 1 ? '1 file needs you' : `${needYou} files need you`}</p>}
    </Link>,
    document.body,
  )
}
