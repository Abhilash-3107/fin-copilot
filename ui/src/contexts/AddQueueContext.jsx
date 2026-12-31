import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { api, pollAnnotationJob } from '../lib/api.js'
import { useAnnotationJob } from './AnnotationJobContext.jsx'
import { useLedger } from './LedgerContext.jsx'
import { couldnt, errorReason } from '../lib/errors.js'

// The files being added. They live above the pages, so a file that was chosen is sent
// wherever the person goes meanwhile, and is either added or reported. States per file:
// ready (chosen, not sent), uploading, sorting, sorted, needs (the file asks a question),
// sortFailed and failed (it did not go in: the reason is kept).

const AddQueueContext = createContext(null)

// What can be added. The server decides by what is in the file; this only keeps
// an obvious mistake (a photo, a text note) from being sent at all.
const isStatementFile = f => f.type === 'application/pdf' || /\.(pdf|csv|xlsx|xls)$/i.test(f.name)
const NOT_A_STATEMENT = "isn't a PDF, CSV, XLSX or XLS file. Only those can be added."

export const UNSENT = ['ready', 'uploading', 'needs']
export const IN_FLIGHT = [...UNSENT, 'sorting']

const unremarkable = e => e.status === 'sorted' && !e.statement.warnings?.length && e.statement.balance_check?.balanced !== false

// What the person has answered so far, with the newest on top. An account chosen
// replaces a new account named, and the other way round: a file goes to one.
function mergeAnswer(before, next) {
  const merged = { ...(before ?? {}), ...(next ?? {}) }
  if (next?.account_id) delete merged.new_account_name
  if (next?.new_account_name) delete merged.account_id
  return merged
}

// Sending the same file again only helps when the failure was not about the file:
// the connection, the server, or a password that can now be given.
const canRetry = e => !e?.status || e.status >= 500 || /password/i.test(e.message ?? '')

// What a set of files brought, for the note on the month.
export function addReport(entries, refused = []) {
  const added = entries.filter(e => e.statement)
  const sum = pick => added.reduce((t, e) => t + (pick(e.statement) ?? 0), 0)
  return {
    transactions: sum(s => s.rows_added ?? s.transaction_count),
    transfers: sum(s => s.transfers_paired),
    already: sum(s => s.rows_already_in),
    unchecked: added.some(e => !e.statement.balance_check?.checked),
    months: [...new Set(added.flatMap(e => e.months ?? []))].sort(),
    statements: added.map(e => ({ id: e.statement.id, name: e.file.name })),
    pending: entries.filter(e => e.status === 'ready' || e.status === 'uploading').length,
    asking: entries.filter(e => e.status === 'needs').map(e => e.file.name),
    failed: [
      ...entries.filter(e => e.status === 'failed').map(e => `${e.file.name} was not added. ${e.message}`),
      ...refused,
    ],
  }
}

let batches = 0
const newBatch = () => `${Date.now().toString(36)}-${++batches}`

// The same each time a file is sent, so the server can tell a copy (the browser sends a
// request again by itself when the connection drops) from the file being chosen again.
// Not crypto.randomUUID, which a page opened over the home network does not have.
const newUploadId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

