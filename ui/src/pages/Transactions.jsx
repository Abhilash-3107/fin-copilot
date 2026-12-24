import { useCallback, useEffect, useMemo, useRef, useState, Fragment } from 'react'
import { useSearchParams, useLocation } from 'react-router-dom'
import { RefreshCw, X } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { usePeriod, ALL_TIME } from '../contexts/PeriodContext.jsx'
import PeriodPicker from '../components/PeriodPicker.jsx'
import AccountFilter from '../components/AccountFilter.jsx'
import TransactionTable from '../components/TransactionTable.jsx'
import AnnotationPanel from '../components/AnnotationPanel.jsx'
import Amount from '../components/Amount.jsx'
import { usePrivacy } from '../contexts/PrivacyContext.jsx'
import {
  Button, Checkbox, Drawer, EmptyState, Field, IconButton, InlineError, Input, Page, PageHeader, SearchInput, Select, Skeleton,
} from '../components/ui'
import { useMediaQuery } from '../lib/useMediaQuery.js'
import { sourceFilterOptions } from '../lib/sources.js'
import { useDevMode } from '../contexts/DevModeContext.jsx'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import { useLoad } from '../lib/useLoad.js'
import { useOnUndone } from '../lib/undone.js'
import { useChangeMessage } from '../lib/undo.js'
import { closedMessage, monthName, monthOf, monthTitle } from '../lib/months.js'
import { shortName } from '../lib/text.js'

const PAGE_SIZE = 500

// A filter that takes several values: a checklist under its name, in the filter sheet.
function MultiFilter({ label, options, selected, onChange }) {
  return (
    <fieldset className="grid gap-1.5">
      <legend className="mb-1.5 text-sm font-medium text-ink">{label}{selected.size > 0 ? ` (${selected.size})` : ''}</legend>
      <div className="max-h-56 overflow-y-auto rounded-control border border-control bg-surface py-1">
        {options.length === 0 && <p className="px-3 py-1.5 text-sm text-muted">Nothing to pick from yet.</p>}
        {options.map(opt => {
          // An option may stand for several raw values that share one label
          // (e.g. rag_direct + rag_prompted -> "from history"); they toggle
          // as a unit.
          const values = opt.values ?? [opt.value]
          return (
            <Checkbox
              key={opt.label}
              label={opt.label}
              checked={values.every(v => selected.has(v))}
              onChange={e => {
                const next = new Set(selected)
                for (const v of values) {
                  if (e.target.checked) next.add(v)
                  else next.delete(v)
                }
                onChange(next)
              }}
              className="w-full px-3 py-1.5 hover:bg-hover pointer-coarse:min-h-11"
            />
          )
        })}
      </div>
    </fieldset>
  )
}

// What the server resolves for a payment's name, and whether its guess is held back
// while it waits on a pair; a row is refreshed from the payment's own read after an
// edit instead of working either out here.
const NAME_FIELDS = ['payee', 'payee_all', 'payee_name', 'display_name', 'note', 'note_is_yours', 'channel', 'transfer', 'waiting_on_pair']
// What a row holds of its payment's label, beside the names.
const LABEL_FIELDS = ['annotation_id', 'category', 'subcategory', 'merchant', 'tags', 'confidence', 'source', 'guess']

function nameFields(txn) {
  return Object.fromEntries(NAME_FIELDS.map(f => [f, txn[f]]))
}

function buildAnnotationMap(txns) {
  const map = {}
  for (const t of txns) {
    if (t.annotation_id) {
      map[t.id] = {
        id: t.annotation_id,
        category: t.category,
        subcategory: t.subcategory,
        merchant: t.merchant,
        tags: t.tags,
        confidence: t.confidence,
        source: t.source,
      }
    }
  }
  return map
}

// Whether a link names a slice of the ledger: the filters, a month or one payment.
const DEEP_LINK_KEYS = ['category', 'source', 'merchant', 'payee_key', 'person', 'q', 'month', 'txn', 'account', 'guess']
const isDeepLink = params => DEEP_LINK_KEYS.some(key => params.has(key))

// What an unpair did, in words: `to_sort` are the payments that went back to Check.
function unpairMessage({ to_sort: waiting = [], account_labels: labels = {} }) {
  if (waiting.length === 0) return 'Unpaired.'
  if (waiting.length > 1) return 'Unpaired. Both transactions are waiting in Check.'
  const account = labels[waiting[0]]
  return `Unpaired. ${account ? `The ${account} transaction is` : 'One transaction is'} waiting in Check.`
}

const NO_SOURCES = new Set()

const categoryName = c => (c === 'Uncategorized' ? 'No category' : c)

