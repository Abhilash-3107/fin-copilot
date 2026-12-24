import { useCallback, useId, useRef, useState } from 'react'
import { Button, Card, EmptyState, InlineError, Skeleton } from './ui'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { api } from '../lib/api.js'
import { said } from '../lib/assistant.js'
import { formatDate, parseStoredTime } from '../lib/dates.js'
import { couldnt } from '../lib/errors.js'
import { useLoad } from '../lib/useLoad.js'

function whom(permission) {
  if (permission.conversation_id) return 'In one conversation'
  return permission.origin === 'mcp' ? 'Every connected assistant' : 'The assistant in this app'
}

// "Categorise transactions, for Uber"
const words = ({ summary, covers }) => `${summary}, for ${covers}`

// What may be done without asking, and the way to take each one back.
export default function PermissionList() {
  const toast = useToast()
  const { hidden } = usePrivacy()
  const { data, error, reload, setData } = useLoad(useCallback(() => api.get('/assistant/permissions'), []))
  const [removing, setRemoving] = useState(null)
  const heading = useRef(null)
  const titleId = useId()

  async function remove(permission) {
    setRemoving(permission.id)
    try {
      await api.delete(`/assistant/permissions/${permission.id}`)
      setData(list => list.filter(p => p.id !== permission.id))
      // The button goes with its row.
      heading.current?.focus()
      toast('Removed. It will ask from now on.', 'success')
    } catch (e) {
      if (e.status === 404) reload()
      toast(couldnt('remove that', e), 'error')
    } finally {
      setRemoving(null)
    }
  }

  return (
    <section aria-labelledby={titleId}>
      <h2 id={titleId} ref={heading} tabIndex={-1} className="mb-1 rounded-control text-base font-medium text-ink">Always allowed</h2>
      <p className="mb-3 max-w-xl text-sm text-muted">
        These changes are made without asking you first, each for that one payee or thing only. They are listed under Changes, where you can undo them.
      </p>
      {error ? (
        <InlineError what="what is always allowed" error={error} onRetry={reload} />
      ) : data == null ? (
        <Skeleton lines={2} label="Loading what is always allowed" />
      ) : data.length === 0 ? (
        <EmptyState title="Nothing is always allowed" description="Choose Always allow on a request to add one." />
      ) : (
        <Card as="div" padded={false}>
          <ul className="divide-y divide-rule">
            {data.map(permission => (
              <li key={permission.id} className="flex items-start justify-between gap-3 px-6 py-3 max-nav:px-4">
                <div className="min-w-0">
                  <p id={`${titleId}-${permission.id}`} dir="auto" className="text-ink [overflow-wrap:anywhere]">{said(words(permission), hidden)}</p>
                  <p className="text-sm text-muted">
                    {whom(permission)} · Since {formatDate(parseStoredTime(permission.created_at))} ·{' '}
                    {permission.last_used_at ? `Last used ${formatDate(parseStoredTime(permission.last_used_at))}` : 'Not used yet'}
                  </p>
                </div>
                <Button
                  size="sm"
                  aria-label={`Remove: ${said(words(permission), hidden)}`}
                  loading={removing === permission.id}
                  onClick={() => remove(permission)}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  )
}
