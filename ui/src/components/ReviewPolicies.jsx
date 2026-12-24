import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, X } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { useOnUndone } from '../lib/undone.js'
import { NOT_AGAIN } from '../lib/words.js'
import CategoryPicker from './CategoryPicker.jsx'
import { Button, Card, EmptyState, Field, IconButton, InlineError, Input, Pill, Skeleton, Switch } from './ui'
import { cx } from './ui/cx.js'
import { useLoad } from '../lib/useLoad.js'
import { useBusyId } from '../lib/useBusyId.js'
import { formatRupees } from './Amount.jsx'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'

const EMPTY = { max_amount: '500', category: '', subcategory: '' }

// A policy is named by where it sorts to, which is what tells two rows apart.
function policyName(p) {
  return p.subcategory ? `${p.category} › ${p.subcategory}` : p.category
}

function sortedMessage({ resolved, reevaluation_failed: failed }) {
  const did = resolved ? ` It categorised ${count(resolved, 'waiting transaction')}.` : ''
  return failed ? `${did} ${NOT_AGAIN}` : did
}

// Standing answers to a whole class of review questions (POST /policies). The
// one kind today: small payments to people who aren't on the People page.
export default function ReviewPolicies() {
  const toast = useToast()
  const say = useChangeMessage()
  // The limit field holds what was typed: after an undo it starts again from the saved one.
  const [undone, setUndone] = useState(0)
  useOnUndone(() => setUndone(n => n + 1))
  const { data, error, reload, setData: setPolicies } = useLoad(useCallback(() => api.get('/policies'), []))
  const policies = data ?? []
  const [draft, setDraft] = useState(EMPTY)
  const [saving, setSaving] = useState(false)
  const { busyId, run } = useBusyId()
  const listRef = useRef(null)
  const limitRef = useRef(null)
  // Where focus goes once a removed policy's row is gone: the next policy's switch,
  // or the add form when none is left. Never the page.
  const focusAfterRemove = useRef(null)

  useEffect(() => {
    const target = focusAfterRemove.current
    if (!target) return
    focusAfterRemove.current = null
    const next = target.id && listRef.current?.querySelector(`[data-policy-switch="${target.id}"]`)
    ;(next || limitRef.current)?.focus()
  }, [data])

  const amount = Number(draft.max_amount)
  const ready = draft.category && amount > 0

  async function save(e) {
    e.preventDefault()
    if (!ready) return
    setSaving(true)
    try {
      const created = await api.post('/policies', {
        max_amount: amount, category: draft.category, subcategory: draft.subcategory || null,
      })
      setPolicies(ps => [...ps, created])
      setDraft(EMPTY)
      say(`Added the rule for small payments to people.${sortedMessage(created)}`, created.change_id, { type: created.reevaluation_failed ? 'info' : 'success' })
    } catch (err) {
      toast(couldnt('add the rule', err), 'error')
    } finally {
      setSaving(false)
    }
  }

  const toggle = p => run(p.id, async () => {
    try {
      const updated = await api.patch(`/policies/${p.id}`, { enabled: !p.enabled })
      setPolicies(ps => ps.map(x => (x.id === p.id ? updated : x)))
      say(
        updated.enabled
          ? `Switched on the rule for small payments to people.${sortedMessage(updated)}`
          : `Switched off the rule for small payments to people.${updated.reevaluation_failed ? ` ${NOT_AGAIN}` : ''}`,
        updated.change_id,
        { type: updated.reevaluation_failed ? 'info' : 'success' },
      )
    } catch (err) {
      toast(couldnt('update the rule', err), 'error')
    }
  })

  const saveLimit = (p, value) => {
    const amount = Number(value)
    if (!(amount > 0) || amount === p.max_amount) return undefined
    return run(p.id, async () => {
      try {
        const updated = await api.patch(`/policies/${p.id}`, { max_amount: amount })
        setPolicies(ps => ps.map(x => (x.id === p.id ? updated : x)))
        // A policy limit is a rule setting, not a money figure, so it stays
        // visible in privacy mode like the field it came from. A message that is
        // not a string is shown as written (see ToastContext).
        say(<>{`Limit set to ${formatRupees(amount, { decimals: 0 })}.${sortedMessage(updated)}`}</>, updated.change_id, {
          type: updated.reevaluation_failed ? 'info' : 'success',
        })
      } catch (err) {
        toast(couldnt('update the rule', err), 'error')
      }
    })
  }

  const remove = p => run(p.id, async () => {
    try {
      const { returned_to_review: back, reevaluation_failed: failed, change_id: change } = await api.delete(`/policies/${p.id}`)
      const at = policies.findIndex(x => x.id === p.id)
      focusAfterRemove.current = { id: (policies[at + 1] ?? policies[at - 1])?.id }
      setPolicies(ps => ps.filter(x => x.id !== p.id))
      const removed = back
        ? `Removed the rule for small payments to people. ${count(back, 'transaction')} it categorised ${back === 1 ? 'is' : 'are'} back in Check.`
        : 'Removed the rule for small payments to people.'
      say(failed ? `${removed} ${NOT_AGAIN}` : removed, change, { type: 'info' })
    } catch (err) {
      toast(couldnt('remove the rule', err), 'error')
    }
  })

  return (
    <section aria-labelledby="policies-title">
      <h2 id="policies-title" className="mb-1 text-base font-medium text-ink">Rules for small payments to people</h2>
      <p className="mb-3 max-w-xl text-sm text-muted">
        One answer for transactions you'd otherwise categorise one at a time. Small payments
        to people who aren't in your People list (a taxi driver, a street stall) get this
        category automatically. Businesses, people you've added, and payees you've categorised
        differently before are never affected.
      </p>

      <form onSubmit={save} className="mb-4 space-y-4 rounded-panel bg-surface p-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Payments to people up to (₹)" required className="content-start">
            <Input
              ref={limitRef}
              type="number"
              min="1"
              inputMode="numeric"
              value={draft.max_amount}
              onChange={e => setDraft(d => ({ ...d, max_amount: e.target.value }))}
            />
          </Field>
          <CategoryPicker
            category={draft.category}
            subcategory={draft.subcategory}
            onChange={({ category, subcategory }) => setDraft(d => ({ ...d, category, subcategory }))}
          />
        </div>
        <div className="flex justify-end">
          <Button type="submit" icon={Plus} disabled={!ready || saving}>
            {saving ? 'Adding…' : 'Add rule'}
          </Button>
        </div>
      </form>

      {error ? (
        <InlineError what="your rules for small payments" error={error} onRetry={reload} />
      ) : data == null ? (
        <Skeleton lines={2} label="Loading your rules for small payments" />
      ) : policies.length === 0 ? (
        <EmptyState title="No rule for small payments yet" />
      ) : (
        <Card padded={false} className="overflow-hidden">
          <ul ref={listRef} className="divide-y divide-rule">
            {policies.map(p => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 text-sm">
                <label className={cx('flex items-center gap-2', p.enabled ? 'text-ink' : 'text-muted')}>
                  Payments to people up to ₹
                  <span className="block w-24">
                    <Input
                      key={undone && `${undone}-${p.max_amount}`}
                      type="number"
                      min="1"
                      defaultValue={p.max_amount}
                      aria-label={`Amount limit for ${policyName(p)}`}
                      aria-busy={busyId === p.id || undefined}
                      onBlur={e => saveLimit(p, e.target.value)}
                      onKeyDown={e => e.key === 'Enter' && saveLimit(p, e.currentTarget.value)}
                    />
                  </span>
                </label>
                <span className={cx('min-w-40 flex-1', p.enabled ? 'text-ink' : 'text-muted')}>
                  → {p.category}
                  {p.subcategory && <span className="text-muted"> › {p.subcategory}</span>}
                </span>
                <div className="ml-auto flex items-center gap-3">
                  {!p.enabled && <Pill>Paused</Pill>}
                  <Switch
                    aria-label={`Use the rule for small payments to people: ${policyName(p)}`}
                    checked={p.enabled}
                    onChange={() => toggle(p)}
                    data-policy-switch={p.id}
                    aria-busy={busyId === p.id || undefined}
                  />
                  <IconButton
                    size="sm"
                    variant="danger"
                    icon={X}
                    label={`Remove the rule for small payments to people: ${policyName(p)}`}
                    onClick={() => remove(p)}
                    loading={busyId === p.id}
                  />
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  )
}
