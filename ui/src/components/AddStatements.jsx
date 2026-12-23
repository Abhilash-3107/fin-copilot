import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, AlertTriangle, FileText, FileUp, X } from 'lucide-react'
import { Link, useNavigate } from 'react-router-dom'
import { api, pollAnnotationJob } from '../lib/api.js'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import { usePeriod } from '../contexts/PeriodContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import ImportMapping from './ImportMapping.jsx'
import LiveCategorising from './LiveCategorising.jsx'
import NameField from './NameField.jsx'
import Steps from './Steps.jsx'
import { Button, Card, IconButton, Input, Page, PageHeader } from './ui'
import { cx } from './ui/cx.js'
import { statementSpan } from '../lib/dates.js'
import { monthName } from '../lib/months.js'
import { count } from '../lib/plural.js'
import { couldnt, errorReason } from '../lib/errors.js'

// Adding statements, the first two of the three steps: choose or drop the files, which are
// sent one by one, watch each transaction get its category, and land on the month.
// Anything the person has to hear first (a warning, a file left out, no model) keeps them
// here, with the way on.

// A link inside a sentence: underlined, so it does not lean on colour to be found.
const LINK = 'rounded-control text-ink underline underline-offset-2 hover:text-muted'

// What can be added. The server decides by what is in the file; this only keeps
// an obvious mistake (a photo, a text note) from being sent at all.
const isStatementFile = f => f.type === 'application/pdf' || /\.(pdf|csv|xlsx|xls)$/i.test(f.name)
const NOT_A_STATEMENT = "isn't a PDF, CSV, XLSX or XLS file. Only those can be added."

// One line per file in a drop: what went in, then how categorising is going. The
// states are ready (chosen, not sent), uploading, sorting, sorted, needs (the file
// asks a question) and failed (it did not go in: the reason is shown and it can be retried).
function balanceLine(check) {
  if (!check || check.checked === 0) return 'No running balance in this file, so it could not be checked'
  return check.balanced
    ? 'Balance checks out'
    : `Balance check: ${check.consistent} of ${check.checked} steps reconcile`
}

// What the file brought: all of it, or only what the account did not have yet.
function addedLine(statement) {
  const already = statement.rows_already_in ?? 0
  if (already === 0) return `${count(statement.rows_added ?? statement.transaction_count, 'transaction')} added`
  return `${count(statement.rows_added, 'new transaction')}, ${already} already in your ledger`
}

const categorisedText = (done, left) => `${done} categorised, ${left} ${left === 1 ? 'needs' : 'need'} you`

function sortLine(entry) {
  if (entry.status === 'sorted') return entry.outcome ? categorisedText(entry.outcome.sorted, entry.outcome.needYou) : 'Categorised'
  if (entry.status === 'sortFailed') return `Categorising stopped${entry.message ? ` (${entry.message})` : ''}. Use Categorise again on Statements.`
  if (!entry.job) return 'Getting started…'
  if (entry.job.status === 'queued') return 'Waiting to categorise'
  const { processed = 0, total = 0 } = entry.job
  return total ? `Categorising ${processed} of ${total}` : 'Categorising'
}

// Where the statement went: into an account the ledger already had, or a new
// one, which is the moment to give it a name. Focus follows the keyboard: Escape
// returns to "Name it", saving lands on the line that now says the name.
function AccountLine({ statement, label, onName, accountNamed }) {
  const [naming, setNaming] = useState(false)
  const [named, setNamed] = useState(false)
  const lineRef = useRef(null)
  const nameItRef = useRef(null)
  // Where focus goes when the input closes. Null until the input has been used,
  // so a row that is only drawn never takes focus.
  const returnTo = useRef(null)
  useEffect(() => {
    if (naming || !returnTo.current) return
    const target = returnTo.current === 'button' ? nameItRef.current ?? lineRef.current : lineRef.current
    target?.focus()
    returnTo.current = null
  }, [naming])

  // Moved since it was added: the line says where it is now.
  if (statement.account_moved) return <p className="mt-0.5 text-sm text-muted">Moved to {label}</p>
  if (!statement.account_is_new) return <p className="mt-0.5 text-sm text-muted">Added to {label}</p>
  if (naming) {
    return (
      <div className="mt-1">
        <NameField
          initial=""
          onSave={async name => {
            if (await onName(name)) {
              returnTo.current = 'line'
              // A blank name clears it: nothing was named, so "Name it" stays.
              if (name.trim()) setNamed(true)
              setNaming(false)
            }
          }}
          onCancel={() => { returnTo.current = 'button'; setNaming(false) }}
        />
      </div>
    )
  }
  return (
    <p ref={lineRef} tabIndex={-1} className="mt-0.5 text-sm text-muted outline-none">
      Added to a new account, {label}.
      {/* Named here, in the column form, or from the statement list: nothing left to offer. */}
      {!named && !accountNamed && label === statement.account_label && (
        <>
          {' '}
          <button ref={nameItRef} type="button" onClick={() => setNaming(true)} className={LINK}>
            Name it
          </button>
        </>
      )}
    </p>
  )
}

