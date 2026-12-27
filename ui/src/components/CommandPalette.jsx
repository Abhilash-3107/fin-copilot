import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import {
  Search, LayoutDashboard, Map as MapIcon, List, ClipboardCheck, Layers,
  Users, Upload, Settings as SettingsIcon, Receipt, Plus, MessageSquare,
} from 'lucide-react'
import dayjs from 'dayjs'
import { api } from '../lib/api.js'
import Amount from './Amount.jsx'
import { txnFilterPath } from '../lib/txnLink.js'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useChat } from '../contexts/ChatContext.jsx'
import { useOpenAsk } from '../lib/useOpenAsk.js'
import { topDialog, useDialog } from '../lib/useDialog.js'
import { ALL_TIME } from '../contexts/PeriodContext.jsx'
import { OPEN_PALETTE_EVENT, PALETTE_KEY } from '../lib/shortcuts.js'
import { Kbd } from './ui'
import oldNames from '../lib/oldNames.json'
import { SETTINGS_VIEWS } from '../lib/legacyRoutes.jsx'

// Static destinations, searchable by label and by the names they had before (lib/oldNames.json:
// a name a person no longer reads, so it stays out of the strings the vocabulary guard checks).
const PAGES = [
  { to: '/month', icon: LayoutDashboard, label: 'This month' },
  { to: '/transactions', icon: List, label: 'Transactions' },
  { to: '/check', icon: ClipboardCheck, label: 'Check' },
  { to: '/statements', icon: Upload, label: 'Statements' },
  { to: '/add', icon: Plus, label: 'Add statement' },
  { to: '/money-map', icon: MapIcon, label: 'Money Map' },
  { to: '/people', icon: Users, label: 'People' },
  { to: '/people/groups', icon: Layers, label: 'Groups' },
  { to: '/settings', icon: SettingsIcon, label: 'Settings' },
  ...SETTINGS_VIEWS.map(v => ({ to: `/settings/${v.id}`, icon: SettingsIcon, label: `Settings - ${v.label}` })),
]

// Transactions fetched per search. A few are listed; the rest only show that a payee repeats.
const FETCH_LIMIT = 20
const LISTED_PAYMENTS = 6

// A payee that shows up in two or more results becomes one result that filters
// to all of its transactions, so "Swiggy" is not six identical rows. Needs the
// payee's key: a payment without one has nothing to filter by.
export function payeeSummaries(rows) {
  const byKey = new Map()
  for (const t of rows) {
    if (!t.counterparty_key) continue
    const entry = byKey.get(t.counterparty_key) ?? { key: t.counterparty_key, name: t.payee_all ?? t.payee, count: 0 }
    entry.count += 1
    byKey.set(t.counterparty_key, entry)
  }
  return [...byKey.values()].filter(e => e.count > 1)
}

// Global search over payments / people / groups, plus jump-to-page. Opened with
// Cmd/Ctrl-K or from Search in the menu. Up/Down move, Enter opens, Esc closes.
export default function CommandPalette() {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    function onKey(e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === PALETTE_KEY) {
        e.preventDefault()
        setOpen(o => !o)
      }
    }
    const show = () => setOpen(true)
    window.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_PALETTE_EVENT, show)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_PALETTE_EVENT, show)
    }
  }, [])

  return open ? <Palette onClose={() => setOpen(false)} /> : null
}

