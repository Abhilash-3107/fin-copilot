import { Button } from '../ui'

// How far the check of a model has got, and its Stop.
export default function CheckProgress({ progress, onStop, stopRef, className = 'max-w-xl' }) {
  return (
    <div>
      <div
        role="progressbar"
        aria-label="Checking this model"
        aria-valuemin={0}
        aria-valuemax={progress?.total ?? 0}
        aria-valuenow={progress?.done ?? 0}
        className={`h-1.5 overflow-hidden rounded-full bg-raised ${className}`}
      >
        <div className="h-full bg-accent" style={{ width: `${progress?.total ? (100 * progress.done) / progress.total : 0}%` }} />
      </div>
      <div className={`mt-2 flex items-center justify-between gap-3 ${className}`}>
        <p className="num text-sm text-muted">{progress?.done ?? 0} of {progress?.total ?? 0} questions</p>
        <Button ref={stopRef} size="sm" onClick={onStop}>Stop</Button>
      </div>
    </div>
  )
}
