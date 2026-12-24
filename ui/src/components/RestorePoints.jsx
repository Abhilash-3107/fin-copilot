import { useCallback, useState } from 'react'
import { api } from '../lib/api.js'
import { reloadWithToast, useToast } from '../contexts/ToastContext.jsx'
import ConfirmDialog from './ConfirmDialog.jsx'
import { Button, Card, EmptyState, InlineError, Skeleton } from './ui'
import { formatStoredTime } from '../lib/dates.js'
import { useLoad } from '../lib/useLoad.js'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'

const ALSO = 'along with statements added, categorising done and settings changed since.'

// What going back takes away. `changes` is undefined while the server counts, and null
// when it cannot know: none is said only when it is known.
function lost(changes) {
  if (changes === undefined) return 'Counting the changes you made since then\u2026'
  if (changes === 0) {
    return 'You have made no changes since then, but statements added, categorising done and settings changed since will be lost.'
  }
  const made = changes == null ? 'Changes' : count(changes, 'change')
  return `${made} you made since then will be lost, ${ALSO}`
}

// The copies saved before the actions that are hard to take back, and going back to one.
export default function RestorePoints() {
  const toast = useToast()
  const { data: points, error, reload } = useLoad(useCallback(() => api.get('/data/restore-points'), []))
  const [asked, setAsked] = useState(null) // {point, changes}
  const [busy, setBusy] = useState(null)

  async function ask(point) {
    setAsked({ point })
    const changes = await api.get(`/data/restore-points/${point.id}/lost`).then(answer => answer.changes, () => null)
    // Unless the question was closed, or another asked, while the server counted.
    setAsked(now => (now?.point === point ? { point, changes } : now))
  }

  async function goBack() {
    const { point } = asked
    setAsked(null)
    setBusy(point.id)
    try {
      const answer = await api.post(`/data/restore-points/${point.id}/restore`)
      // Every screen drops what it read from the ledger that was replaced.
      const message = `Gone back to ${formatStoredTime(point.created_at)}. Your data from just before is saved as a restore point.`
      // Something to act on: it stays until closed.
      if (answer?.key_removed) {
        reloadWithToast(
          `${message} Your AI provider's API key was removed because that copy uses another address. `
            + 'Enter it again in Settings > Categorising.',
          'info', 0,
        )
      } else reloadWithToast(message, 'success')
    } catch (e) {
      toast(couldnt('go back', e), 'error', { duration: 0 })
      setBusy(null)
    }
  }

  return (
    <section aria-labelledby="points-title">
      <h2 id="points-title" className="mb-1 text-base font-medium text-ink">Restore points</h2>
      <p className="mb-3 max-w-xl text-sm text-muted">
        Copies of your data, saved before actions such as deleting a statement or restoring a
        backup. Going back replaces everything with the copy.
      </p>
      {error ? (
        <InlineError what="your restore points" error={error} onRetry={reload} />
      ) : points == null ? (
        <Skeleton lines={2} label="Loading your restore points" />
      ) : points.length === 0 ? (
        <EmptyState title="No restore points yet" description="One is saved before you delete a statement or restore a backup." />
      ) : (
        <Card padded={false} className="overflow-hidden">
          <ul className="divide-y divide-rule">
            {points.map(point => (
              <li key={point.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-6 py-3 max-nav:px-4">
                <div className="min-w-0 flex-1 basis-56">
                  <p className="num text-ink">{formatStoredTime(point.created_at)}</p>
                  <p className="break-words text-sm text-muted">{point.label}</p>
                  <p className="text-sm text-muted">
                    {count(point.statements, 'statement')}, {count(point.payments, 'transaction')}
                  </p>
                </div>
                <Button
                  size="sm"
                  aria-label={`Go back to this: ${formatStoredTime(point.created_at)}, ${point.label}`}
                  onClick={() => ask(point)}
                  loading={busy === point.id}
                >
                  Go back to this
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <ConfirmDialog
        open={asked != null}
        danger
        title={asked ? `Go back to ${formatStoredTime(asked.point.created_at)}?` : 'Go back?'}
        description={asked && `${lost(asked.changes)} Your data as it is now is saved first, so you can come back to it. Your AI provider's API key is kept, unless that copy uses another address.`}
        confirmLabel="Go back"
        confirmDisabled={asked != null && asked.changes === undefined}
        onConfirm={goBack}
        onCancel={() => setAsked(null)}
      />
    </section>
  )
}
