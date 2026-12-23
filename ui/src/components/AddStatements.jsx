import { useCallback, useEffect, useRef, useState } from 'react'
import { Upload as UploadIcon, FileText, X, AlertTriangle, AlertCircle, ArrowRight } from 'lucide-react'
import { Link } from 'react-router-dom'
import { api, pollAnnotationJob } from '../lib/api.js'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import ImportMapping from './ImportMapping.jsx'
import NameField from './NameField.jsx'
import { Button, Card, IconButton, Input } from './ui'
import { cx } from './ui/cx.js'
import { statementSpan } from '../lib/dates.js'
import { sortedText } from '../lib/annotationSummary.js'
import { count } from '../lib/plural.js'
import { couldnt, errorReason } from '../lib/errors.js'

// Adding statements: choose or drop the files, send them one by one, and follow
// each one until it is sorted.

// A link inside a sentence: underlined, so it does not lean on colour to be found.
const LINK = 'rounded-control text-ink underline underline-offset-2 hover:text-muted'

// What can be added. The server decides by what is in the file; this only keeps
// an obvious mistake (a photo, a text note) from being sent at all.
const isStatementFile = f => f.type === 'application/pdf' || /\.(pdf|csv|xlsx|xls)$/i.test(f.name)
const NOT_A_STATEMENT = "isn't a PDF, CSV, XLSX or XLS file. Only those can be added."

// One line per file in a drop: what went in, then how sorting is going. The
// states are ready (chosen, not sent), uploading, sorting, sorted, and failed
// (the file did not go in: the reason is shown and the file can be retried).
function balanceLine(check) {
  if (!check || check.checked === 0) return 'No running balance in this file, so it could not be checked'
  return check.balanced
    ? 'Balance checks out'
    : `Balance check: ${check.consistent} of ${check.checked} steps reconcile`
}

// What the file brought: all of it, or only what the account did not have yet.
function addedLine(statement) {
  const already = statement.rows_already_in ?? 0
  if (already === 0) return `${count(statement.rows_added ?? statement.transaction_count, 'payment')} added`
  return `${count(statement.rows_added, 'new payment')}, ${already} already in your ledger`
}