function Palette({ onClose }) {
  const navigate = useNavigate()
  const { multiple } = useLedger()
  const listId = useId()
  const [query, setQuery] = useState('')
  const [txns, setTxns] = useState([])
  const [people, setPeople] = useState([])
  const [groups, setGroups] = useState([])
  // null until the person moves: then the first result.
  const [active, setActive] = useState(null)
  // A failed search says so quietly, with a retry; it is never "No matches".
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // The words the results on screen are for, and whether Enter is waiting for them.
  const [searched, setSearched] = useState('')
  const entered = useRef(false)
  const dialog = useDialog({ onCancel: onClose })
  // Opened over a modal dialog (a payment's drawer), the page behind is inert and so is
  // anything drawn there: the palette goes inside that dialog, and Escape closes it first.
  // Taken once, before this palette registers itself as the top dialog.
  const [host] = useState(topDialog)
  // Not over a dialog: the panel would open behind it.
  const canAsk = useChat().offered && !host
  const openAsk = useOpenAsk()

  // Debounced fetch across payments, people and groups.
  useEffect(() => {
    const term = query.trim()
    if (!term) { setTxns([]); setPeople([]); setGroups([]); setFailed(false); return }
    let current = true
    const t = setTimeout(async () => {
      try {
        const [tx, pp, gg] = await Promise.all([
          api.get(`/transactions?q=${encodeURIComponent(term)}&include=annotation&limit=${FETCH_LIMIT}`),
          api.get(`/people?q=${encodeURIComponent(term)}`),
          api.get(`/groups?q=${encodeURIComponent(term)}`),
        ])
        if (!current) return
        setTxns(tx); setPeople(pp.slice(0, 5)); setGroups(gg.slice(0, 5))
        setFailed(false)
        setActive(null)
        setSearched(term)
      } catch (_) {
        if (!current) return
        setFailed(true)
        setSearched(term)
      }
    }, 200)
    return () => { current = false; clearTimeout(t) }
  }, [query, attempt])

  // Flatten every result into one ordered list so keyboard nav is uniform.
  const items = useMemo(() => {
    const term = query.trim().toLowerCase()
    const pageMatches = (term
      ? PAGES.filter(p => [p.label, ...(oldNames[p.to] ?? [])].some(w => w.toLowerCase().includes(term)))
      : PAGES
    ).map(p => ({ kind: 'page', key: `page:${p.to}`, icon: p.icon, label: p.label, run: () => navigate(p.to) }))

    const payeeMatches = payeeSummaries(txns).map(e => ({
      kind: 'payee',
      key: `payee:${e.key}`,
      icon: Receipt,
      label: `${e.name} - all transactions`,
      meta: 'all months',
      run: () => navigate(
        txnFilterPath({ payeeKeys: [e.key], month: ALL_TIME }),
        { state: { payeeName: e.name } },
      ),
    }))

    // Each one opens itself: the Transactions page switches to its month
    // and opens its panel, whatever the period was when the search started.
    const txnMatches = txns.slice(0, LISTED_PAYMENTS).map(t => ({
      kind: 'txn',
      key: `txn:${t.id}`,
      icon: Receipt,
      label: t.payee,
      meta: <>{dayjs(t.txn_date).format('DD MMM')} · <Amount value={t.amount} decimals={0} debitCredit={t.debit_credit} />{multiple && t.account_label ? ` · ${t.account_label}` : ''}</>,
      run: () => navigate(`/transactions?txn=${encodeURIComponent(t.id)}`),
    }))

    // A person filters Transactions to theirs across every month (the
    // People page's "matched" link, over all time), never to a text search.
    const peopleMatches = people.map(p => ({
      kind: 'person',
      key: `person:${p.id}`,
      icon: Users,
      label: p.name,
      meta: p.upi ? 'person' : 'person · no match set',
      run: () => p.upi
        ? navigate(txnFilterPath({ person: p.upi, month: ALL_TIME }), { state: { personName: p.name } })
        : navigate('/people'),
    }))

    const groupMatches = groups.map(g => ({
      kind: 'group',
      key: `group:${g.id}`,
      icon: Layers,
      label: g.name,
      meta: 'group',
      run: () => navigate(`/people/groups?group=${encodeURIComponent(g.id)}`),
    }))

    const typed = query.trim()
    const askAi = canAsk ? [{
      kind: 'ask',
      key: 'ask',
      icon: MessageSquare,
      label: typed ? `Ask Solon: "${typed}"` : 'Ask Solon',
      run: () => openAsk(typed),
    }] : []

    return [...pageMatches, ...payeeMatches, ...txnMatches, ...peopleMatches, ...groupMatches, ...askAi]
  }, [query, txns, people, groups, navigate, multiple, canAsk, openAsk])

  // Ask Solon is last, so it is the first only when nothing else matches.
  const highlighted = Math.min(active ?? 0, items.length - 1)

  const runItem = useCallback((item) => {
    if (!item) return
    item.run()
    onClose()
  }, [onClose])

  // Enter on Ask Solon alone, before the search has answered, waits for it: a payee may
  // match yet, and a question is not to be sent in its place.
  const searching = query.trim() !== '' && searched !== query.trim()
  useEffect(() => {
    if (!entered.current || searching) return
    entered.current = false
    if (items.length === 1) runItem(items[0])
  }, [searching, items, runItem])

  function onKeyDown(e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(Math.min(highlighted + 1, items.length - 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(Math.max(highlighted - 1, 0)) }
    else if (e.key === 'Enter') {
      e.preventDefault()
      const item = items[highlighted]
      if (item?.kind === 'ask' && searching && active === null) entered.current = true
      else runItem(item)
    }
  }

  const GROUP_TITLES = { ask: null, page: 'Go to', payee: 'Payees', txn: 'Transactions', person: 'People', group: 'Groups' }
  const optionId = i => `${listId}-${i}`
  let lastKind = null

  const overlay = (
    <div className="fixed inset-0 z-modal flex items-start justify-center bg-black/60 px-4 pt-[12vh]" onClick={onClose}>
      <div
        {...dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Search"
        className="w-[36rem] max-w-full overflow-hidden rounded-panel border border-border bg-surface shadow-dialog outline-none"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
          <Search size={16} aria-hidden="true" className="text-muted" />
          <input
            data-autofocus
            value={query}
            onChange={e => { setQuery(e.target.value); setActive(null); entered.current = false }}
            onKeyDown={onKeyDown}
            placeholder="Search or jump to a page"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={items.length ? optionId(highlighted) : undefined}
            aria-label="Search"
            className="min-w-0 flex-1 bg-transparent text-base text-ink outline-none"
          />
          <Kbd>Esc</Kbd>
        </div>

        <div id={listId} role="listbox" aria-label="Results" className="max-h-[52vh] overflow-y-auto py-1">
          {failed && (
            <p className="flex items-center justify-center gap-2 px-4 py-3 text-sm text-negative" role="status">
              Couldn't search just now.
              <button
                type="button"
                onClick={() => setAttempt(n => n + 1)}
                className="rounded-control underline underline-offset-2 hover:text-ink"
              >
                Retry
              </button>
            </p>
          )}
          {items.length === 0 ? (
            !failed && (
              <p className="px-4 py-6 text-center text-base text-muted">
                {query.trim() ? 'No matches.' : 'Type to search.'}
              </p>
            )
          ) : (
            items.map((item, i) => {
              const showHeader = item.kind !== lastKind
              lastKind = item.kind
              const Icon = item.icon
              return (
                <div key={item.key} role="presentation">
                  {showHeader && GROUP_TITLES[item.kind] && (
                    <p role="presentation" className="px-4 pb-1 pt-2 text-sm text-muted">
                      {GROUP_TITLES[item.kind]}
                    </p>
                  )}
                  <div
                    id={optionId(i)}
                    role="option"
                    aria-selected={i === highlighted}
                    onClick={() => runItem(item)}
                    onMouseEnter={() => setActive(i)}
                    className={`flex w-full cursor-pointer items-center gap-3 px-4 py-2 text-left transition-colors duration-fast pointer-coarse:min-h-11 ${
                      i === highlighted ? 'bg-active' : ''
                    }`}
                  >
                    <Icon size={16} aria-hidden="true" className="shrink-0 text-muted" />
                    <span className="flex-1 truncate text-base text-ink">{item.label}</span>
                    {item.meta && <span className="num shrink-0 text-sm text-muted">{item.meta}</span>}
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
  return host ? createPortal(overlay, host) : overlay
}
