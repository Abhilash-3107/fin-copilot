import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Lock } from 'lucide-react'
import { Link, useNavigate } from 'react-router-dom'
import dayjs from 'dayjs'
import { api } from '../lib/api.js'
import { useDevMode } from '../contexts/DevModeContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import ActionMenu from '../components/ActionMenu.jsx'
import Amount from '../components/Amount.jsx'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import Modal from '../components/Modal.jsx'
import NameField, { isFieldEnter } from '../components/NameField.jsx'
import { Button, Card, CardHeader, InlineError, Input, Page, PageHeader, Pill, Skeleton } from '../components/ui'
import { formatStoredTime, statementReach, statementSpan } from '../lib/dates.js'
import { annotationSummary, summaryDuration } from '../lib/annotationSummary.js'
import { monthName, monthTitle } from '../lib/months.js'
import { count } from '../lib/plural.js'
import { couldnt } from '../lib/errors.js'
import { txnFilterPath } from '../lib/txnLink.js'
import { UNDATED, monthsWithStatements } from '../lib/statementMonths.js'

// A link inside a sentence: underlined, so it does not lean on colour to be found.
const LINK = 'rounded-control text-ink underline underline-offset-2 hover:text-muted'

// What the running balances of a statement say, in words. A healthy statement is quiet.
function balanceWords(check) {
  if (!check || check.checked === 0) return 'no balances to check'
  return check.balanced ? 'balance checked' : 'balance does not add up'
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
    ? ` ${shared} of its transactions ${shared === 1 ? 'is' : 'are'} also in another statement, which did not add ${shared === 1 ? 'it' : 'them'} again, so deleting this removes ${shared === 1 ? 'it' : 'them'} for good.`
    : ''
  return `This will permanently remove "${statement.account_label} - ${statementSpan(statement)}" and all its transactions.${sentence} This can't be undone.`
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
  // re-attached after a reload): one run at a time, so every Categorise again waits.
  const { job, startAnnotation } = useAnnotationJob()
  // The app-wide accounts and months (the account filter and the period picker read
  // them): told when anything here changes a statement or its account's name.
  const { reload: reloadAppStatements } = useLedger()
  const [statements, setStatements] = useState([])
  const [accounts, setAccounts] = useState([])
  // The books: accounts by months, and the moves between the user's own accounts.
  const [books, setBooks] = useState({ months: [], accounts: [], transfers: [] })
  // The month whose statements are shown beside the list; none picked means the newest.
  const [picked, setPicked] = useState(null)
  // How many transactions each month holds; null until the server has said.
  const [monthCounts, setMonthCounts] = useState(null)
  // The files whose details are open.
  const [detailed, setDetailed] = useState(() => new Set())
  const { isClosed } = useMonthStates()
  const navigate = useNavigate()
  const detailRef = useRef(null)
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
  // Where focus goes once a deleted file has left the list: its neighbour, else the month.
  const focusAfterDelete = useRef(null)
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
      const files = chosen?.statements ?? []
      const at = files.findIndex(s => s.id === deleteTarget.id)
      focusAfterDelete.current = { gone: deleteTarget.id, next: (files[at + 1] ?? files[at - 1])?.id }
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
      toast(couldnt('categorise', e), 'error')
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
      ? ` ${count(notCarried, 'transaction')} had a different category, note or transfer pair in this account, and the account's own was kept.`
      : ''
    if (made?.statement_deleted) {
      const was = already === 1 ? 'the one transaction in it was' : `all ${count(already, 'transaction')} in it were`
      return `${statementSpan(s)} was not moved: ${was} already in ${where}, so it was removed${kept}.${differed}`
    }
    const dropped = already > 0 ? ` ${count(already, 'transaction')} already there, so left out${kept}.` : ''
    const stayed = leftBehind > 0
      ? ` ${count(leftBehind, 'transaction')} in its dates ${leftBehind === 1 ? 'stays' : 'stay'} in ${made.left_behind_account_label ?? s.account_label}, where ${leftBehind === 1 ? 'it was' : 'they were'} already.`
      : ''
    return `Moved ${statementSpan(s)} to ${where}.${dropped}${differed}${stayed}`
  }

  // Newest first, with the months in between that have no statement at all.
  const months = useMemo(() => monthsWithStatements(statements), [statements])
  const withFiles = months.filter(m => m.statements.length > 0)
  const chosen = withFiles.find(m => m.month === picked) ?? withFiles[0] ?? null

  // One answer for every month: a statement can run over several, so the files cannot say.
  // A deleted or moved statement changes the counts without changing the months.
  const holds = statements.map(s => `${s.id}:${s.txn_count}`).join(',')
  useEffect(() => {
    if (!holds) return undefined
    let current = true
    api.get('/transactions/month-counts').then(res => {
      if (current && res?.counts) setMonthCounts(res.counts)
    }).catch(() => {})
    return () => { current = false }
  }, [holds])
  const countOf = month => (monthCounts && month !== UNDATED ? monthCounts[month] ?? 0 : null)

  // The deleted file's button went with it: focus must not fall to the page.
  useEffect(() => {
    const target = focusAfterDelete.current
    if (!target || statements.some(s => s.id === target.gone)) return
    focusAfterDelete.current = null
    const next = moreButtons.current[target.next]
    ;(next?.isConnected ? next : document.querySelector('[data-month-button][aria-pressed="true"], [data-add-statement]'))?.focus()
  }, [statements, chosen])

  const thisYear = String(new Date().getFullYear())
  const titleOf = month => (month === UNDATED ? 'Date unknown' : monthTitle(month))
  const shortTitle = month => (month.startsWith(thisYear) ? monthName(month) : titleOf(month))

  function pick(month) {
    setPicked(month)
    // Under the list on a narrow window: bring the month's files into view.
    if (window.matchMedia?.('(max-width: 1023px)').matches) {
      requestAnimationFrame(() => detailRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' }))
    }
  }

  function statementItem(s) {
    const account = accounts.find(a => a.id === s.account_id)
    // The account's latest balance, said once, in the month it is from.
    const balanceHere = account?.balance != null && String(account.balance_as_of).slice(0, 7) === chosen.month
      && chosen.statements.find(x => x.account_id === s.account_id) === s
    const waiting = s.txn_count - s.sorted_count
    const already = s.rows_in_file != null && s.rows_added != null ? s.rows_in_file - s.rows_added : 0
    const unbalanced = s.balance_check?.checked > 0 && !s.balance_check.balanced
    const label = `${s.account_label} - ${statementSpan(s)}`
    const reach = statementReach(s, chosen.month)
    const open = detailed.has(s.id)
    const toggle = () => setDetailed(prev => {
      const next = new Set(prev)
      if (!next.delete(s.id)) next.add(s.id)
      return next
    })
    return (
      <li key={s.id} className="border-t border-rule py-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            {editingId === s.id ? (
              <NameField
                initial={s.account_label}
                onSave={name => saveEditName(s, name)}
                onCancel={() => endEditName(s.id)}
              />
            ) : <h3 className="break-words text-base text-ink">{s.account_label}</h3>}
            <p className="text-sm text-muted">{statementSpan(s)}{reach && `, ${reach}`}</p>
          </div>
          <ActionMenu
            label={`More for ${label}`}
            triggerRef={node => { moreButtons.current[s.id] = node }}
            items={[
              { label: 'See transactions', onSelect: () => navigate(txnFilterPath({ month: chosen.month === UNDATED ? 'all' : chosen.month, account: s.account_id })) },
              { label: 'Categorise again', onSelect: () => autoAnnotate(s), disabled: annotatingId === s.id || job != null },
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
        <p className="mt-1 text-sm text-muted">
          {count(s.txn_count, 'transaction')},{' '}
          <span className={unbalanced ? 'text-warning' : undefined}>{balanceWords(s.balance_check)}</span>
        </p>
        {unbalanced && (
          <p className="text-sm text-warning">
            {s.balance_check.checked - s.balance_check.consistent} of {count(s.balance_check.checked, 'balance step')} do not follow. The statement may have been read wrong.
          </p>
        )}
        {s.txn_count > 0 && (
          <p className="text-sm text-muted">
            {annotatingId === s.id ? 'Categorising…' : waiting > 0 ? `${waiting} waiting in Check` : 'All categorised'}
          </p>
        )}
        <Button size="sm" variant="ghost" className="-ml-3" aria-expanded={open} onClick={toggle}>Details</Button>
        {open && (
          <div className="text-sm text-muted">
            {already > 0 && (
              <p>{count(already, 'transaction')} in the file {already === 1 ? 'was' : 'were'} already there</p>
            )}
            {balanceHere && (
              <p>
                Balance <Amount value={account.balance} tone="neutral" className="text-ink" /> on {dayjs(account.balance_as_of).format('D MMM YYYY')}
              </p>
            )}
            <p>Added {formatStoredTime(s.uploaded_at)}</p>
          </div>
        )}
      </li>
    )
  }

  const transfers = chosen ? books.transfers.filter(t => t.txn_date.startsWith(chosen.month)) : []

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
    { label: 'Categorised', value: sortedByRun },
    { label: 'Waiting for you', value: (lastResult.llm_failed ?? 0) + (lastResult.low_confidence ?? 0), warn: true },
    { label: 'Already done', value: lastResult.already_annotated },
  ])

  return (
    <Page className="space-y-4">
      <PageHeader
        title="Statements"
        className="mb-0"
        actions={<Button as={Link} to="/add" variant="primary" data-add-statement>Add statement</Button>}
      />

      {lastResult && (
        <Card>
          <CardHeader title="Categorising results" />
          <div className="flex flex-wrap gap-2">
            {resultPills.map(({ label, value, warn }) => (
              <Pill key={label} tone={warn && value > 0 ? 'warning' : 'neutral'}>
                {label}: {value ?? 0}
              </Pill>
            ))}
          </div>
          {lastResult.llm_error && (
            <p className="mt-3 text-sm text-warning">
              Your AI model stopped answering, so this run stopped using it.
              Check it in{' '}
              <Link to="/settings/categorising" className={LINK}>Settings › Categorising</Link>{' '}
              and use Categorise again for what&apos;s left.
            </p>
          )}
          {lastResult.ai_active === false && (
            <p className="mt-3 text-sm text-muted">
              No AI model is connected, so only your rules and remembered payees did the work above. Connect one in{' '}
              <Link to="/settings/categorising" className={LINK}>Settings › Categorising</Link>{' '}
              to categorise the rest automatically.
            </p>
          )}
        </Card>
      )}

      {listState.error ? (
        <InlineError what="your statements" error={listState.error} onRetry={loadStatements} />
      ) : !listState.loaded ? (
        <Card><Skeleton lines={4} label="Loading your statements" /></Card>
      ) : !chosen ? (
        <Card>
          <p className="text-base text-ink">No statements yet</p>
          <p className="mt-1 text-sm text-muted">Add a statement to get started.</p>
        </Card>
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_24rem]">
          <Card as="section" aria-labelledby="months-title">
            <CardHeader id="months-title" title="Months you have added" />
            <ul>
              {months.map(({ month, statements: files }) => (
                <li key={month} className="border-t border-rule">
                  {files.length > 0 ? (
                    <button
                      type="button"
                      data-month-button
                      aria-pressed={month === chosen.month}
                      onClick={() => pick(month)}
                      className="group grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-4 rounded-control py-2 text-left"
                    >
                      <span>
                        <span className="block text-base text-ink group-hover:underline group-aria-pressed:text-accent">{shortTitle(month)}</span>
                        <span className="block text-sm text-muted">{count(files.length, 'statement')}</span>
                      </span>
                      <span className="text-right text-base text-muted">
                        {countOf(month) != null && <span className="num block">{count(countOf(month), 'transaction')}</span>}
                        {isClosed(month) && (
                          <span className="inline-flex items-center gap-1 text-sm"><Lock size={14} aria-hidden="true" />Closed</span>
                        )}
                      </span>
                    </button>
                  ) : (
                    <div className="flex items-center justify-between gap-4 py-2">
                      <div>
                        <p className="text-base text-muted">{shortTitle(month)}</p>
                        <p className="text-sm text-muted">No statements for this month</p>
                      </div>
                      <Button as={Link} to="/add" aria-label={`Add a statement for ${monthTitle(month)}`}>Add</Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </Card>

          <div ref={detailRef} className="min-w-0 scroll-mt-4 lg:sticky lg:top-4">
          <Card as="section" aria-labelledby="month-title">
            <h2 id="month-title" className="text-base font-medium text-ink">{titleOf(chosen.month)}</h2>
            {countOf(chosen.month) != null && (
              <p className="text-base text-muted">{count(countOf(chosen.month), 'transaction')}</p>
            )}
            {isClosed(chosen.month) && (
              <p className="mt-1 text-sm text-muted">
                This month is closed. <Link to={`/month/${chosen.month}`} className={LINK}>Reopen it on its month page</Link> to change it.
              </p>
            )}
            <ul aria-label={chosen.month === UNDATED ? 'Statements with no date' : `Statements in ${monthTitle(chosen.month)}`} className="mt-3">
              {chosen.statements.map(statementItem)}
            </ul>
            {transfers.length > 0 && (
              <div className="border-t border-rule pt-3">
                <h3 className="mb-1 text-sm font-medium text-ink">Moved between your accounts</h3>
                <ul className="space-y-1 text-sm text-muted">
                  {transfers.map(t => (
                    <li key={t.transaction_id}>
                      <Amount value={t.amount} decimals={0} className="text-ink" /> from {t.from_label} to {t.to_label} on {dayjs(t.txn_date).format('D MMM')}, not counted
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {chosen.month !== UNDATED && (
              <div className="border-t border-rule pt-4">
                <Button as={Link} to={txnFilterPath({ month: chosen.month })}>See transactions</Button>
              </div>
            )}
          </Card>
          </div>
        </div>
      )}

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
        description={`This removes every category and tag on "${resetTarget?.account_label} - ${spanOf(resetTarget)}". Your transactions stay, and you can categorise them again any time. This can't be undone.`}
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
