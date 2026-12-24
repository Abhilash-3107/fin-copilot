import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, X } from 'lucide-react'
import dayjs from 'dayjs'
import { api } from '../lib/api.js'
import { count } from '../lib/plural.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { NOT_AGAIN } from '../lib/words.js'
import Amount from './Amount.jsx'
import CategoryPicker from './CategoryPicker.jsx'
import { Button, Card, Checkbox, EmptyState, Field, IconButton, InlineError, Input, Pill, Skeleton, Switch } from './ui'
import { cx } from './ui/cx.js'
import { useLoad } from '../lib/useLoad.js'
import { useBusyId } from '../lib/useBusyId.js'
import { couldnt } from '../lib/errors.js'
import { shortName } from '../lib/text.js'

const EMPTY = { pattern: '', category: '', subcategory: '', merchant: '' }

// What saving + applying this rule would do, from POST /rules/preview.
function PreviewSummary({ preview }) {
  if (preview.matches === 0) {
    return <p className="text-sm text-muted">No transactions match yet - the rule will catch future ones.</p>
  }
  const parts = [
    preview.relabel && `${preview.relabel} would change category`,
    preview.unlabeled && `${preview.unlabeled} with no category`,
    preview.unchanged && `${preview.unchanged} already match`,
    preview.protected && `${preview.protected} you categorised yourself (kept)`,
  ].filter(Boolean)
  return (
    <div>
      <p className="text-sm text-muted">
        Matches {count(preview.matches, 'transaction')}: {parts.join(' · ')}
      </p>
      <ul className="mt-2 space-y-1">
        {preview.sample.map(t => (
          <li key={t.id} className="flex items-center gap-3 text-sm">
            <span className="num w-20 shrink-0 text-muted">{dayjs(t.txn_date).format('DD MMM YY')}</span>
            <span className="min-w-0 flex-1 truncate text-ink">{t.raw_description}</span>
            <span className="max-w-[45%] shrink-0 truncate text-muted">
              {t.category ? `${t.category}${t.subcategory ? ` › ${t.subcategory}` : ''}` : 'no category'}
            </span>
            <span className="num w-24 shrink-0 text-right">
              <Amount value={t.amount} debitCredit={t.debit_credit} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export default function UserRules() {
  const toast = useToast()
  const say = useChangeMessage()
  const { data, error, reload, setData: setRules } = useLoad(useCallback(() => api.get('/rules'), []))
  const rules = data ?? []
  const [draft, setDraft] = useState(EMPTY)
  const [preview, setPreview] = useState(null)
  const [applyNow, setApplyNow] = useState(false)
  const [saving, setSaving] = useState(false)
  const { busyId, run } = useBusyId()
  const listRef = useRef(null)
  const patternRef = useRef(null)
  // Where focus goes once a removed rule's row is gone: the next rule's switch, or
  // the add form when none is left. Never the page.
  const focusAfterRemove = useRef(null)

  useEffect(() => {
    const target = focusAfterRemove.current
    if (!target) return
    focusAfterRemove.current = null
    const next = target.id && listRef.current?.querySelector(`[data-rule-switch="${target.id}"]`)
    ;(next || patternRef.current)?.focus()
  }, [data])

  // Live preview while typing, debounced so each keystroke isn't a scan.
  const ready = draft.pattern.trim() && draft.category
  useEffect(() => {
    if (!ready) { setPreview(null); return }
    let cancelled = false
    const timer = setTimeout(() => {
      api.post('/rules/preview', {
        pattern: draft.pattern, category: draft.category, subcategory: draft.subcategory || null,
      })
        .then(p => { if (!cancelled) setPreview(p) })
        .catch(() => { if (!cancelled) setPreview(null) })
    }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [ready, draft.pattern, draft.category, draft.subcategory])

  const applicable = preview ? preview.relabel + preview.unlabeled : 0

  async function save(e) {
    e.preventDefault()
    setSaving(true)
    try {
      const rule = await api.post('/rules', {
        pattern: draft.pattern,
        category: draft.category,
        subcategory: draft.subcategory || null,
        merchant: draft.merchant || null,
      })
      setRules(rs => [...rs, rule])
      let msg = `Rule added: "${rule.pattern}" → ${rule.category}${rule.subcategory ? ` › ${rule.subcategory}` : ''}`
      const changes = [rule.change_id]
      if (applyNow && applicable > 0) {
        const r = await api.post(`/rules/${rule.id}/apply`)
        changes.push(r.change_id)
        msg += `. Categorised ${count(r.relabeled + r.labeled, 'existing transaction')}`
        if (r.reevaluation_failed) msg += `. ${NOT_AGAIN}`
      }
      say(msg, changes)
      setDraft(EMPTY)
      setApplyNow(false)
    } catch (err) {
      toast(couldnt('add rule', err), 'error')
    } finally {
      setSaving(false)
    }
  }

  const toggle = rule => run(rule.id, async () => {
    try {
      const updated = await api.patch(`/rules/${rule.id}`, { enabled: !rule.enabled })
      setRules(rs => rs.map(r => (r.id === rule.id ? updated : r)))
      say(`Rule for "${shortName(rule.pattern)}" switched ${updated.enabled ? 'on' : 'off'}`, updated.change_id, { onlyIfChanged: true })
    } catch (err) {
      toast(couldnt('update rule', err), 'error')
    }
  })

  const applyExisting = rule => run(rule.id, async () => {
    try {
      const r = await api.post(`/rules/${rule.id}/apply`)
      const n = r.relabeled + r.labeled
      const done = n ? `Categorised ${count(n, 'transaction')} with "${rule.pattern}"` : 'Nothing to change - matching transactions already agree'
      say(r.reevaluation_failed ? `${done}. ${NOT_AGAIN}` : done, r.change_id, {
        type: n && !r.reevaluation_failed ? 'success' : 'info',
      })
    } catch (err) {
      toast(couldnt('apply rule', err), 'error')
    }
  })

  const remove = rule => run(rule.id, async () => {
    try {
      const removed = await api.delete(`/rules/${rule.id}`)
      const at = rules.findIndex(r => r.id === rule.id)
      focusAfterRemove.current = { id: (rules[at + 1] ?? rules[at - 1])?.id }
      setRules(rs => rs.filter(r => r.id !== rule.id))
      say(`Removed "${shortName(rule.pattern)}". Transactions it already categorised keep their category.`, removed?.change_id, { type: 'info' })
    } catch (err) {
      toast(couldnt('remove rule', err), 'error')
    }
  })

  return (
    <section aria-labelledby="rules-title">
      <h2 id="rules-title" className="mb-1 text-base font-medium text-ink">Your rules</h2>
      <p className="mb-3 max-w-xl text-sm text-muted">
        Give every transaction that mentions a word or phrase a category. Your rules run
        first, ahead of the built-in ones and your remembered payees, and match whole
        words in the description or your note.
      </p>

      <form onSubmit={save} className="mb-4 space-y-4 rounded-panel bg-surface p-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-3">
            <Field label="When the transaction mentions" required>
              <Input
                ref={patternRef}
                value={draft.pattern}
                onChange={e => setDraft(d => ({ ...d, pattern: e.target.value }))}
                placeholder="e.g. gym, landlord, pharmacy"
              />
            </Field>
            <Field label="Payee name (optional)">
              <Input
                value={draft.merchant}
                onChange={e => setDraft(d => ({ ...d, merchant: e.target.value }))}
                placeholder="How it should be shown"
              />
            </Field>
          </div>
          <CategoryPicker
            category={draft.category}
            subcategory={draft.subcategory}
            onChange={({ category, subcategory }) => setDraft(d => ({ ...d, category, subcategory }))}
          />
        </div>

        {preview && <PreviewSummary preview={preview} />}

        <div className="flex flex-wrap items-center justify-end gap-3">
          {applicable > 0 && (
            <Checkbox
              className="mr-auto"
              checked={applyNow}
              onChange={e => setApplyNow(e.target.checked)}
              label={`Also categorise the ${count(applicable, 'existing match', 'existing matches')} now`}
            />
          )}
          <Button type="submit" variant="primary" icon={Plus} disabled={!ready || saving}>
            {saving ? 'Adding…' : 'Add rule'}
          </Button>
        </div>
      </form>

      {error ? (
        <InlineError what="your rules" error={error} onRetry={reload} />
      ) : data == null ? (
        <Skeleton lines={2} label="Loading your rules" />
      ) : rules.length === 0 ? (
        <EmptyState title="No rules yet" description="Add one above." />
      ) : (
        <Card padded={false} className="overflow-hidden">
          <ul ref={listRef} className="divide-y divide-rule">
            {rules.map(r => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 text-sm">
                <span className={cx('min-w-0 break-all font-mono', r.enabled ? 'text-ink' : 'text-muted')}>"{r.pattern}"</span>
                <span className={cx('min-w-40 flex-1', r.enabled ? 'text-ink' : 'text-muted')}>
                  → {r.category}
                  {r.subcategory && <span className="text-muted"> › {r.subcategory}</span>}
                  {r.merchant && <span className="ml-2 text-sm text-muted">as {r.merchant}</span>}
                </span>
                <div className="ml-auto flex items-center gap-3">
                  {!r.enabled && <Pill>Paused</Pill>}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => applyExisting(r)}
                    loading={busyId === r.id}
                    disabled={!r.enabled}
                    aria-label={`Apply rule "${r.pattern}" to existing transactions`}
                  >
                    Apply to existing
                  </Button>
                  <Switch
                    aria-label={`Use rule "${r.pattern}"`}
                    checked={r.enabled}
                    onChange={() => toggle(r)}
                    data-rule-switch={r.id}
                    aria-busy={busyId === r.id || undefined}
                  />
                  <IconButton
                    size="sm"
                    variant="danger"
                    icon={X}
                    label={`Remove rule "${r.pattern}"`}
                    onClick={() => remove(r)}
                    loading={busyId === r.id}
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