export default function Transactions() {
  const toast = useToast()
  const say = useChangeMessage()
  const { hidden: amountsHidden } = usePrivacy()
  const { accounts, multiple, accountId, setAccountId, loading: ledgerLoading } = useLedger()
  const { month: periodMonth, setMonth, ready: periodReady } = usePeriod()
  const [searchParams, setSearchParams] = useSearchParams()
  const location = useLocation()
  // The shared period drives the month filter; ALL_TIME means "no month filter".
  const month = periodMonth && periodMonth !== ALL_TIME ? periodMonth : ''
  // A deep link says which slice it means (its own account, or every account) before
  // the first ask, so the first list is already the one the page will show.
  const [filtersSeeded, setFiltersSeeded] = useState(false)
  // A link to one payment (the palette) says nothing of its month or account: they are
  // the payment's own, known once it has been read. The list waits for that too.
  const [linkPending, setLinkPending] = useState(false)
  // The account a link named, until the accounts are in and say whether the ledger has it;
  // `unknownAccount` is then the plain message that it does not.
  const requestedAccount = useRef(null)
  const [unknownAccount, setUnknownAccount] = useState(false)
  // Nothing is asked until the accounts, the period and the link are settled:
  // asking early and again when they arrive would replace the first answer, an
  // error included, and would show the list twice.
  const ready = periodReady && !ledgerLoading && filtersSeeded && !linkPending
  // The source filter is an internal: it exists in dev mode only. A ?source= link is read in dev mode only; with dev mode off
  // it takes no part and is dropped from the address, so the ledger shows every payment.
  const devMode = useDevMode()
  const [sourceWanted, setSourceFilter] = useState(new Set())
  const sourceFilter = useMemo(() => (devMode ? sourceWanted : NO_SOURCES), [devMode, sourceWanted])
  const [categoryFilter, setCategoryFilter] = useState(new Set())
  const [merchantFilter, setMerchantFilter] = useState('')
  // A Money Map row's payee: the grouping keys drive the query, name labels the chip.
  const [payeeFilter, setPayeeFilter] = useState(null)
  // Person filter carries {token, name}: token drives the query, name labels the chip.
  const [personFilter, setPersonFilter] = useState(null)
  // Only the best guesses waiting to be checked, and how many the other filters hold.
  const [guessOnly, setGuessOnly] = useState(false)
  const [guessCount, setGuessCount] = useState(0)
  const [minAmount, setMinAmount] = useState('')
  const [maxAmount, setMaxAmount] = useState('')
  const [sort, setSort] = useState('date')     // 'date' | 'amount'
  const [order, setOrder] = useState('desc')    // 'asc' | 'desc'
  const [selected, setSelected] = useState(new Set()) // selected txn ids for bulk actions
  const [search, setSearch] = useState('')
  // The query the server actually sees; trails `search` by the debounce delay.
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [facets, setFacets] = useState({ categories: [], sources: [] })
  const [categoryTree, setCategoryTree] = useState([])
  const [transactions, setTransactions] = useState([])
  // Count and debit/credit totals of every row the current filters match (all
  // pages), so a drill-through visibly adds up to the figure that was clicked.
  const [summary, setSummary] = useState(null)
  const [annotationMap, setAnnotationMap] = useState({})
  const [loading, setLoading] = useState(false)
  // Loading includes the wait for the accounts and period, so the page never
  // reads "No payments" before it has asked.
  const busy = loading || !ready
  // Each fetch that can fail keeps its error, so the block says so (with Retry)
  // instead of reading as "no transactions".
  const [loadError, setLoadError] = useState(null)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState(null)
  const [facetsError, setFacetsError] = useState(null)
  const [categoriesError, setCategoriesError] = useState(null)
  const [detailError, setDetailError] = useState(null)
  const [linkError, setLinkError] = useState(null) // {id, status} of a linked payment that could not open
  const [activeTxn, setActiveTxn] = useState(null)
  const [activeAnnotation, setActiveAnnotation] = useState(null)
  // The open payment's id, for work that finishes after the panel moved on (an undo from a toast).
  const activeIdRef = useRef(null)
  // The account filter as the page has it now, for a link that opens after the page has settled.
  const accountIdRef = useRef(accountId)
  accountIdRef.current = accountId
  activeIdRef.current = activeTxn?.id ?? null
  const loadRef = useRef(0)
  const facetsRef = useRef(0)

  // Stable serializations of the Set filters, for effect deps and API params.
  const sourceCsv = [...sourceFilter].sort().join(',')
  const categoryCsv = [...categoryFilter].sort().join(',')

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300)
    return () => clearTimeout(t)
  }, [search])

  // The filters alone: shared by the list and its one-line summary so the two
  // always describe the same rows.
  const buildScopeParams = useCallback(() => {
    const params = new URLSearchParams()
    if (accountId) params.set('account_id', accountId)
    if (month) params.set('month', month)
    if (debouncedSearch) params.set('q', debouncedSearch)
    if (categoryCsv) params.set('category', categoryCsv)
    if (sourceCsv) params.set('source', sourceCsv)
    if (merchantFilter) params.set('merchant', merchantFilter)
    for (const key of payeeFilter?.keys ?? []) params.append('payee_key', key)
    if (personFilter?.token) params.set('person', personFilter.token)
    if (minAmount !== '' && !Number.isNaN(Number(minAmount))) params.set('min_amount', minAmount)
    if (maxAmount !== '' && !Number.isNaN(Number(maxAmount))) params.set('max_amount', maxAmount)
    if (guessOnly) params.set('guess', 'true')
    return params
  }, [accountId, month, debouncedSearch, categoryCsv, sourceCsv, merchantFilter, payeeFilter, personFilter, minAmount, maxAmount, guessOnly])

  // The count on the "Best guesses" button, for what the other filters show. A failed count
  // leaves the button out; the list says what failed.
  const guessRef = useRef(0)
  const loadGuessCount = useCallback(async () => {
    const id = ++guessRef.current
    const params = buildScopeParams()
    params.set('guess', 'true')
    const totals = await api.get(`/transactions/summary?${params}`).catch(() => null)
    if (id === guessRef.current) setGuessCount(totals?.count ?? 0)
  }, [buildScopeParams])
  // For what finishes after the filters have moved on (a save, an undo from a toast).
  const guessCountLatest = useRef(loadGuessCount)
  guessCountLatest.current = loadGuessCount

  const buildFilterParams = useCallback(() => {
    const params = buildScopeParams()
    params.set('include', 'annotation')
    params.set('limit', PAGE_SIZE)
    params.set('sort', sort)
    params.set('order', order)
    return params
  }, [buildScopeParams, sort, order])

  const loadTransactions = useCallback(async () => {
    const id = ++loadRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const [txns, totals] = await Promise.all([
        api.get(`/transactions?${buildFilterParams()}`),
        api.get(`/transactions/summary?${buildScopeParams()}`).catch(() => null),
      ])
      if (id !== loadRef.current) return
      setSummary(totals)
      setTransactions(txns)
      setAnnotationMap(buildAnnotationMap(txns))
      setHasMore(txns.length === PAGE_SIZE)
      setSelected(new Set()) // a fresh result set invalidates the old selection
    } catch (e) {
      if (id === loadRef.current) setLoadError(e)
    } finally {
      if (id === loadRef.current) setLoading(false)
    }
  }, [buildFilterParams, buildScopeParams])

  async function loadMore() {
    const last = transactions.at(-1)
    if (!last) return
    setLoadingMore(true)
    setMoreError(null)
    try {
      const params = buildFilterParams()
      params.set('after', last.id)
      const more = await api.get(`/transactions?${params}`)
      setTransactions(prev => [...prev, ...more])
      setAnnotationMap(prev => ({ ...prev, ...buildAnnotationMap(more) }))
      setHasMore(more.length === PAGE_SIZE)
    } catch (e) {
      setMoreError(e)
    } finally {
      setLoadingMore(false)
    }
  }

  useEffect(() => { if (ready) loadTransactions() }, [ready, loadTransactions])
  useEffect(() => { if (ready) loadGuessCount() }, [ready, loadGuessCount])

  function toggleSort(col) {
    if (sort === col) setOrder(o => (o === 'asc' ? 'desc' : 'asc'))
    // Both sortable columns (date, amount) open on newest / largest first.
    else { setSort(col); setOrder('desc') }
  }

  function toggleSelect(id) {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  function toggleSelectAll() {
    setSelected(prev =>
      prev.size === transactions.length ? new Set() : new Set(transactions.map(t => t.id))
    )
  }

  const [bulkCategory, setBulkCategory] = useState('')
  // A selection that reaches into a closed month cannot be sorted: say which month.
  const { isClosed } = useMonthStates()
  const closedInSelection = selected.size > 0
    ? transactions.filter(t => selected.has(t.id) && isClosed(monthOf(t.txn_date))).map(t => monthOf(t.txn_date)).sort()[0] ?? null
    : null
  const [bulkApplying, setBulkApplying] = useState(false)

  // The bulk bar leaves the page when its Clear or Apply empties the selection, and focus
  // with it. Once the list has settled, focus lands on Select all, or on the search box when
  // the sorted rows have left the filtered list and there is no table.
  const selectAllRef = useRef(null)
  const searchRef = useRef(null)
  const refocus = useRef(false)
  useEffect(() => {
    if (!refocus.current || selected.size > 0 || loading) return
    refocus.current = false
    ;(selectAllRef.current ?? searchRef.current)?.focus()
  }, [selected, loading])

  function clearSelection() {
    refocus.current = true
    setSelected(new Set())
  }

  async function applyBulkCategory() {
    const [category, subcategory] = bulkCategory.includes(' › ')
      ? bulkCategory.split(' › ')
      : [bulkCategory, null]
    if (!category) return
    setBulkApplying(true)
    try {
      const { updated, skipped = [], change_id: change } = await api.post('/annotations/bulk-category', {
        transaction_ids: [...selected], category, subcategory: subcategory || null,
      })
      const gone = skipped.length
        ? ` · ${skipped.length} skipped (no longer exist${skipped.length === 1 ? 's' : ''})`
        : ''
      say(`Categorised ${count(updated, 'transaction')}${gone}`, change, { type: skipped.length ? 'info' : 'success' })
      refocus.current = true
      setSelected(new Set())
      setBulkCategory('')
      loadTransactions()
      loadGuessCount()
    } catch (e) {
      toast(couldnt('apply', e), 'error')
    } finally {
      setBulkApplying(false)
    }
  }

  // Filter dropdown options come from a scope-wide facets query, not from the
  // loaded page, so options that first appear beyond the current page (or that
  // an active filter would hide) are still offered.
  const loadFacets = useCallback(async () => {
    const id = ++facetsRef.current
    const params = new URLSearchParams()
    if (accountId) params.set('account_id', accountId)
    if (month) params.set('month', month)
    try {
      const next = await api.get(`/transactions/facets?${params}`)
      if (id !== facetsRef.current) return // a newer scope was asked for meanwhile
      setFacets(next)
      setFacetsError(null)
    } catch (e) {
      // The dropdowns keep their previous options; the bar says so, with Retry.
      if (id === facetsRef.current) setFacetsError(e)
    }
  }, [accountId, month])

  useEffect(() => { if (ready) loadFacets() }, [ready, loadFacets])

  // Full taxonomy for the bulk set-category picker (facets only list categories
  // already present in data; here the user can assign any of them).
  const loadCategories = useCallback(() => {
    setCategoriesError(null)
    api.get('/categories').then(setCategoryTree).catch(setCategoriesError)
  }, [])
  useEffect(() => { loadCategories() }, [loadCategories])

  const bulkOptions = (() => {
    const byId = Object.fromEntries(categoryTree.map(c => [c.id, c]))
    return categoryTree
      .filter(c => c.parent_id !== null)
      .map(c => `${byId[c.parent_id]?.name ?? '?'} › ${c.name}`)
      .sort()
  })()

  // Seed filters from the /transactions deep-link convention (category,
  // merchant, source, q, month). Runs on mount and whenever a new deep link
  // lands here; a month param is pushed into the shared period. Our own
  // writeback below also changes searchParams - the ref lets us tell the two
  // apart so a writeback never re-seeds (or clears the account filter).
  const lastWrittenParams = useRef(null)
  const pendingPayment = useRef(null)
  const scrollTarget = useRef(null)
  useEffect(() => {
    if (searchParams.toString() === lastWrittenParams.current) return
    const category = searchParams.get('category')
    const source = searchParams.get('source')
    const merchant = searchParams.get('merchant')
    const payeeKeys = searchParams.getAll('payee_key')
    const person = searchParams.get('person')
    const q = searchParams.get('q')
    setGuessOnly(searchParams.get('guess') === 'true')
    const m = searchParams.get('month')
    setCategoryFilter(category ? new Set(category.split(',')) : new Set())
    setSourceFilter(source ? new Set(source.split(',')) : new Set())
    setMerchantFilter(merchant ?? '')
    // The payee's name rides along in navigation state, like a person's; on a
    // cold link the chip reads what the server calls the payee once rows load.
    setPayeeFilter(payeeKeys.length ? { keys: payeeKeys, name: location.state?.payeeName ?? null } : null)
    // A person label may ride along in navigation state so the chip reads as a
    // name; on a cold link we only have the token, which is a fine chip label.
    setPersonFilter(person ? { token: person, name: location.state?.personName ?? person } : null)
    setSearch(q ?? '')
    setDebouncedSearch(q ?? '') // skip the debounce so the load isn't briefly unfiltered
    if (m && m !== periodMonth) setMonth(m)
    // A deep link means "this slice of everything": a lingering account filter would
    // AND with the link's filters and silently hide rows. A drill-through from a screen
    // that is looking at one account names it (`account`); any other link means every
    // account. A payment link (the palette) names one payment: openLinkedPayment keeps
    // the filter unless it would hide that payment.
    const linked = searchParams.get('txn')
    if (linked) {
      pendingPayment.current = linked
      setLinkPending(true)
    }
    const account = searchParams.get('account')
    setUnknownAccount(false)
    if (account) {
      requestedAccount.current = account
      setAccountId(account)
    } else if (isDeepLink(searchParams) && !linked) setAccountId('')
    setFiltersSeeded(true)
    // The month is in the period now: leaving it in the address would put it back on a
    // refresh, or after the user has chosen another month. The account stays: the address
    // follows the account filter.
    if (m) {
      const rest = new URLSearchParams(searchParams)
      rest.delete('month')
      lastWrittenParams.current = rest.toString()
      setSearchParams(rest, { replace: true })
    }
    // Deliberately only re-seed when the URL changes, not when the period or
    // user-edited filters change, so manual edits aren't clobbered.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])

  // A link's account that the ledger does not have shows every account (the filter
  // reads an unknown one as none): say so, and keep it out of the remembered filter.
  useEffect(() => {
    if (ledgerLoading || !requestedAccount.current) return
    const known = accounts.some(a => a.id === requestedAccount.current)
    requestedAccount.current = null
    if (known) return
    setAccountId('')
    setUnknownAccount(true)
    // And out of the address, where a reload would ask for it again.
    setSearchParams(prev => {
      const rest = new URLSearchParams(prev)
      rest.delete('account')
      lastWrittenParams.current = rest.toString()
      return rest
    }, { replace: true })
    // setAccountId is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ledgerLoading, accounts, searchParams])

  // Choosing an account answers the message.
  useEffect(() => { if (accountId) setUnknownAccount(false) }, [accountId])

  // Reflect filter edits back into the URL so any filtered view survives a
  // refresh and can be shared. `replace` keeps keystrokes out of history; the
  // shared period deliberately isn't written (it lives in PeriodContext and
  // follows the user across pages), so an incoming month param is absorbed
  // into the period and then dropped from the URL.
  const writebackArmed = useRef(false)
  useEffect(() => {
    // On mount this still sees pre-seed (empty) state - the seed effect's
    // setState hasn't rendered yet - so writing here would erase a deep link.
    // Skip once; the seeded state re-runs this effect with real values.
    if (!writebackArmed.current) {
      writebackArmed.current = true
      return
    }
    const next = new URLSearchParams()
    // The amounts are left out: a figure is never put in an address.
    if (accountId) next.set('account', accountId)
    if (categoryCsv) next.set('category', categoryCsv)
    if (sourceCsv) next.set('source', sourceCsv)
    if (merchantFilter) next.set('merchant', merchantFilter)
    for (const key of payeeFilter?.keys ?? []) next.append('payee_key', key)
    if (personFilter?.token) next.set('person', personFilter.token)
    if (search) next.set('q', search)
    if (guessOnly) next.set('guess', 'true')
    const s = next.toString()
    if (s === searchParams.toString()) return
    lastWrittenParams.current = s
    setSearchParams(next, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, categoryCsv, sourceCsv, merchantFilter, payeeFilter, personFilter, search, guessOnly])

  // The payment's own record decides what the panel shows: its annotation, if any.
  function showRecord(full) {
    setActiveTxn(prev => (prev?.id === full.id ? { ...prev, ...nameFields(full) } : prev))
    if (full.annotation_id) {
      setActiveAnnotation({
        id: full.annotation_id,
        category: full.category,
        subcategory: full.subcategory,
        merchant: full.merchant,
        tags: full.tags,
        confidence: full.confidence,
        source: full.source,
        // dev mode only: backend attaches the reasoning trace when DEV_MODE is on
        reasoning: full.reasoning ?? null,
      })
    } else {
      setActiveAnnotation(null)
    }
  }

  async function openAnnotationPanel(txn) {
    openedByLink.current = false
    setActiveTxn(txn)
    setActiveAnnotation(undefined) // sentinel: loading
    setDetailError(null)
    setLinkError(null)
    // Fetch full transaction to get annotation fields. When that fails the panel
    // must not pose as a new annotation for a payment that may already have one.
    try {
      showRecord(await api.get(`/transactions/${txn.id}`))
    } catch (e) {
      setDetailError(e)
    }
  }

  // A panel opened from a row hands focus back to that row when it closes. One opened by a
  // link (the palette) has nothing to hand it back to, so focus lands on the payment's row,
  // or on the search box when the payment is not in the list.
  const closedId = useRef(null)
  const openedByLink = useRef(false)
  function closePanel() {
    closedId.current = activeTxn?.id ?? null
    setActiveTxn(null)
    setActiveAnnotation(null)
    setDetailError(null)
    scrollTarget.current = null
  }
  useEffect(() => {
    if (activeTxn || closedId.current === null) return
    const id = closedId.current
    // The opener of a linked payment is whatever the search left focus on (its own button, the
    // page), never the row, so a link's panel always lands on the row.
    if (!openedByLink.current && document.activeElement && document.activeElement !== document.body) {
      closedId.current = null
      return
    }
    const row = document.querySelector(`[data-txn-id="${id}"]`)?.closest('tr')
    // A list still arriving (the link changed the month) has no row yet: wait for it, so the focus
    // lands on the payment's row and not on the search box.
    if (!row && loading) return
    closedId.current = null
    ;(row ?? searchRef.current)?.focus()
  }, [activeTxn, loading])

  // A link to one payment (the palette): show the month it is in, drop an account
  // filter that would hide it, and open it.
  function openLinkedPayment(id) {
    setLinkError(null)
    return api.get(`/transactions/${id}`)
      .then(full => {
        const m = String(full.txn_date).slice(0, 7)
        // The payment's own month: a month with a payment in it is always one the ledger has.
        setMonth(m)
        // The account filter stays unless it would hide this payment.
        if (accountIdRef.current && full.account_id !== accountIdRef.current) setAccountId('')
        setLinkPending(false)
        scrollTarget.current = full.id
        setDetailError(null)
        openedByLink.current = true
        setActiveTxn(full)
        showRecord(full)
      })
      .catch(e => {
        setLinkError({ id, status: e?.status })
        setLinkPending(false)
      })
      .finally(() => {
        setSearchParams(prev => {
          const next = new URLSearchParams(prev)
          next.delete('txn')
          return next
        }, { replace: true })
      })
  }

  useEffect(() => {
    const id = pendingPayment.current
    if (!id || ledgerLoading) return
    pendingPayment.current = null
    openLinkedPayment(id)
    // showRecord and the setters are stable in effect: only a new link or the
    // accounts finishing their load should run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, ledgerLoading])

  // Bring the linked payment's row into view once its month has loaded.
  useEffect(() => {
    if (!scrollTarget.current || loading) return
    const rows = [...document.querySelectorAll(`[data-txn-id="${scrollTarget.current}"]`)]
    const row = rows.find(el => el.offsetParent !== null) ?? rows[0]
    if (row) {
      row.scrollIntoView?.({ block: 'center' })
      scrollTarget.current = null
    }
  }, [transactions, loading])

  // Patch a saved annotation into the loaded rows in place. A full reload
  // would reset to page one and lose the scroll position, which punishes the
  // "walk down the list fixing categories" workflow. The edited row stays
  // visible even if it no longer matches an active filter - it drops out on
  // the next natural reload, which reads as less jarring than vanishing rows.
  function applySavedAnnotation(txnId, saved) {
    const ann = {
      id: saved.id,
      category: saved.category,
      subcategory: saved.subcategory,
      merchant: saved.merchant,
      tags: saved.tags,
      confidence: saved.confidence,
      source: saved.source,
      // A person's own answer is never a guess.
      guess: false,
    }
    setAnnotationMap(prev => ({ ...prev, [txnId]: ann }))
    setTransactions(prev => prev.map(t =>
      t.id === txnId ? { ...t, ...ann, id: t.id, annotation_id: saved.id } : t
    ))
    // Calling a paired payment something other than Self Transfers takes the pair
    // apart on the server: the payment on the other side is To sort again, so its
    // row must say so (and stop saying it moved).
    const partner = transactions.find(t => t.id === txnId)?.transfer?.transaction_id
    if (partner && saved.category !== 'Self Transfers') refreshPayments([partner])
    loadFacets() // a manual save can introduce a category new to this scope
    guessCountLatest.current()
    refreshName(txnId) // and a new merchant can change what the row is called
  }

  // Re-read payments whose labels changed together (a pair, an unpair, an undo of
  // either) and patch the loaded rows and the open panel where they stand, so the
  // page keeps its place and its selection.
  async function refreshPayments(ids) {
    const found = (await Promise.all(ids.map(id => api.get(`/transactions/${id}`).catch(() => null)))).filter(Boolean)
    const byId = new Map(found.map(full => [full.id, full]))
    const fieldsOf = full => Object.fromEntries([...NAME_FIELDS, ...LABEL_FIELDS].map(f => [f, full[f]]))
    setTransactions(prev => prev.map(t => (byId.has(t.id) ? { ...t, ...fieldsOf(byId.get(t.id)) } : t)))
    setAnnotationMap(prev => {
      const next = { ...prev }
      for (const full of found) {
        if (full.annotation_id) next[full.id] = buildAnnotationMap([full])[full.id]
        else delete next[full.id]
      }
      return next
    })
    const open = byId.get(activeIdRef.current)
    if (open) showRecord(open)
    loadFacets()
    guessCountLatest.current()
  }

  // After any undo. A few rows that are all on screen are patched where they stand; anything
  // else (a deleted statement coming back, a bulk change) is read again with the filters.
  useOnUndone(({ transactions: ids }) => {
    const loaded = new Set(transactions.map(t => t.id))
    if (ids.length > 0 && ids.length <= 20 && ids.every(id => loaded.has(id))) {
      refreshPayments(ids)
      return
    }
    loadTransactions()
    loadFacets()
    guessCountLatest.current()
    if (ids.includes(activeIdRef.current)) refreshPayments([activeIdRef.current])
  })

  // "Yes, that's right" from a guess's own panel: the single confirm, which can be taken back.
  async function confirmGuess(txn, annotation) {
    try {
      const res = await api.post(`/annotations/${annotation.id}/confirm`, { category: annotation.category })
      // The answer can settle others that waited on it: they are read again with it.
      const ids = [txn.id, ...(res.reevaluated ?? []).map(r => r.transaction_id)]
      closePanel()
      await refreshPayments(ids)
      say(`Confirmed ${shortName(txn.payee || txn.raw_description)} as ${annotation.category}`, res.change_id, { done: 'Back to a best guess' })
    } catch (e) {
      // 409: the category changed under the panel. Show what it is now.
      if (e.status === 409) await refreshPayments([txn.id])
      toast(couldnt('confirm it', e, monthOf(txn.txn_date)), 'error')
    }
  }

  // Take this payment's transfer pair apart; the toast says what is waiting in
  // To sort now (a side the user had labelled keeps its label and is not) and
  // can bring the pair back.
  async function unpairPayment(txn) {
    try {
      const res = await api.post('/transfers/unpair', { transaction_id: txn.id })
      await refreshPayments(res.unpaired)
      say(unpairMessage(res), res.change_id, { done: 'Paired again' })
    } catch (e) {
      toast(couldnt('unpair', e), 'error')
    }
  }

  async function refreshName(txnId) {
    try {
      const fields = nameFields(await api.get(`/transactions/${txnId}`))
      setTransactions(prev => prev.map(t => (t.id === txnId ? { ...t, ...fields } : t)))
    } catch (_) {
      // The row keeps its old name until the next load.
    }
  }

  // A rename changes names and nothing else, so the rows are updated where
  // they stand: the page keeps its place, its selection and the open payment.
  // A payee name reaches every payment to the payee, so the loaded ones of that
  // payee are re-read together; a payment's own name changes only its row.
  async function applyRename(updated, scope) {
    const fields = nameFields(updated)
    setActiveTxn(prev => ({ ...prev, ...fields }))
    setTransactions(prev => prev.map(t => (t.id === updated.id ? { ...t, ...fields } : t)))
    if (scope !== 'payee' || !updated.counterparty_key) return
    try {
      const rows = await api.get(`/transactions?${new URLSearchParams({
        payee_key: updated.counterparty_key, include: 'annotation', limit: 1000,
      })}`)
      const byId = new Map(rows.map(r => [r.id, nameFields(r)]))
      setTransactions(prev => prev.map(t => (byId.has(t.id) ? { ...t, ...byId.get(t.id) } : t)))
    } catch (_) {
      // The rows keep their old names until the next load.
    }
  }

  const sourceOptions = sourceFilterOptions(facets.sources)
  const categoryOptions = facets.categories.map(c => ({ value: c, label: categoryName(c) }))

  const amountSet = minAmount !== '' || maxAmount !== ''
  const filtersActive = Boolean(
    debouncedSearch || sourceFilter.size || categoryFilter.size || merchantFilter || payeeFilter || personFilter
    || amountSet || accountId || month || guessOnly
  )

  // The filters live in a sheet; this says how many of its own are set.
  const [sheetOpen, setSheetOpen] = useState(false)
  const sheetFilters = (sourceFilter.size ? 1 : 0) + (categoryFilter.size ? 1 : 0) + (amountSet ? 1 : 0) + (accountId ? 1 : 0)

  // A month's figures also wait on a transfer question asked in another month, whose own
  // transaction is not in this month's list: say which month answers it.
  const uncategorisedMonth = categoryCsv === 'Uncategorized' && Boolean(month)
  const loadElsewhere = useCallback(
    () => api.get(`/months/${month}`).then(m => m?.checklist?.uncategorised?.other_months ?? []),
    [month],
  )
  const { data: elsewhere } = useLoad(loadElsewhere, { enabled: ready && uncategorisedMonth })

  function clearSheetFilters() {
    setSourceFilter(new Set())
    setCategoryFilter(new Set())
    setMinAmount('')
    setMaxAmount('')
    setAccountId('')
  }

  // This month's "Spent" leaves out what was invested and what moved between your own
  // accounts, and both are in "out" here, one click from it. So a month with nothing but the
  // account narrowing it says how much of "out" they are. The server has Spent and invested;
  // the rest of "out" is the moves.
  const [notSpent, setNotSpent] = useState(null)
  useEffect(() => {
    setNotSpent(null)
    const params = buildScopeParams()
    if (!summary || !month || [...params.keys()].some(key => key !== 'month' && key !== 'account_id')) return
    let stale = false
    api.get(`/insights?${params}`).then(figures => {
      if (stale || figures?.month !== month || !figures.verdict) return
      const { money_out: spent, invested } = figures.verdict
      setNotSpent({ invested, moved: summary.money_out - spent - invested })
    }).catch(() => {}) // the line stands without it
    return () => { stale = true }
  }, [summary, month, buildScopeParams])
  const also = [['invested', 'invested'], ['moved', 'moved between your accounts']]
    .filter(([key]) => Math.round(notSpent?.[key] ?? 0) > 0)

  // On a phone those two go under the line, quieter: in the middle of it they push "in"
  // out of sight among the figures.
  const stacked = useMediaQuery('(max-width: 639px)')
  const notSpentWords = also.map(([key, words], at) => (
    <Fragment key={key}>{at > 0 && ' and '}<Amount value={notSpent[key]} decimals={0} /> {words}</Fragment>
  ))

  const summaryLine = busy ? 'Loading…' : loadError ? null : summary ? (
    <span>
      {count(summary.count, 'transaction')}
      {' · '}<Amount value={summary.money_out} decimals={0} /> out
      {!stacked && also.length > 0 && <>, including {notSpentWords}</>}
      {' · '}<Amount value={summary.money_in} decimals={0} /> in
      {stacked && also.length > 0 && <span className="block text-sm">Out includes {notSpentWords}</span>}
    </span>
  ) : (
    <span>{`${transactions.length}${hasMore ? '+' : ''} ${transactions.length === 1 ? 'transaction' : 'transactions'}`}</span>
  )

  // The amount range: two fields, always labelled, in the bar and in the sheet. A figure the
  // user types is as private as one the page shows, so with amounts hidden the fields are
  // blurred the way a figure is: still editable, their value unreadable.
  const mask = amountsHidden ? { className: 'blur-[5px]', 'data-privacy-mask': true } : {}
  const amountRange = (
    <div className="flex items-center gap-2">
      <div className="min-w-0 grow">
        <Input
          type="number"
          value={minAmount}
          onChange={e => setMinAmount(e.target.value)}
          placeholder="Min ₹"
          aria-label="Minimum amount"
          {...mask}
        />
      </div>
      <span aria-hidden="true" className="text-sm text-muted">to</span>
      <div className="min-w-0 grow">
        <Input
          type="number"
          value={maxAmount}
          onChange={e => setMaxAmount(e.target.value)}
          placeholder="Max ₹"
          aria-label="Maximum amount"
          {...mask}
        />
      </div>
    </div>
  )

  // What narrows the list, each with its own way out: the filters are behind a button,
  // so this is where a person sees why a transaction is not here.
  const accountLabel = accounts.find(a => a.id === accountId)?.account_label
  const chips = [
    multiple && accountLabel && { key: 'account', label: accountLabel, clear: () => setAccountId('') },
    ...[...categoryFilter].map(c => ({
      key: `category ${c}`,
      label: categoryName(c),
      clear: () => setCategoryFilter(prev => new Set([...prev].filter(x => x !== c))),
    })),
    sourceFilter.size > 0 && { key: 'source', label: `Source (${sourceFilter.size})`, clear: () => setSourceFilter(new Set()) },
    minAmount !== '' && { key: 'min', label: <>From <Amount value={Number(minAmount)} /></>, clear: () => setMinAmount('') },
    maxAmount !== '' && { key: 'max', label: <>Up to <Amount value={Number(maxAmount)} /></>, clear: () => setMaxAmount('') },
    merchantFilter && { key: 'merchant', label: merchantFilter, clear: () => setMerchantFilter('') },
    payeeFilter && {
      key: 'payee',
      label: `Payee: ${payeeFilter.name ?? transactions.find(t => t.payee_all)?.payee_all ?? payeeFilter.keys[0]}`,
      clear: () => setPayeeFilter(null),
    },
    personFilter && { key: 'person', label: `Person: ${personFilter.name}`, clear: () => setPersonFilter(null) },
  ].filter(Boolean)

  // A removed chip takes its button with it: focus goes to the chip now in its place, or to
  // the search box when none is left.
  const chipList = useRef(null)
  const removedChip = useRef(null)
  useEffect(() => {
    const at = removedChip.current
    if (at === null) return
    removedChip.current = null
    const left = chipList.current?.querySelectorAll('button') ?? []
    ;(left[at] ?? left[at - 1] ?? searchRef.current)?.focus()
  })
  const periodBox = useRef(null)
  // Under 640px the column headings are not there to press.

  return (
    <Page>
      <PageHeader
        title="Transactions"
        subtitle={summaryLine}
        actions={<IconButton icon={RefreshCw} label="Refresh" onClick={() => { loadTransactions(); loadGuessCount() }} loading={busy} className="ml-auto" />}
        className="max-sm:flex-nowrap max-sm:[&>div:last-child]:w-auto"
      />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="min-w-48 flex-1 max-sm:basis-full">
          <SearchInput
            ref={searchRef}
            value={search}
            onChange={e => setSearch(e.target.value)}
            onClear={() => setSearch('')}
            placeholder="Search transactions"
            aria-label="Search transactions"
          />
        </div>
        <div ref={periodBox} className="max-sm:min-w-32 max-sm:flex-1">
          <PeriodPicker className="w-36 max-sm:w-full" />
        </div>
        <Button className="max-sm:flex-1" aria-haspopup="dialog" onClick={() => setSheetOpen(true)}>
          Filter{sheetFilters > 0 ? `, ${sheetFilters}` : ''}
        </Button>
        {(guessCount > 0 || guessOnly) && (
          <Button
            aria-pressed={guessOnly}
            onClick={() => setGuessOnly(v => !v)}
            className="aria-pressed:border-accent aria-pressed:text-accent"
          >
            Best guesses, {guessCount}
          </Button>
        )}
        {facetsError && (
          <InlineError what="the filter options" error={facetsError} onRetry={loadFacets} compact />
        )}
      </div>

      {chips.length > 0 && (
        <ul ref={chipList} aria-label="Filters in use" className="mb-3 flex flex-wrap items-center gap-2">
          {chips.map((chip, at) => (
            <li key={chip.key}>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => { removedChip.current = at; chip.clear() }}
                title="Remove this filter"
                className="border-control!"
              >
                <span className="max-w-64 truncate">{chip.label}</span>
                <X size={14} aria-hidden="true" />
                <span className="sr-only">, remove filter</span>
              </Button>
            </li>
          ))}
        </ul>
      )}

      {uncategorisedMonth && elsewhere?.length > 0 && (
        <p className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-panel bg-surface px-4 py-3 text-sm text-ink">
          <span>{monthName(month)} also waits on a question about a transfer. It is answered in another month.</span>
          {elsewhere.map(other => (
            <Button
              key={other}
              size="sm"
              // The note goes with the month it spoke of: focus goes to where the month now shows.
              onClick={() => { setMonth(other); periodBox.current?.querySelector('select')?.focus() }}
            >
              See {monthTitle(other)}
            </Button>
          ))}
        </p>
      )}

      {/* Bulk action bar (4.12) */}
      {selected.size > 0 && (
        <div className="sticky top-0 z-sticky mb-3 flex flex-wrap items-center gap-3 rounded-panel border border-border bg-surface px-4 py-2.5">
          <span className="text-sm font-medium text-ink">{selected.size} selected</span>
          <Button size="sm" variant="ghost" onClick={clearSelection}>
            Clear
          </Button>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {categoriesError && (
              <InlineError what="the categories" error={categoriesError} onRetry={loadCategories} compact />
            )}
            <div className="w-56 max-w-full">
              <Select value={bulkCategory} onChange={e => setBulkCategory(e.target.value)} aria-label="Set category">
                <option value="">Set category…</option>
                {bulkOptions.map(opt => <option key={opt} value={opt}>{opt}</option>)}
              </Select>
            </div>
            {closedInSelection && <span className="text-sm text-muted" data-closed-note>{closedMessage(closedInSelection)}</span>}
            <Button variant="primary" onClick={applyBulkCategory} disabled={!bulkCategory || Boolean(closedInSelection)} loading={bulkApplying}>
              {bulkApplying ? 'Applying…' : 'Apply'}
            </Button>
          </div>
        </div>
      )}

      {unknownAccount && (
        <p role="status" className="mb-3 rounded-panel border border-warning bg-surface px-4 py-3 text-sm text-ink">
          That account isn't in your statements, so this shows every account.
        </p>
      )}
      {linkError && (
        <p role="alert" className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-panel border border-negative bg-surface px-4 py-3 text-sm text-ink">
          {linkError.status === 404 ? (
            <span>Couldn't find that transaction. It may have been removed.</span>
          ) : (
            <>
              <span>Couldn't open this transaction.</span>
              <Button size="sm" onClick={() => openLinkedPayment(linkError.id)}>Retry</Button>
            </>
          )}
        </p>
      )}

      {loadError ? (
        <InlineError what="your transactions" error={loadError} onRetry={loadTransactions} retrying={loading} />
      ) : busy && transactions.length === 0 ? (
        <Skeleton lines={6} label="Loading transactions" />
      ) : transactions.length === 0 ? (
        <EmptyState
          title="No transactions"
          description={filtersActive ? 'Nothing matches the search and filters.' : 'Add a statement to get started.'}
        />
      ) : (
        <>
          <div className="border-t border-rule">
            <TransactionTable
              transactions={transactions}
              annotationMap={annotationMap}
              activeId={activeTxn?.id}
              onSelect={openAnnotationPanel}
              showAccount={multiple && !accountId}
              selectable
              selected={selected}
              onToggle={toggleSelect}
              onToggleAll={toggleSelectAll}
              selectAllRef={selectAllRef}
              sort={sort}
              order={order}
              onSort={toggleSort}
            />
          </div>
          {moreError && (
            <InlineError what="more transactions" error={moreError} onRetry={loadMore} retrying={loadingMore} className="mt-3" />
          )}
          {hasMore && (
            <div className="flex justify-center py-4">
              <Button onClick={loadMore} loading={loadingMore}>
                {loadingMore ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          )}
        </>
      )}

      {/* Annotation panel */}
      {activeTxn && (
        <AnnotationPanel
          txn={activeTxn}
          annotation={activeAnnotation}
          onClose={closePanel}
          onSaved={applySavedAnnotation}
          onRenamed={applyRename}
          onNoted={updated => applyRename(updated, 'payment')}
          onUnpair={unpairPayment}
          onConfirm={confirmGuess}
          loadError={detailError}
          onRetryLoad={() => openAnnotationPanel(activeTxn)}
        />
      )}

      <Drawer
        open={sheetOpen}
        title="Filter"
        onClose={() => setSheetOpen(false)}
        footer={(
          <>
            <Button variant="ghost" onClick={clearSheetFilters} disabled={sheetFilters === 0}>Clear filters</Button>
            <Button variant="primary" onClick={() => setSheetOpen(false)}>Done</Button>
          </>
        )}
      >
        <div className="grid gap-4">
          {stacked && (
            <Field label="Sort by">
              <Select
                value={`${sort} ${order}`}
                onChange={e => { const [by, way] = e.target.value.split(' '); setSort(by); setOrder(way) }}
              >
                <option value="date desc">Newest first</option>
                <option value="date asc">Oldest first</option>
                <option value="amount desc">Largest first</option>
                <option value="amount asc">Smallest first</option>
              </Select>
            </Field>
          )}
          {multiple && <Field label="Account"><AccountFilter className="w-full" /></Field>}
          <fieldset className="grid gap-1.5">
            <legend className="mb-1.5 text-sm font-medium text-ink">Amount</legend>
            {amountRange}
          </fieldset>
          <MultiFilter label="Category" options={categoryOptions} selected={categoryFilter} onChange={setCategoryFilter} />
          {devMode && <MultiFilter label="Source" options={sourceOptions} selected={sourceFilter} onChange={setSourceFilter} />}
        </div>
      </Drawer>
    </Page>
  )
}
