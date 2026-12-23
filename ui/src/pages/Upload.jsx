import { useCallback, useEffect, useRef, useState } from 'react'
import { Zap, Check, AlertTriangle, ArrowRight } from 'lucide-react'
import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import { api } from '../lib/api.js'
import { useDevMode } from '../contexts/DevModeContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import AddStatements from '../components/AddStatements.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import ActionMenu from '../components/ActionMenu.jsx'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import Modal from '../components/Modal.jsx'
import BooksGrid from '../components/BooksGrid.jsx'
import NameField, { isFieldEnter } from '../components/NameField.jsx'
import {
  Button, Card, CardHeader, DataTable, InlineError, Input, Page, PageHeader, Pill, Skeleton, Tooltip,
} from '../components/ui'
import { formatStoredTime, statementSpan } from '../lib/dates.js'
import { annotationSummary, summaryDuration } from '../lib/annotationSummary.js'
import { count } from '../lib/plural.js'
import { couldnt } from '../lib/errors.js'

// A link inside a sentence: underlined, so it does not lean on colour to be found.
const LINK = 'rounded-control text-ink underline underline-offset-2 hover:text-muted'

// Running-balance reconciliation badge (4.20): turns the parser's balance-chain
// rigor into visible trust. A check when every consecutive pair reconciles, a
// warning when any break is found; nothing when there's no chain to check. A
// healthy statement is quiet (neutral), so the one that needs a look stands out.
function BalancedBadge({ check }) {
  if (!check || check.checked === 0) return <span className="text-xs text-muted">-</span>
  const ok = check.balanced
  return (
    <Tooltip content={ok
      ? 'Every running-balance step reconciles with its amount - the parse is internally consistent.'
      : "Some rows don't reconcile against the running balance; this statement may have been parsed imperfectly."}>
      <Pill tone={ok ? 'neutral' : 'warning'} icon={ok ? Check : AlertTriangle}>
        <span className="sr-only">{ok ? 'Balanced' : 'Not balanced'}: </span>
        {check.consistent}/{check.checked}
      </Pill>
    </Tooltip>
  )
}

// Coverage badge: how much of the statement is sorted. Full and none are quiet; partial
// is the one that asks for a look.
function CoverageBadge({ done, total }) {
  if (!total) return <span className="text-xs text-muted">-</span>
  const full = done >= total
  const none = done === 0
  const label = full ? 'Full' : none ? 'None' : 'Partial'
  return (
    <Pill tone={full || none ? 'neutral' : 'warning'}>
      {label} · {done}/{total}
    </Pill>
  )
}

// A dialog's text is built while it is closed, when there is no statement yet.
const spanOf = s => (s ? statementSpan(s) : '')

// What deleting a statement says. Payments that another statement also covered
// were skipped when that one was added (or moved in), so they go for good: one
// plain sentence.
function deleteDescription(statement) {
  if (!statement) return ''
  const shared = statement.shared_with_others ?? 0
  const sentence = shared > 0
    ? ` ${shared} of its payments ${shared === 1 ? 'is' : 'are'} also in another statement, which did not add ${shared === 1 ? 'it' : 'them'} again, so deleting this removes ${shared === 1 ? 'it' : 'them'} from your ledger.`
    : ''
  return `This will permanently remove "${statement.account_label} - ${statementSpan(statement)}" and all its payments.${sentence} This can't be undone.`
}

// "A new account" as a place to move a statement to: for one that ingest put in
// the wrong account (a second account that printed no number joins the bank's
// only account). It needs a name: without one, the two accounts would read the
// same everywhere.
function NewAccountForm({ onMove }) {
  const [name, setName] = useState('')
  const ready = name.trim() !== ''
  return (
    <div className="mt-4 border-t border-border pt-4">
      <h3 className="mb-2 text-sm font-medium text-ink">A new account</h3>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-40 flex-1">
          <Input
            aria-label="Name for the new account"
            aria-describedby="new-account-hint"
            placeholder="Name"
            required
            value={name}
            maxLength={60}
            onChange={e => setName(e.target.value)}
            onKeyDown={e => { if (isFieldEnter(e) && ready) onMove(name) }}
          />
        </div>
        <Button variant="primary" onClick={() => onMove(name)} disabled={!ready}>
          Move to a new account
        </Button>
      </div>
      <p id="new-account-hint" className="mt-1.5 text-xs text-muted">
        Give it a name, so you can tell the two accounts apart.
      </p>
    </div>
  )
}

