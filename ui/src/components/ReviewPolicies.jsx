import { useCallback, useState } from 'react'
import { Plus, X } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import CategoryPicker from './CategoryPicker.jsx'
import { Button, Card, EmptyState, Field, IconButton, InlineError, Input, Pill, Skeleton, Switch } from './ui'
import { cx } from './ui/cx.js'
import { useLoad } from '../lib/useLoad.js'
import { formatRupees } from './Amount.jsx'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'

const EMPTY = { max_amount: '500', category: '', subcategory: '' }

function sortedMessage(resolved) {
  return resolved
    ? ` It sorted ${count(resolved, 'waiting payment')}.`
    : ''
}

// Standing answers to a whole class of review questions (POST /policies). The
// one kind today: small UPI payments to people who aren't on the People page.
export default function ReviewPolicies() {
  const toast = useToast()
  const { data, error, reload, setData: setPolicies } = useLoad(useCallback(() => api.get('/policies'), []))
  const policies = data ?? []
  const [draft, setDraft] = useState(EMPTY)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState(null)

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
      toast(`Policy added.${sortedMessage(created.resolved)}`, 'success')
    } catch (err) {
      toast(couldnt('add policy', err), 'error')
    } finally {
      setSaving(false)
    }
  }

  async function toggle(p) {
    setBusyId(p.id)
    try {
      const updated = await api.patch(`/policies/${p.id}`, { enabled: !p.enabled })
      setPolicies(ps => ps.map(x => (x.id === p.id ? updated : x)))
      if (updated.enabled) toast(`Policy resumed.${sortedMessage(updated.resolved)}`, 'success')
    } catch (err) {
      toast(couldnt('update policy', err), 'error')
    } finally {
      setBusyId(null)
    }
  }

  async function saveLimit(p, value) {
    const amount = Number(value)
    if (!(amount > 0) || amount === p.max_amount) return
    setBusyId(p.id)
    try {
      const updated = await api.patch(`/policies/${p.id}`, { max_amount: amount })
      setPolicies(ps => ps.map(x => (x.id === p.id ? updated : x)))
      // A policy limit is a rule setting, not a money figure, so it stays
      // visible in privacy mode like the field it came from. A message that is
      // not a string is shown as written (see ToastContext).
      toast(<>{`Limit set to ${formatRupees(amount, { decimals: 0 })}.${sortedMessage(updated.resolved)}`}</>, 'success')
    } catch (err) {
      toast(couldnt('update policy', err), 'error')
    } finally {
      setBusyId(null)
    }
  }

  async function remove(p) {
    setBusyId(p.id)
    try {
      const { returned_to_review: back } = await api.delete(`/policies/${p.id}`)
      setPolicies(ps => ps.filter(x => x.id !== p.id))
      toast(
        back
          ? `Policy removed. ${count(back, 'payment')} it sorted ${back === 1 ? 'is' : 'are'} back in Teach Me.`
          : 'Policy removed.',
        'info',
      )
    } catch (err) {
      toast(couldnt('remove policy', err), 'error')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section aria-labelledby="policies-title">
      <h2 id="policies-title" className="mb-1 text-base font-medium text-ink">Policies</h2>
      <p className="mb-3 max-w-xl text-sm text-muted">
        One answer for a kind of payment you'd otherwise sort one at a time. Small UPI
        payments to people who aren't in your People list (autos, street vendors) get this
        category automatically. Businesses, people you've added, and payees you've sorted
        differently before are never affected.
      </p>

      <form onSubmit={save} className="mb-4 space-y-4 rounded-panel border border-border bg-surface p-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Payments to people up to (₹)" required className="content-start">
            <Input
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
            {saving ? 'Adding…' : 'Add policy'}
          </Button>
        </div>
      </form>

      {error ? (
        <InlineError what="your policies" error={error} onRetry={reload} />
      ) : data == null ? (
        <Skeleton lines={2} label="Loading your policies" />
      ) : policies.length === 0 ? (
        <EmptyState title="No policies yet" />
      ) : (
        <Card padded={false} className="overflow-hidden">
          <ul className="divide-y divide-rule">
            {policies.map(p => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 text-sm">
                <label className={cx('flex items-center gap-2', p.enabled ? 'text-ink' : 'text-muted')}>
                  Payments to people up to ₹
                  <span className="block w-24">
                    <Input
                      type="number"
                      min="1"
                      defaultValue={p.max_amount}
                      aria-label="Amount limit"
                      disabled={busyId === p.id}
                      onBlur={e => saveLimit(p, e.target.value)}
                      onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()}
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
                    aria-label="Use this policy"
                    checked={p.enabled}
                    onChange={() => toggle(p)}
                    disabled={busyId === p.id}
                  />
                  <IconButton
                    size="sm"
                    variant="danger"
                    icon={X}
                    label="Remove policy"
                    onClick={() => remove(p)}
                    disabled={busyId === p.id}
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