export function AddQueueProvider({ children }) {
  const { watchJobs } = useAnnotationJob()
  const { reload: reloadLedger } = useLedger()
  const [entries, setEntries] = useState([])
  const [refused, setRefused] = useState([])
  const [password, setPassword] = useState('')
  const [batch, setBatch] = useState(newBatch)
  const [sent, setSent] = useState(0)
  const nextId = useRef(0)
  const latest = useRef({})
  latest.current = { entries, refused }

  const patchEntry = useCallback((id, patch) => {
    setEntries(list => list.map(e => (e.id === id ? { ...e, ...patch } : e)))
  }, [])

  const removeEntry = useCallback(id => setEntries(list => list.filter(e => e.id !== id)), [])
  const removeStatement = useCallback(id => setEntries(list => list.filter(e => e.statement?.id !== id)), [])

  // Take the statement files, say which of the others were left out. Only files that are
  // finished make way for the new ones: a file still being read or categorised belongs to
  // a drop in progress and must stay.
  const addFiles = useCallback(files => {
    const picked = Array.from(files)
    const ours = picked.filter(isStatementFile)
    setRefused(picked.filter(f => !isStatementFile(f)).map(f => `${f.name} ${NOT_A_STATEMENT}`))
    if (ours.length === 0) return
    if (!latest.current.entries.some(e => IN_FLIGHT.includes(e.status))) setBatch(newBatch())
    setEntries(list => [
      ...list.filter(e => e.status !== 'sorted'),
      ...ours.map(file => ({ id: nextId.current++, uploadId: newUploadId(), file, status: 'ready' })),
    ])
  }, [])

  // When the job ends, what to tell the person comes from the same place as the
  // statements table and Check: the server's own count for this statement.
  const trackSorting = useCallback((id, statementId, jobId) => {
    pollAnnotationJob(jobId, j => patchEntry(id, { job: j }))
      .then(async result => {
        const row = (await api.get('/statements').catch(() => null))?.find(r => r.id === statementId)
        const outcome = row ? { sorted: row.sorted_count, needYou: row.txn_count - row.sorted_count } : null
        patchEntry(id, { status: 'sorted', result, outcome })
      })
      .catch(e => patchEntry(id, { status: 'sortFailed', message: errorReason(e) }))
  }, [patchEntry])

  // Send one file. `answer` is what a spreadsheet's form collected (the columns,
  // the account, or "add it anyway"); the same file goes again with it. A file
  // the server cannot place yet comes back as a question (a 422 with `needs`),
  // which the row asks in place; anything else it says is the reason it failed.
  async function sendEntry(entry, answer = null) {
    // Every answer given for this file goes with each try: "Add it anyway" after the
    // column form still carries the columns and the account.
    const given = answer ? mergeAnswer(entry.answer, answer) : null
    patchEntry(entry.id, { status: 'uploading', message: null, answer: given, seen: false })
    try {
      const form = new FormData()
      form.append('file', entry.file)
      form.append('upload_id', entry.uploadId)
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
      // Which months it reaches, for the note on the month.
      api.get(`/transactions?statement_id=${result.id}&limit=1000`)
        .then(rows => patchEntry(entry.id, { months: [...new Set((rows ?? []).map(r => r.txn_date.slice(0, 7)))] }))
        .catch(() => {})
      reloadLedger?.()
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
        patchEntry(entry.id, {
          status: 'failed', ask: null, answer: null, retry: canRetry(e),
          message: e?.status === 409 ? e.message : couldnt('read this file', e),
        })
      }
    }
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

  // Closing the tab would lose the files not sent yet, so the browser asks first.
  const unsent = entries.some(e => UNSENT.includes(e.status))
  useEffect(() => {
    if (!unsent) return undefined
    const ask = event => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', ask)
    return () => window.removeEventListener('beforeunload', ask)
  }, [unsent])

  const retry = useCallback(() => {
    setEntries(list => list.map(e => (e.status === 'failed' && e.retry ? { ...e, status: 'ready' } : e)))
  }, [])

  // What the person has had on the screen. A new visit starts without it.
  const markSeen = useCallback(() => {
    setEntries(list => list.map(e => (IN_FLIGHT.includes(e.status) ? e : { ...e, seen: true })))
    setRefused([])
  }, [])
  const tidy = useCallback(() => {
    if (latest.current.entries.some(e => IN_FLIGHT.includes(e.status))) return
    // A new batch with it, so a note on a month does not count what is no longer here.
    setBatch(newBatch())
    setEntries(list => list.filter(e => !e.seen && !unremarkable(e)))
  }, [])

  const value = useMemo(() => ({
    entries, refused, password, batch, setPassword, addFiles, removeEntry, removeStatement, retry, markSeen, tidy,
  }), [entries, refused, password, batch, addFiles, removeEntry, removeStatement, retry, markSeen, tidy])

  return (
    <AddQueueContext.Provider value={{ ...value, sendEntry }}>
      {children}
    </AddQueueContext.Provider>
  )
}

// Nothing is being added where there is no queue (a screen shown on its own).
const NO_QUEUE = { entries: [], refused: [], batch: null, removeStatement: () => {} }

export function useAddQueue() {
  return useContext(AddQueueContext) ?? NO_QUEUE
}