export default function Upload() {
  const toast = useToast()
  const devMode = useDevMode()
  const { refresh: refreshDemoData } = useDemoData()
  // job is non-null while any run is tracked (here, another page, or
  // re-attached after a reload): one run at a time, so every Sort again waits.
  const { job, startAnnotation } = useAnnotationJob()
  // The app-wide accounts and months (the account filter and the period picker read
  // them): told when anything here changes a statement or its account's name.
  const { reload: reloadAppStatements } = useLedger()
  const [statements, setStatements] = useState([])
  const [accounts, setAccounts] = useState([])
  // The books: accounts by months, and the moves between the user's own accounts.
  const [books, setBooks] = useState({ months: [], accounts: [], transfers: [] })
  // The cell whose statements the list below is narrowed to: { accountId, month }.
  const [detail, setDetail] = useState(null)
  // Until the list answers, "No statements yet" would be a guess; a failure says so with Retry.
  const [listState, setListState] = useState({ loaded: false, error: null })
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [resetTarget, setResetTarget] = useState(null)
  const [annotatingId, setAnnotatingId] = useState(null)
  const [lastResult, setLastResult] = useState(null)
  // The statement whose account is being named from its menu, and the one being moved.
  const [editingId, setEditingId] = useState(null)
  const [moveTarget, setMoveTarget] = useState(null)
  // Each row's More button, to hand focus back to after a rename.
  const moreButtons = useRef({})
  // The adding flow above the list: told when a statement of its drop is moved.
  const adding = useRef(null)

  const loadStatements = useCallback(async () => {
    try {
      const data = await api.get('/statements')
      setStatements(data)
      setListState({ loaded: true, error: null })
      return data
    } catch (e) {
      setListState({ loaded: true, error: e })
      return null
    }
  }, [])

  // The accounts are a small list beside the statements; if it cannot be read
  // the statements still show, so it keeps its last answer quietly.
  const loadAccounts = useCallback(async () => {
    try {
      setAccounts(await api.get('/accounts'))
    } catch { /* the statements list carries the error and its Retry */ }
  }, [])

  // Like the accounts, the grid is read quietly: the statements list carries the error.
  const loadBooks = useCallback(async () => {
    try {
      const next = await api.get('/accounts/books')
      if (Array.isArray(next?.accounts)) setBooks(next)
    } catch { /* the statements list carries the error and its Retry */ }
  }, [])

  // Everything that depends on which statements exist and what their accounts are called.
  const refresh = useCallback(async () => {
    const [rows] = await Promise.all([loadStatements(), loadAccounts(), loadBooks()])
    reloadAppStatements()
    return rows
  }, [loadStatements, loadAccounts, loadBooks, reloadAppStatements])

  useEffect(() => { loadStatements(); loadAccounts(); loadBooks() }, [loadStatements, loadAccounts, loadBooks])

  async function deleteStatement() {
    if (!deleteTarget) return
    try {
      await api.delete(`/statements/${deleteTarget.id}`)
      toast(`Deleted ${deleteTarget.account_label} - ${statementSpan(deleteTarget)}`, 'info')
      setDeleteTarget(null)
      refresh()
      refreshDemoData()
    } catch (e) {
      toast(couldnt('delete', e), 'error')
    }
  }

  async function resetStatementData() {
    if (!resetTarget) return
    try {
      await api.delete(`/statements/${resetTarget.id}/data`)
      toast(`Started over with ${resetTarget.account_label} - ${statementSpan(resetTarget)}`, 'info')
      setResetTarget(null)
      loadStatements()
      refreshDemoData()
    } catch (e) {
      toast(couldnt('start over', e), 'error')
    }
  }

  async function autoAnnotate(stmt) {
    setAnnotatingId(stmt.id)
    setLastResult(null)
    try {
      // The job flow, like every other entry point: one run at a time, progress
      // in the floating card, and the stale-job reaper behind it.
      const result = await startAnnotation({ statement_id: stmt.id })
      setLastResult(result)
      const summary = annotationSummary(result, devMode)
      toast(summary.message, summary.type, summaryDuration(summary))
      loadStatements()
    } catch (e) {
      toast(couldnt('sort', e), 'error')
    } finally {
      setAnnotatingId(null)
    }
  }

  // Naming an account, from a file's row or from a statement's menu. Resolves
  // true when it was saved, so the caller knows whether to close its input.
  async function nameAccount(accountId, name) {
    try {
      await api.patch(`/accounts/${accountId}`, { name })
      await refresh()
      return true
    } catch (e) {
      toast(couldnt('name this account', e), 'error')
      return false
    }
  }

  // The naming ended (saved or cancelled): the menu that started it gets focus
  // back, so the keyboard picks up where it left off.
  function endEditName(id) {
    setEditingId(null)
    moreButtons.current[id]?.focus()
  }

  async function saveEditName(s, name) {
    // Saving the words already shown is no change, and must not turn a derived
    // label into a name that would stop following the bank and digits.
    if (name.trim() === s.account_label || await nameAccount(s.account_id, name)) endEditName(s.id)
  }

  // Somewhere to move it: another account, or a new one split out of an account
  // that holds more than this statement.
  function canMove(s) {
    return accounts.some(a => a.id !== s.account_id) || canSplit(s)
  }

  function canSplit(s) {
    return (accounts.find(a => a.id === s.account_id)?.statement_count ?? 0) > 1
  }

  // `target` is an existing account, or { name } for a new one.
  async function moveStatement(target) {
    const s = moveTarget
    setMoveTarget(null)
    try {
      const made = await api.patch(
        `/statements/${s.id}`,
        target.id ? { account_id: target.id } : { new_account: true, name: target.name },
      )
      toast(moveMessage(s, made, target), 'info')
      adding.current?.statementMoved(s.id, made)
      refresh()
    } catch (e) {
      toast(couldnt('move this statement', e), 'error')
    }
  }

  // Where it went, and what of it the account had already (those payments were
  // dropped, after the user's labels, notes and links on them moved to the
  // account's own copies). Then what could not come along: work the account's own
  // copy kept instead of the moved one's, and payments the statement had skipped
  // when it was added, which stay in the account it left.
  function moveMessage(s, made, target) {
    const where = target.id ? target.account_label : made?.account_label ?? 'a new account'
    const already = made?.rows_already_there ?? 0
    const carried = made?.work_carried_over ?? 0
    const notCarried = made?.work_not_carried ?? 0
    const leftBehind = made?.payments_left_behind ?? 0
    let kept = ''
    if (carried > 0) {
      const of = carried === already ? (already === 1 ? 'it' : 'them') : `${carried} of them`
      kept = `; your categories and notes on ${of} were kept`
    }
    const differed = notCarried > 0
      ? ` ${count(notCarried, 'payment')} had a different category, note or transfer pair in this account, and the account's own was kept.`
      : ''
    if (made?.statement_deleted) {
      const was = already === 1 ? 'the one payment in it was' : `all ${count(already, 'payment')} in it were`
      return `${statementSpan(s)} was not moved: ${was} already in ${where}, so it was removed${kept}.${differed}`
    }
    const dropped = already > 0 ? ` ${count(already, 'payment')} already there, so left out${kept}.` : ''
    const stayed = leftBehind > 0
      ? ` ${count(leftBehind, 'payment')} in its dates ${leftBehind === 1 ? 'stays' : 'stay'} in ${made.left_behind_account_label ?? s.account_label}, where ${leftBehind === 1 ? 'it was' : 'they were'} already.`
      : ''
    return `Moved ${statementSpan(s)} to ${where}.${dropped}${differed}${stayed}`
  }

  // The grid cell the list is narrowed to, and its statements.
  const detailAccount = detail && books.accounts.find(a => a.id === detail.accountId)
  const detailIds = detailAccount?.cells[detail.month]?.statement_ids
  const shownCell = detailIds ? { label: detailAccount.account_label, month: detail.month } : null
  const shownStatements = detailIds ? statements.filter(s => detailIds.includes(s.id)) : statements

  const statementColumns = [
    {
      key: 'account',
      header: 'Account',
      stackRole: 'title',
      className: 'min-w-36',
      cell: s => (editingId === s.id ? (
        <NameField
          initial={s.account_label}
          onSave={name => saveEditName(s, name)}
          onCancel={() => endEditName(s.id)}
        />
      ) : s.account_label),
    },
    { key: 'period', header: 'Period', className: 'whitespace-nowrap text-muted', cell: s => statementSpan(s) },
    { key: 'balanced', header: 'Balanced', cell: s => <BalancedBadge check={s.balance_check} /> },
    {
      key: 'sorted',
      header: 'Sorted',
      cell: s => (
        <Tooltip content="Payments sorted without needing you. The rest are waiting for you in Check.">
          <CoverageBadge done={s.sorted_count} total={s.txn_count} />
        </Tooltip>
      ),
    },
    { key: 'added', header: 'Added', className: 'whitespace-nowrap text-muted', cell: s => formatStoredTime(s.uploaded_at) },
    {
      // The second slot of a phone's stacked row, beside the account.
      key: 'actions',
      header: 'Actions',
      align: 'right',
      stackRole: 'end',
      cell: s => (
        <div className="flex items-center justify-end gap-2">
          <Tooltip content="Sort this statement again, for example after connecting a model">
            <Button
              size="sm"
              variant="ghost"
              icon={Zap}
              onClick={() => autoAnnotate(s)}
              disabled={annotatingId === s.id || job != null}
            >
              {annotatingId === s.id ? 'Sorting…' : 'Sort again'}
            </Button>
          </Tooltip>
          <ActionMenu
            label={`More for ${s.account_label} - ${statementSpan(s)}`}
            triggerRef={node => { moreButtons.current[s.id] = node }}
            items={[
              { label: 'Name this account', onSelect: () => setEditingId(s.id) },
              // Only when there is somewhere else to put it.
              ...(canMove(s)
                ? [{ label: 'Move to account…', onSelect: () => setMoveTarget(s) }]
                : []),
              { label: 'Start over', onSelect: () => setResetTarget(s) },
              { label: 'Delete', onSelect: () => setDeleteTarget(s), danger: true },
            ]}
          />
        </div>
      ),
    },
  ]

  // What sorting did, in the words of the server's counts. Only the ones that ask for the
  // person's attention get a tone; the rest are neutral, so the row reads as a list and not a rainbow.
  // Which stage sorted how many (rules, history, the AI) is an internal: dev mode only.
  const sortedByRun = lastResult && (lastResult.rule_matched ?? 0) + (lastResult.learned_rule_annotated ?? 0)
    + (lastResult.rag_direct_annotated ?? 0) + (lastResult.rag_prompted_annotated ?? 0) + (lastResult.llm_annotated ?? 0)
  const resultPills = lastResult && (devMode ? [
    { label: 'Processed', value: lastResult.total_processed },
    { label: 'Matched by rules', value: lastResult.rule_matched },
    { label: 'Matched from history', value: (lastResult.rag_direct_annotated ?? 0) + (lastResult.rag_prompted_annotated ?? 0) },
    // With no AI configured the LLM stage never ran: the remainder is
    // "waiting for you", not "couldn't figure out".
    ...(lastResult.ai_active === false
      ? [{ label: 'Waiting for you', value: lastResult.llm_failed, warn: true }]
      : [
          { label: 'Figured out by AI', value: lastResult.llm_annotated },
          { label: 'Couldn\'t figure out', value: lastResult.llm_failed, warn: true },
        ]),
    { label: 'Needs you', value: lastResult.low_confidence, warn: true },
    { label: 'Already done', value: lastResult.already_annotated },
  ] : [
    { label: 'Processed', value: lastResult.total_processed },
    { label: 'Sorted', value: sortedByRun },
    { label: 'Waiting for you', value: (lastResult.llm_failed ?? 0) + (lastResult.low_confidence ?? 0), warn: true },
    { label: 'Already done', value: lastResult.already_annotated },
  ])

  return (
    <Page className="space-y-6">
      <PageHeader title="Statements" subtitle="Add your bank statements to your ledger." className="mb-0" />

      <AddStatements
        ref={adding}
        accounts={accounts}
        onNameAccount={nameAccount}
        onChanged={refresh}
        loadStatements={loadStatements}
      />

      {/* Pipeline result */}
      {lastResult && (
        <Card>
          <CardHeader title="Sort results" />
          <div className="flex flex-wrap gap-2">
            {resultPills.map(({ label, value, warn }) => (
              <Pill key={label} tone={warn && value > 0 ? 'warning' : 'neutral'}>
                {label}: {value ?? 0}
              </Pill>
            ))}
          </div>
          {lastResult.llm_error && (
            <p className="mt-3 text-xs text-warning">
              Your AI model stopped answering, so this run stopped using it.
              Check it in{' '}
              <Link to="/settings/model" className={LINK}>Settings › Model</Link>{' '}
              and use Sort again for what&apos;s left.
            </p>
          )}
          {lastResult.ai_active === false && (
            <p className="mt-3 text-xs text-muted">
              No AI model is connected, so only your rules and remembered payees did the work above. Connect one in{' '}
              <Link to="/settings/model" className={LINK}>Settings › Model</Link>{' '}
              to sort the rest automatically.
            </p>
          )}
        </Card>
      )}

      <BooksGrid
        books={books}
        selected={detail}
        onShowStatements={(accountId, month) => {
          setDetail(d => (d?.accountId === accountId && d?.month === month ? null : { accountId, month }))
        }}
        onRename={nameAccount}
      />

      {/* Statement history */}
      <Card as="section" aria-labelledby="statements-title" padded={false} className="overflow-hidden">
        <div className="px-5 pt-4">
          <CardHeader id="statements-title" title="Your statements" />
        </div>
        {shownCell && (
          <p className="flex flex-wrap items-center gap-x-3 border-b border-border px-5 pb-3 text-sm text-muted">
            <span>Showing the statements in {shownCell.label}, {dayjs(shownCell.month).format('MMMM YYYY')}</span>
            <Button size="sm" variant="ghost" onClick={() => setDetail(null)}>Show all</Button>
          </p>
        )}
        {listState.error ? (
          <InlineError what="your statements" error={listState.error} onRetry={loadStatements} className="m-3" />
        ) : !listState.loaded ? (
          <div className="px-5 pb-5"><Skeleton lines={3} label="Loading your statements" /></div>
        ) : (
          // The table's cells carry 12px of their own, so 8px here lines the header
          // cells up with the card heading (20px) and the books grid above.
          <div className="px-2">
            <DataTable
              caption="Statements"
              columns={statementColumns}
              rows={shownStatements}
              rowKey={s => s.id}
              stackBelow
              empty={(
                <div className="px-3 pb-6 pt-2 text-center">
                  <p className="text-sm font-medium text-ink">No statements yet</p>
                  <p className="mt-1 text-sm text-muted">Drop one above to get started.</p>
                </div>
              )}
            />
          </div>
        )}
      </Card>

      <Modal open={!!moveTarget} title="Move to account" onClose={() => setMoveTarget(null)}>
        <p className="mb-4 text-sm text-muted">
          {moveTarget && `${statementSpan(moveTarget)} is in ${moveTarget.account_label}. Move it to:`}
        </p>
        <ul className="space-y-2">
          {moveTarget && accounts.filter(a => a.id !== moveTarget.account_id).map(a => (
            <li key={a.id}>
              <Button className="w-full justify-between" onClick={() => moveStatement(a)}>
                {a.account_label}
                <ArrowRight size={16} aria-hidden="true" className="text-muted" />
              </Button>
            </li>
          ))}
        </ul>
        {moveTarget && canSplit(moveTarget) && (
          <NewAccountForm onMove={name => moveStatement({ name })} />
        )}
      </Modal>

      <ConfirmDialog
        open={!!resetTarget}
        title="Start over with this statement?"
        description={`This removes every category and tag on "${resetTarget?.account_label} - ${spanOf(resetTarget)}". Your payments stay, and you can sort them again any time. This can't be undone.`}
        confirmLabel="Start over"
        onConfirm={resetStatementData}
        onCancel={() => setResetTarget(null)}
        danger
      />

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete this statement?"
        description={deleteDescription(deleteTarget)}
        confirmLabel="Delete"
        onConfirm={deleteStatement}
        onCancel={() => setDeleteTarget(null)}
        danger
      />
    </Page>
  )
}
