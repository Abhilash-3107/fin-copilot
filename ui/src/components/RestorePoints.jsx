import { useCallback, useState } from 'react'
import { api } from '../lib/api.js'
import { reloadWithToast, useToast } from '../contexts/ToastContext.jsx'
import ConfirmDialog from './ConfirmDialog.jsx'
import { Button, Card, EmptyState, InlineError, Skeleton } from './ui'
import { formatStoredTime, parseStoredTime } from '../lib/dates.js'
import { useLoad } from '../lib/useLoad.js'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'

const PAGE = 200

// These save their point in the same go as the change they are, which going back takes
// away as asked: it is not counted as something else the person loses.
const SAVED_FOR_A_CHANGE = ['delete_statement', 'move_statement']
const AT_ONCE_MS = 60_000

// How many changes made since the point (its time is stored as theirs are) are in force now.
async function changesSince(point) {
  const since = []
  let before = ''
  for (;;) {
    const page = await api.get(`/changes?limit=${PAGE}${before}`)
    const older = page.findIndex(change => change.created_at < point.created_at)
    since.push(...(older < 0 ? page : page.slice(0, older)))
    if (older >= 0 || page.length < PAGE) break
    before = `&before=${page.at(-1).id}`
  }
  const first = since.at(-1)
  if (first && SAVED_FOR_A_CHANGE.includes(point.reason)
    && parseStoredTime(first.created_at) - parseStoredTime(point.created_at) < AT_ONCE_MS) since.pop()
  return since.filter(change => change.status === 'applied').length
}

function lost(changes) {
  const also = 'statements added and settings changed since'
  if (changes === 0) return `You have made no changes since then, but ${also} will be lost.`
  const made = changes == null ? 'Changes' : count(changes, 'change')
  return `${made} you made since then will be lost, along with ${also}.`
}

// The copies saved before the actions that are hard to take back, and going back to one.
export default function RestorePoints() {
  const toast = useToast()
  const { data: points, error, reload } = useLoad(useCallback(() => api.get('/data/restore-points'), []))
  const [asked, setAsked] = useState(null) // {point, changes}
  const [busy, setBusy] = useState(null)

  async function ask(point) {
    setBusy(point.id)
    // Unknown is said as "changes": the question is still worth asking.
    const changes = await changesSince(point).catch(() => null)
    setBusy(null)
    setAsked({ point, changes })
  }

  async function goBack() {
    const { point } = asked
    setAsked(null)
    setBusy(point.id)
    try {
      await api.post(`/data/restore-points/${point.id}/restore`)
      // Every screen drops what it read from the ledger that was replaced.
      reloadWithToast(
        `Gone back to ${formatStoredTime(point.created_at)}. Your data from just before is saved as a restore point.`,
        'success',
      )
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
        description={asked && `${lost(asked.changes)} Your data as it is now is saved first, so you can come back to it.`}
        confirmLabel="Go back"
        onConfirm={goBack}
        onCancel={() => setAsked(null)}
      />
    </section>
  )
}