function sortLine(entry) {
  if (entry.status === 'sorted') return entry.outcome ? sortedText(entry.outcome.sorted, entry.outcome.needYou) : 'Sorting finished'
  if (entry.status === 'sortFailed') return `Sorting stopped${entry.message ? ` (${entry.message})` : ''}. Use Sort again below.`
  if (!entry.job) return 'Getting started…'
  if (entry.job.status === 'queued') return 'Waiting to sort'
  const { processed = 0, total = 0 } = entry.job
  return total ? `Sorting ${processed} of ${total}` : 'Sorting'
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
  if (statement.account_moved) return <p className="mt-0.5 text-xs text-muted">Moved to {label}</p>
  if (!statement.account_is_new) return <p className="mt-0.5 text-xs text-muted">Added to {label}</p>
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
    <p ref={lineRef} tabIndex={-1} className="mt-0.5 text-xs text-muted outline-none">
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
        {status === 'ready' && <p className="mt-0.5 text-xs text-muted">Ready to add</p>}
        {status === 'uploading' && !entry.ask && <p className="mt-0.5 text-xs text-muted">Reading the statement…</p>}
        {status === 'failed' && <p className="mt-0.5 text-xs text-negative">{entry.message}</p>}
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
        {added && <p className="mt-0.5 text-xs text-muted">{added}</p>}
        {statement?.account_id && (
          <AccountLine
            statement={statement}
            label={accountLabel ?? statement.account_label}
            accountNamed={accountNamed}
            onName={name => onNameAccount(statement.account_id, name)}
          />
        )}
        {statement?.transfers_paired > 0 && (
          <p className="mt-0.5 text-xs text-muted">
            {count(statement.transfers_paired, 'transfer')} paired with your other accounts
          </p>
        )}
        {/* Warnings belong to the file they came from, so they sit on its row instead of in a toast. */}
        {statement?.warnings?.map(w => <p key={w} className="mt-0.5 text-xs text-warning">{w}</p>)}
        {['sorting', 'sorted', 'sortFailed'].includes(status) && (
          <p className={cx('mt-0.5 text-xs', status === 'sortFailed' ? 'text-warning' : 'text-ink')}>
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
  // The app-wide accounts and months: told when a statement lands or an account is named.
  const { reload: reloadLedger } = useLedger()
  const [accounts, setAccounts] = useState([])
  // A quiet read: the labels only say where each file went.
  const loadAccounts = useCallback(async () => {
    try { setAccounts(await api.get('/accounts') ?? []) } catch { /* the label from the upload stays */ }
  }, [])
  useEffect(() => { loadAccounts() }, [loadAccounts])
  const loadStatements = useCallback(async () => {
    try { return await api.get('/statements') } catch { return null }
  }, [])
  const onChanged = useCallback(() => { loadAccounts(); reloadLedger() }, [loadAccounts, reloadLedger])
  async function onNameAccount(accountId, name) {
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
  const { removable, hosted } = useDemoData()
  const { watchJobs } = useAnnotationJob()
  // The files of this drop, one entry each, and the ones refused up front.
  const [entries, setEntries] = useState([])
  const [refused, setRefused] = useState([])
  const [password, setPassword] = useState('')
  const [uploading, setUploading] = useState(false)
  const nextId = useRef(0)
  const [dragOver, setDragOver] = useState(false)
  // Where focus goes when a file row is taken away (Escape on its form, Leave it out,
  // Remove): the next row, or the drop zone's file picker. Never the page.
  const dropRef = useRef(null)
  const rowRefs = useRef({})
  const focusAfterRemoval = useRef(null)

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

  // Take the PDFs, say which of the others were left out. Only files that are
  // finished and sorted make way for the new ones: a file still being read or
  // sorted belongs to a drop in progress and must stay on the page.
  function addFiles(files) {
    const picked = Array.from(files)
    const pdfs = picked.filter(isStatementFile)
    setRefused(picked.filter(f => !isStatementFile(f)).map(f => `${f.name} ${NOT_A_STATEMENT}`))
    if (pdfs.length === 0) return
    setEntries(list => [
      ...list.filter(e => e.status !== 'sorted'),
      ...pdfs.map(file => ({ id: nextId.current++, file, status: 'ready' })),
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

  // When the job ends, what to tell the person comes from the same place as
  // the statements table and To sort: the server's own count of sorted
  // payments for this statement, not the job's counters.
  function trackSorting(id, statementId, jobId) {
    pollAnnotationJob(jobId, j => patchEntry(id, { job: j }))
      .then(async result => {
        const row = (await loadStatements())?.find(r => r.id === statementId)
        const outcome = row ? { sorted: row.sorted_count, needYou: row.txn_count - row.sorted_count } : null
        patchEntry(id, { status: 'sorted', result, outcome })
      })
      .catch(e => {
        patchEntry(id, { status: 'sortFailed', message: errorReason(e) })
        loadStatements()
      })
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
      onChanged()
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

  // One file after another: each has its own result, so a bad file does not
  // lose the others. The server starts sorting a statement the moment it lands;
  // this only follows that work.
  async function handleUpload() {
    const todo = entries.filter(e => ['ready', 'failed'].includes(e.status))
    if (todo.length === 0) return
    setUploading(true)
    for (const entry of todo) await sendEntry(entry)
    setUploading(false)
  }

  const accountLabels = new Map(accounts.map(a => [a.id, a.account_label]))
  const namedAccounts = new Set(accounts.filter(a => a.name).map(a => a.id))

  // The account of a drop, once nothing in it is still being read or sorted.
  const sortedEntries = entries.filter(e => e.status === 'sorted')
  const busy = entries.some(e => ['uploading', 'sorting'].includes(e.status))
  const todoCount = entries.filter(e => ['ready', 'failed'].includes(e.status)).length
  const finished = !busy && sortedEntries.length > 0
    ? {
        ...sortedEntries.reduce((t, e) => ({
          sorted: t.sorted + (e.outcome?.sorted ?? 0),
          needYou: t.needYou + (e.outcome?.needYou ?? 0),
        }), { sorted: 0, needYou: 0 }),
        noModel: sortedEntries.some(e => e.result.ai_active === false),
        modelError: sortedEntries.map(e => e.result.llm_error).find(Boolean) ?? null,
      }
    : null

  // The one primary action of the screen is adding what is waiting; once nothing is
  // waiting, the way on (To sort) takes it.
  const addWaiting = entries.some(e => ['ready', 'failed', 'uploading'].includes(e.status))

  return (
    <>
      {removable && (
        <div className="flex items-start gap-3 rounded-panel border border-warning bg-surface px-4 py-3">
          <AlertTriangle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-warning" />
          <p className="text-sm text-ink">
            Your ledger still has sample data. Use Remove sample data in the bar above first, so it
            doesn&apos;t mix with your own statement.
          </p>
        </div>
      )}

      {/* Drop zone: a label around the real file input, so it is a tab stop that opens the
          picker from the keyboard, and the whole zone takes a click or a drop. */}
      <label
        onDragOver={e => { e.preventDefault(); if (!removable) setDragOver(true) }}
        onDragLeave={() => setDragOver(false)}
        onDrop={e => { if (removable) e.preventDefault(); else onDrop(e) }}
        // While sample data is in the ledger a statement can't be added. The zone
        // says why in readable words and sits on the quiet ground; the disabled
        // input inside it is what assistive tech reads as off.
        className={cx(
          'relative flex flex-col items-center rounded-panel border-2 border-dashed px-6 py-10 text-center transition-colors duration-base',
          'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
          removable
            ? 'cursor-not-allowed border-border-strong bg-raised'
            : dragOver
              ? 'cursor-pointer border-ink bg-raised'
              : 'cursor-pointer border-control hover:bg-hover',
        )}
      >
        <UploadIcon size={32} aria-hidden="true" className={cx('mb-3', removable ? 'text-faint' : 'text-muted')} />
        {removable ? (
          <span className="text-sm text-muted">Remove the sample data to add your own statements</span>
        ) : (
          <>
            <span className="text-sm text-ink">Drop your bank statements here, or click to browse</span>
            <span className="mt-1 text-xs text-muted">PDF, CSV, XLSX or XLS. You can add several at once.</span>
          </>
        )}
        <input
          ref={dropRef}
          type="file"
          accept=".pdf,.csv,.xlsx,.xls,application/pdf,text/csv"
          multiple
          onChange={onFileChange}
          disabled={removable}
          className="sr-only"
        />
      </label>

      {refused.length > 0 && (
        <div role="alert" className="flex items-start gap-3 rounded-panel border border-negative bg-surface px-4 py-3">
          <AlertCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-negative" />
          <div className="space-y-1">
            {refused.map(m => <p key={m} className="text-sm text-ink">{m}</p>)}
          </div>
        </div>
      )}

      {entries.length === 0 && !hosted && !removable && (
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted marker:text-faint">
          <li>
            Works with Kotak statements, and with other banks when the statement has a
            running-balance column.
          </li>
          <li>
            Any date range works, a mid-month download included. Payments you already have are
            skipped, so statements can overlap.
          </li>
          <li>
            Spreadsheets (CSV, XLSX, XLS) from any bank work too. A new layout asks what each
            column is, and the next file like it goes in by itself.
          </li>
          <li>Password-protected PDFs work: enter the password after you choose the file.</li>
          <li>
            Your statement stays on this computer. If you connect an online AI model in Settings,
            each payment&apos;s date, amount, description and note are sent to it for sorting,
            along with a few similar payments you have already sorted and how you sorted them.
          </li>
          <li>
            What happens next: the balance is checked, then sorting starts by itself. Whatever
            it can&apos;t decide waits for you in Check.
          </li>
        </ul>
      )}

      {entries.length > 0 && (
        <Card padded={false} className="overflow-hidden">
          <ul className="divide-y divide-rule">
            {entries.map(entry => (
              <FileRow
                key={entry.id}
                entry={entry}
                accountLabel={accountLabels.get(entry.statement?.account_id)}
                accountNamed={namedAccounts.has(entry.statement?.account_id)}
                onNameAccount={onNameAccount}
                onAnswer={answerEntry}
                rowRef={el => { if (el) rowRefs.current[entry.id] = el; else delete rowRefs.current[entry.id] }}
                onRemove={['ready', 'failed', 'needs'].includes(entry.status)
                  ? () => removeEntry(entry.id)
                  : null}
              />
            ))}
          </ul>
        </Card>
      )}

      {addWaiting && (
        <div className="flex flex-wrap items-center gap-3">
          <div className="w-64 max-w-full">
            <Input
              type="password"
              aria-label="Password (if a PDF is locked)"
              value={password}
              onChange={e => setPassword(e.target.value)}
              placeholder="Password (if a PDF is locked)"
            />
          </div>
          <Button variant="primary" icon={UploadIcon} onClick={handleUpload} disabled={uploading}>
            {uploading ? 'Adding…' : todoCount > 1 ? `Add ${todoCount} statements` : 'Add statement'}
          </Button>
        </div>
      )}

      {finished && (
        <Card role="status" className="space-y-3">
          <p className="text-sm text-ink">{`Finished: ${sortedText(finished.sorted, finished.needYou)}`}</p>
          {finished.needYou > 0 ? (
            <Button as={Link} to="/check" variant={addWaiting ? 'secondary' : 'primary'}>
              Sort the rest <ArrowRight size={16} aria-hidden="true" />
            </Button>
          ) : (
            <Button as={Link} to="/transactions" variant={addWaiting ? 'secondary' : 'primary'}>
              See your payments <ArrowRight size={16} aria-hidden="true" />
            </Button>
          )}
          {finished.modelError && (
            <p className="text-xs text-warning">
              Your AI model stopped answering, so what it hadn&apos;t reached was left for you.
              Check it in{' '}
              <Link to="/settings/model" className={LINK}>Settings › Model</Link>{' '}
              and use Sort again to try the rest.
            </p>
          )}
          {finished.noModel && (
            <p className="text-xs text-muted">
              No model is connected, so only your rules and remembered payees were used. Connect one in{' '}
              <Link to="/settings/model" className={LINK}>Settings › Model</Link>{' '}
              and use Sort again to try the rest.
            </p>
          )}
        </Card>
      )}
    </>
  )
}