// What the person has answered so far, with the newest on top. An account chosen
// replaces a new account named, and the other way round: a file goes to one.
function mergeAnswer(before, next) {
  const merged = { ...(before ?? {}), ...(next ?? {}) }
  if (next?.account_id) delete merged.new_account_name
  if (next?.new_account_name) delete merged.account_id
  return merged
}

function FileRow({ entry, onRemove, accountLabel, accountNamed, onNameAccount, onAnswer, rowRef }) {
  const { file, status, statement } = entry
  const added = statement && (
    <>
      {statementSpan(statement)}
      {' - '}{addedLine(statement)}
      {' - '}{balanceLine(statement.balance_check)}
    </>
  )
  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      className="flex items-start gap-3 px-3 py-3 outline-none sm:px-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
    >
      <FileText size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted max-sm:hidden" />
      <div className="min-w-0 flex-1">
        <span className="break-all text-sm text-ink">{file.name}</span>
        {status === 'ready' && <p className="mt-0.5 text-sm text-muted">Waiting</p>}
        {status === 'uploading' && !entry.ask && <p className="mt-0.5 text-sm text-muted">Reading the statement…</p>}
        {status === 'failed' && <p className="mt-0.5 text-sm text-negative">{entry.message}</p>}
        {entry.ask && (status === 'needs' || status === 'uploading') && (
          <ImportMapping
            key={entry.ask.detail + entry.ask.needs.join()}
            ask={entry.ask}
            file={file}
            busy={status === 'uploading'}
            error={entry.message}
            onSubmit={answer => onAnswer(entry, answer)}
            onCancel={() => onAnswer(entry, null)}
          />
        )}
        {added && <p className="mt-0.5 text-sm text-muted">{added}</p>}
        {statement?.account_id && (
          <AccountLine
            statement={statement}
            label={accountLabel ?? statement.account_label}
            accountNamed={accountNamed}
            onName={name => onNameAccount(statement.account_id, name)}
          />
        )}
        {statement?.transfers_paired > 0 && (
          <p className="mt-0.5 text-sm text-muted">
            {count(statement.transfers_paired, 'transfer')} paired with your other accounts
          </p>
        )}
        {/* Warnings belong to the file they came from, so they sit on its row instead of in a toast. */}
        {statement?.warnings?.map(w => <p key={w} className="mt-0.5 text-sm text-warning">{w}</p>)}
        {['sorting', 'sorted', 'sortFailed'].includes(status) && (
          <p className={cx('mt-0.5 text-sm', status === 'sortFailed' ? 'text-warning' : 'text-ink')}>
            {sortLine(entry)}
          </p>
        )}
      </div>
      {onRemove && <IconButton size="sm" icon={X} label={`Remove ${file.name}`} onClick={onRemove} />}
    </li>
  )
}

export default function AddStatements() {
  const toast = useToast()
  const navigate = useNavigate()
  const { removable, hosted, refresh: refreshDemoData } = useDemoData()
  const { watchJobs } = useAnnotationJob()
  const { setMonth } = usePeriod()
  const { reload: reloadMonths } = useMonthStates()
  // The app-wide accounts and months: told when a statement lands or an account is named.
  const { months = [], reload: reloadLedger } = useLedger()
  const [accounts, setAccounts] = useState([])
  // The files of this drop, one entry each, and the ones refused up front.
  const [entries, setEntries] = useState([])
  const [refused, setRefused] = useState([])
  const [password, setPassword] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const [sent, setSent] = useState(0)
  const [seeding, setSeeding] = useState(false)
  const [live, setLive] = useState({ month: null, found: 0, done: 0 })
  const nextId = useRef(0)
  const mounted = useRef(true)
  // Where focus goes when a file row is taken away (Escape on its form, Leave it out,
  // Remove): the next row, or the drop zone's file picker. Never the page.
  const dropRef = useRef(null)
  const rowRefs = useRef({})
  const focusAfterRemoval = useRef(null)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // A quiet read: the labels only say where each file went.
  const loadAccounts = useCallback(async () => {
    try { setAccounts(await api.get('/accounts') ?? []) } catch { /* the label from the upload stays */ }
  }, [])
  useEffect(() => { loadAccounts() }, [loadAccounts])

  async function nameAccount(accountId, name) {
    try {
      await api.patch(`/accounts/${accountId}`, { name })
      await loadAccounts()
      reloadLedger()
      return true
    } catch (e) {
      toast(couldnt('name this account', e), 'error')
      return false
    }
  }

  const patchEntry = useCallback((id, patch) => {
    setEntries(list => list.map(e => (e.id === id ? { ...e, ...patch } : e)))
  }, [])

  function removeEntry(id) {
    const at = entries.findIndex(e => e.id === id)
    const next = entries[at + 1] ?? entries[at - 1]
    focusAfterRemoval.current = next ? next.id : 'drop'
    setEntries(list => list.filter(e => e.id !== id))
  }

  useEffect(() => {
    const target = focusAfterRemoval.current
    if (target === null) return
    focusAfterRemoval.current = null
    ;(target === 'drop' ? dropRef.current : rowRefs.current[target])?.focus()
  }, [entries])

  // Take the statement files, say which of the others were left out. Only files that are
  // finished make way for the new ones: a file still being read or categorised belongs to
  // a drop in progress and must stay on the page.
  function addFiles(files) {
    const picked = Array.from(files)
    const ours = picked.filter(isStatementFile)
    setRefused(picked.filter(f => !isStatementFile(f)).map(f => `${f.name} ${NOT_A_STATEMENT}`))
    if (ours.length === 0) return
    setEntries(list => [
      ...list.filter(e => e.status !== 'sorted'),
      ...ours.map(file => ({ id: nextId.current++, file, status: 'ready' })),
    ])
  }

  function onDrop(e) {
    e.preventDefault()
    setDragOver(false)
    addFiles(e.dataTransfer.files)
  }

  function onFileChange(e) {
    addFiles(e.target.files)
    // Clear the input so picking the same file again (after an upload, a
    // delete or Remove) still fires a change event.
    e.target.value = ''
  }

  // When the job ends, what to tell the person comes from the same place as the
  // statements table and Check: the server's own count for this statement.
  function trackSorting(id, statementId, jobId) {
    pollAnnotationJob(jobId, j => patchEntry(id, { job: j }))
      .then(async result => {
        const row = (await api.get('/statements').catch(() => null))?.find(r => r.id === statementId)
        const outcome = row ? { sorted: row.sorted_count, needYou: row.txn_count - row.sorted_count } : null
        patchEntry(id, { status: 'sorted', result, outcome })
      })
      .catch(e => patchEntry(id, { status: 'sortFailed', message: errorReason(e) }))
  }

  // Send one file. `answer` is what a spreadsheet's form collected (the columns,
  // the account, or "add it anyway"); the same file goes again with it. A file
  // the server cannot place yet comes back as a question (a 422 with `needs`),
  // which the row asks in place; anything else it says is the reason it failed.
  async function sendEntry(entry, answer = null) {
    // Every answer given for this file goes with each try: "Add it anyway" after the
    // column form still carries the columns and the account.
    const given = answer ? mergeAnswer(entry.answer, answer) : null
    patchEntry(entry.id, { status: 'uploading', message: null, answer: given })
    try {
      const form = new FormData()
      form.append('file', entry.file)
      if (password) form.append('password', password)
      for (const [key, value] of Object.entries(given ?? {})) form.append(key, String(value))
      const result = await api.upload('/statements/upload', form)
      if (result.sorting_job_id) {
        patchEntry(entry.id, { status: 'sorting', statement: result, job: null, ask: null, answer: null })
        watchJobs()
        trackSorting(entry.id, result.id, result.sorting_job_id)
      } else {
        patchEntry(entry.id, { status: 'sortFailed', statement: result, message: "it couldn't be queued", ask: null, answer: null })
      }
      loadAccounts()
      reloadLedger()
    } catch (e) {
      if (e?.status === 422 && e.body?.needs) {
        // Asked again after an answer: the earlier one keeps what the person chose.
        patchEntry(entry.id, { status: 'needs', ask: e.body, message: null })
      } else if (answer && entry.ask && e?.status === 422) {
        // The answer was not enough (the columns do not read, the name is taken):
        // the form stays open with the reason.
        patchEntry(entry.id, { status: 'needs', message: errorReason(e) })
      } else {
        // A refusal with a reason of its own ("Nothing new: ...", "already added") reads as it is.
        patchEntry(entry.id, { status: 'failed', ask: null, answer: null, message: e?.status === 409 ? e.message : couldnt('read this file', e) })
      }
    }
  }

  // The form on a file's row: null means the person left the file out.
  async function answerEntry(entry, answer) {
    if (answer === null) {
      removeEntry(entry.id)
      return
    }
    await sendEntry(entry, answer)
  }

  // Files go in by themselves, one after another, so a bad one does not lose the others.
  // The server starts categorising a statement the moment it lands.
  const sending = useRef(false)
  const waiting = entries.find(e => e.status === 'ready')
  useEffect(() => {
    if (!waiting || sending.current) return
    sending.current = true
    // `sent` starts the next one once this one is done.
    sendEntry(waiting).finally(() => { sending.current = false; setSent(n => n + 1) })
  }, [waiting?.id, sent]) // eslint-disable-line react-hooks/exhaustive-deps

  function retry() {
    setEntries(list => list.map(e => (e.status === 'failed' ? { ...e, status: 'ready' } : e)))
  }

  async function loadDemoData() {
    setSeeding(true)
    try {
      const s = await api.post('/data/demo')
      toast(`Demo loaded: ${count(s.transactions, 'transaction')} across ${count(s.months, 'month')}`, 'success', 5000)
      refreshDemoData()
      reloadLedger()
      reloadMonths()
      setMonth(null)
      navigate('/month')
    } catch (e) {
      toast(couldnt('load demo data', e), 'error')
      setSeeding(false)
    }
  }

  const accountLabels = new Map(accounts.map(a => [a.id, a.account_label]))
  const namedAccounts = new Set(accounts.filter(a => a.name).map(a => a.id))

  const added = entries.filter(e => e.statement)
  const statementIds = added.map(e => e.statement.id)
  const asking = entries.some(e => e.ask)
  const working = !asking && entries.some(e => ['ready', 'uploading', 'sorting'].includes(e.status))
  const settled = entries.length > 0 && !entries.some(e => ['ready', 'uploading', 'sorting', 'needs'].includes(e.status))
  const sortedEntries = entries.filter(e => e.status === 'sorted')
  const needYou = sortedEntries.reduce((t, e) => t + (e.outcome?.needYou ?? 0), 0)
  const noModel = needYou > 0 && sortedEntries.some(e => e.result.ai_active === false)
  const modelError = sortedEntries.map(e => e.result.llm_error).find(Boolean) ?? null
  // Something the person has to hear before moving on keeps them here.
  const quiet = settled && refused.length === 0 && !noModel && !modelError && entries.every(e =>
    e.status === 'sorted' && !e.statement.warnings?.length && e.statement.balance_check?.balanced !== false)

  // The month the statements belong to: the one holding most of what they brought.
  async function monthAdded() {
    try {
      const lists = await Promise.all(statementIds.map(id => api.get(`/transactions?statement_id=${id}&limit=1000`)))
      const per = new Map()
      for (const row of lists.flat()) per.set(row.txn_date.slice(0, 7), (per.get(row.txn_date.slice(0, 7)) ?? 0) + 1)
      const [best] = [...per].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))
      if (best) return best[0]
    } catch { /* the statement says which month it starts in */ }
    return added.at(-1)?.statement.statement_month ?? null
  }

  const leaving = useRef(false)
  async function goToMonth() {
    if (leaving.current) return
    leaving.current = true
    const [month, list] = await Promise.all([monthAdded(), api.get('/accounts').catch(() => [])])
    if (!mounted.current) return
    reloadLedger()
    reloadMonths()
    setMonth(month)
    const account = added.map(e => e.statement)
      .find(s => s.account_is_new && !list?.find(a => a.id === s.account_id)?.name)
    navigate(month ? `/month/${month}` : '/month', {
      replace: true,
      state: {
        added: {
          transactions: added.reduce((t, e) => t + (e.statement.rows_added ?? e.statement.transaction_count ?? 0), 0),
          transfers: added.reduce((t, e) => t + (e.statement.transfers_paired ?? 0), 0),
          account: account ? { id: account.account_id, label: account.account_label } : null,
        },
      },
    })
  }
  useEffect(() => { if (quiet) goToMonth() }, [quiet]) // eslint-disable-line react-hooks/exhaustive-deps

  const hasData = months.length > 0
  // Moves whenever a job says it has got further, so the rows are read again.
  const progress = entries.reduce((t, e) => t + (e.job?.processed ?? 0) + (e.status === 'sorted' ? 1 : 0), 0)
  const step = statementIds.length === 0 ? 0 : 1
  const title = step === 0
    ? 'Add your bank statement'
    : working ? `Categorising${live.month ? ` ${monthName(live.month)}` : ''}` : 'Statement added'
  const notes = step === 0
    ? ['PDF, CSV or Excel, the whole month', 'Every transaction gets a category', 'Whenever you like']
    : [live.found ? `${count(live.found, 'transaction')} found` : 'Added', live.found ? `${live.done} of ${live.found} done` : '', 'Whenever you like']
  const empty = entries.length === 0
  const failed = entries.filter(e => e.status === 'failed')
  const lockable = failed.some(e => /\.pdf$/i.test(e.file.name))

  return (
    <Page>
      <PageHeader
        title={title}
        actions={working && statementIds.length > 0
          ? <Button variant="ghost" onClick={goToMonth}>Go to the month now</Button>
          : hasData && empty && <Button as={Link} to="/month">Cancel</Button>}
      />
      <Steps at={step} notes={notes} />

      <div className="mt-6 flex flex-col gap-4 max-nav:mt-3">
        {removable && (
          <div className="flex items-start gap-3 rounded-panel border border-warning bg-surface px-4 py-3">
            <AlertTriangle size={16} aria-hidden="true" className="mt-1 shrink-0 text-warning" />
            <p className="text-ink">
              Your ledger still has sample data. Use Remove sample data in the bar above first, so it
              doesn&apos;t mix with your own statement.
            </p>
          </div>
        )}

        {refused.length > 0 && (
          <div role="alert" className="flex items-start gap-3 rounded-panel border border-negative bg-surface px-4 py-3">
            <AlertCircle size={16} aria-hidden="true" className="mt-1 shrink-0 text-negative" />
            <div className="space-y-1">
              {refused.map(m => <p key={m} className="text-ink">{m}</p>)}
            </div>
          </div>
        )}

        {working && statementIds.length > 0 && (
          <LiveCategorising statementIds={statementIds} progress={progress} onCounts={setLive} />
        )}

        {!empty && (
          <Card padded={false} className="overflow-hidden">
            <ul className="divide-y divide-rule">
              {entries.map(entry => (
                <FileRow
                  key={entry.id}
                  entry={entry}
                  accountLabel={accountLabels.get(entry.statement?.account_id)}
                  accountNamed={namedAccounts.has(entry.statement?.account_id)}
                  onNameAccount={nameAccount}
                  onAnswer={answerEntry}
                  rowRef={el => { if (el) rowRefs.current[entry.id] = el; else delete rowRefs.current[entry.id] }}
                  onRemove={['failed', 'needs'].includes(entry.status) || (entry.status === 'ready' && entry.id !== waiting?.id)
                    ? () => removeEntry(entry.id)
                    : null}
                />
              ))}
            </ul>
          </Card>
        )}

        {failed.length > 0 && (
          <div className="flex flex-wrap items-center gap-3">
            {lockable && (
              <div className="w-72 max-w-full">
                <Input
                  type="password"
                  aria-label="Password (if a PDF is locked)"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') retry() }}
                  placeholder="Password (if a PDF is locked)"
                />
              </div>
            )}
            <Button variant={added.length ? 'secondary' : 'primary'} onClick={retry}>Try again</Button>
          </div>
        )}

        {settled && !quiet && added.length > 0 && (
          <div role="status" className="space-y-3">
            {modelError && (
              <p className="text-warning">
                Your AI model stopped answering, so what it had not reached was left for you. Check it in{' '}
                <Link to="/settings/model" className={LINK}>Settings › Model</Link>, then use Categorise again on Statements.
              </p>
            )}
            {noModel && (
              <p className="text-muted">
                No model is connected, so only your rules and remembered payees were used.{' '}
                {needYou === 1 ? '1 transaction is' : `${needYou} transactions are`} left for you to categorise. You can connect one in{' '}
                <Link to="/settings/model" className={LINK}>Settings › Model</Link>.
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" onClick={goToMonth}>See the month</Button>
              {needYou > 0 && <Button as={Link} to="/check">Check {needYou === 1 ? 'it' : 'them'}</Button>}
            </div>
          </div>
        )}

        {/* A label around the real file input, so it is a tab stop that opens the picker from the
            keyboard, and the whole zone takes a click or a drop. Once files are chosen it is a
            small button for more. */}
        <label
          onDragOver={e => { e.preventDefault(); if (!removable) setDragOver(true) }}
          onDragLeave={() => setDragOver(false)}
          onDrop={e => { if (removable) e.preventDefault(); else onDrop(e) }}
          className={cx(
            'relative flex flex-col items-center justify-center text-center transition-colors duration-base',
            'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
            empty
              ? 'min-h-[27rem] gap-2.5 rounded-panel border-[1.5px] border-dashed px-6 py-8 max-nav:min-h-[22rem]'
              : 'min-h-11 self-start rounded-control bg-raised px-4 font-medium text-ink',
            removable
              ? 'cursor-not-allowed border-border-strong bg-raised'
              : dragOver ? 'cursor-pointer border-accent bg-tint' : cx('cursor-pointer hover:bg-hover', empty && 'border-control'),
          )}
        >
          {!empty ? 'Add another file' : (
            <>
              <FileUp size={44} strokeWidth={1.25} aria-hidden="true" className={removable ? 'text-faint' : 'text-accent'} />
              {removable ? (
                <span className="text-muted">Remove the sample data to add your own statements</span>
              ) : (
                <>
                  <span className="text-[1.625rem] font-medium tracking-[-0.015em] text-ink max-nav:text-[1.3125rem]">Drop your statement here</span>
                  <span className="text-muted">We read every transaction and categorise it for you.</span>
                  <span aria-hidden="true" className="mt-3 inline-flex h-11 items-center rounded-control bg-accent px-5 font-semibold text-on-accent">Choose a file</span>
                  <span className="text-sm text-muted">Your statement stays on this computer.</span>
                </>
              )}
            </>
          )}
          <input
            ref={dropRef}
            type="file"
            aria-label={empty ? 'Choose a file' : 'Add another file'}
            accept=".pdf,.csv,.xlsx,.xls,application/pdf,text/csv"
            multiple
            onChange={onFileChange}
            disabled={removable}
            className="sr-only"
          />
        </label>

        {empty && !hosted && !removable && (
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-1">
            <details className="min-w-0 text-muted">
              <summary className="min-h-11 w-fit cursor-pointer content-center rounded-control">What can be added?</summary>
              <ul className="list-disc space-y-1.5 pl-5 text-sm marker:text-faint">
                <li>Kotak statements, and other banks when the statement has a running-balance column.</li>
                <li>Any date range, a mid-month download included. Transactions you already have are skipped, so statements can overlap.</li>
                <li>Spreadsheets (CSV, XLSX, XLS) from any bank. A new layout asks what each column is, and the next file like it goes in by itself.</li>
                <li>Password-protected PDFs: you are asked for the password if a file needs it.</li>
                <li>
                  Your statement stays on this computer. If you connect an online AI model in Settings, each
                  transaction&apos;s date, amount, description and note are sent to it for categorising, along with
                  a few similar ones you have already categorised.
                </li>
              </ul>
            </details>
            {!hasData && <Button variant="ghost" className="max-sm:-ml-4" onClick={loadDemoData} loading={seeding}>Try it with demo data</Button>}
          </div>
        )}
      </div>
    </Page>
  )
}
