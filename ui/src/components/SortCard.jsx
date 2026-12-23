import { useEffect, useState } from 'react'
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Tag, Undo2 } from 'lucide-react'
import dayjs from 'dayjs'
import Amount from './Amount.jsx'
import CategoryIcon from './CategoryIcon.jsx'
import CategoryTypeahead from './CategoryTypeahead.jsx'
import PayeeHeading, { groupName, payeeName } from './PayeeHeading.jsx'
import ReasoningPanel from './ReasoningPanel.jsx'
import TagInput from './TagInput.jsx'
import { Button, Checkbox, Kbd } from './ui'
import { labelOf } from '../lib/categoryOptions.js'
import { count } from '../lib/plural.js'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { TEACH_ME_KEYS, keyLabel } from '../lib/shortcuts.js'

// What the suggestion rows and the picked row look like: a bordered row, with a strong
// outline once chosen (an outline, so choosing moves nothing).
const ROW = 'flex min-h-12 w-full items-center gap-3 rounded-control border px-3 py-2 text-left transition-colors'
// A step that has nowhere to go fades instead of turning into a filled button.
const NAV_OFF = 'disabled:border-transparent disabled:bg-transparent disabled:opacity-40'
const CHOSEN = 'border-ink bg-raised ring-1 ring-ink'

// A suggestion that pairs this payment with another (pair_with) is a different answer from the
// same category chosen plainly, so the two never look chosen together.
const sameLabel = (a, b) => a.category === b.category && (a.subcategory || null) === (b.subcategory || null)
const isChosen = (suggestion, chosen) =>
  !!chosen && sameLabel(suggestion, chosen) && (suggestion.pair_with ?? null) === (chosen.pairWith ?? null)

// One transaction to check: who and what it was, what the statement says, our suggestion with
// its reason, and yes, change or later. Change opens the other suggestions, every category and
// the tags (`picking`, held by the page so the keyboard can open it).
export default function SortCard({
  item, form, setForm, tree, chosen, needsPick, dirty, picking, onPicking, onReset, saving, canUndo, devMode,
  groupSize, applyToGroup, onApplyToGroup,
  onChoose, onCreateCategory, onConfirm, onAnswer, onSkip, onUndo,
  cardRef, typeaheadRef,
  position, onPrevious, onNext, progress = null,
  answered = null, canChange = false, changePending = false, reopens = 0, onChangeAnswer,
}) {
  const { multiple } = useLedger()
  const [showTags, setShowTags] = useState(false)
  useEffect(() => { setShowTags(false) }, [item.transaction_id])

  const suggestions = item.suggestions ?? []
  // With nothing to suggest, the field is the whole question: what is chosen there is the
  // answer, unless tags are being edited, which go with it.
  const unsuggested = needsPick && suggestions.length === 0
  const answersAtOnce = unsuggested && !showTags
  const pickedFromList = suggestions.some(s => isChosen(s, chosen))
  // What the closed card shows: the suggestion that matches what would be saved.
  const shown = chosen && (suggestions.find(s => isChosen(s, chosen)) ?? chosen)
  // Closing the choices again is offered only where there is something to close back to.
  const canClose = picking && !needsPick && !suggestions.some(s => s.pair_with)
  const action = !chosen ? null : chosen.pairWith ? 'Pair them' : `${dirty ? 'Save as' : 'Yes,'} ${labelOf(chosen)}`
  const heading = needsPick ? 'Which category is it?' : picking ? 'Which is it?' : 'Is this right?'

  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      role="group"
      aria-label={`${item.debit_credit === 'credit' ? 'Money from' : 'Payment to'} ${payeeName(item)}`}
      className="relative flex w-full min-w-0 flex-col overflow-hidden rounded-panel bg-surface focus:outline-none"
    >
      {progress && (
        <div
          role="progressbar"
          aria-label="Check progress"
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.done}
          className="absolute inset-x-0 top-0 h-0.5 bg-active"
        >
          <div className="h-full bg-accent transition-[width]" style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }} />
        </div>
      )}
      <div className="px-6 pb-3 pt-5 max-nav:px-4">
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <p className="text-ink">{answered ? 'Answered' : heading}</p>
          <p className="text-sm text-muted">
            {dayjs(item.txn_date).format('D MMMM')}
            {multiple && item.account_label && `, ${item.account_label}`}
          </p>
        </div>
        <PayeeHeading
          item={item}
          aside={<Amount value={item.amount} debitCredit={item.debit_credit} className="whitespace-nowrap text-[1.75rem] font-medium text-ink" />}
        />
        {/* The printed line is the heading when no payee could be read from it. */}
        {item.payee && (
          <p className="mt-3 break-words rounded-control bg-raised px-3 py-2 text-sm text-muted">On your statement: {item.raw_description}</p>
        )}
        {/* A pair answers for this transaction alone: the group box has nothing to say then. */}
        {groupSize > 1 && !chosen?.pairWith && (
          <Checkbox
            checked={applyToGroup}
            onChange={e => onApplyToGroup(e.target.checked)}
            label={<>Do the same for all {count(groupSize, 'transaction')} to <span className="text-ink">{groupName(item)}</span></>}
            className="mt-2 text-sm text-muted"
          />
        )}
      </div>

      {devMode && <ReasoningPanel reasoning={item.reasoning} />}

      {answered ? (
        <>
          <div className="px-6 py-4 max-nav:px-4">
            <p className="flex items-start gap-2 text-ink">
              <Check size={16} aria-hidden="true" className="mt-1 shrink-0 text-positive" />
              <span>{answered.text}</span>
            </p>
            {reopens > 0 && (
              <p className="mt-2 text-sm text-muted">
                It was answered together with {count(reopens, 'other transaction')} to the same payee. Changing it opens {reopens === 1 ? 'that one' : 'those'} again too.
              </p>
            )}
            {!canChange && !changePending && <p className="mt-2 text-sm text-muted">This answer can no longer be changed from here. Open the transaction in Transactions to change it.</p>}
          </div>
          {(canChange || changePending) && (
            <div className="flex flex-wrap items-center gap-2 px-6 py-4 max-nav:px-4">
              <Button variant="primary" icon={Undo2} onClick={onChangeAnswer} disabled={!canChange || saving}>
                {saving ? 'Working…' : 'Change answer'}
              </Button>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="px-6 pb-4 max-nav:px-4">
            {!picking && shown && (
              <div className="rounded-control bg-tint px-5 py-4 max-nav:px-4">
                <p className="text-sm text-muted">Our suggestion</p>
                <p className="mt-1 flex items-center gap-2 text-xl font-medium text-ink">
                  <CategoryIcon category={shown.category} size={20} />
                  {shown.title ?? labelOf(shown)}
                </p>
                {shown.reason && <p className="mt-1 text-muted">{shown.reason}</p>}
                {/* The app's own reasoning for its answer, in plain words, for everyone (the full trace is dev mode). */}
                {shown.why && <p className="mt-1 text-sm text-muted"><span className="font-medium text-ink">Why: </span>{shown.why}</p>}
              </div>
            )}
            {picking && (
              <>
                <div className="grid gap-2">
                  {suggestions.map((s, i) => {
                    const pressed = isChosen(s, chosen)
                    return (
                      <button
                        key={s.pair_with ?? labelOf(s)}
                        type="button"
                        aria-pressed={pressed}
                        onClick={e => onChoose(s, e)}
                        className={`${ROW} ${pressed ? CHOSEN : 'border-control hover:bg-hover'}`}
                      >
                        <Kbd>{keyLabel(TEACH_ME_KEYS.choose[i] ?? String(i + 1))}</Kbd>
                        <span className="min-w-0">
                          <span className="block font-medium text-ink">{s.title ?? labelOf(s)}</span>
                          <span className="block text-sm text-muted">{s.reason}</span>
                          {s.why && <span className="mt-0.5 block text-sm text-muted"><span className="font-medium text-ink">Why: </span>{s.why}</span>}
                        </span>
                      </button>
                    )
                  })}
                  {chosen && !pickedFromList && (
                    <div className={`${ROW} ${CHOSEN}`} role="group" aria-label="Your pick">
                      <Check size={16} aria-hidden="true" className="shrink-0 text-ink" />
                      <span className="min-w-0">
                        <span className="block font-medium text-ink">{labelOf(chosen)}</span>
                        <span className="block text-sm text-muted">Your pick</span>
                      </span>
                    </div>
                  )}
                </div>

                <div className="mt-3">
                  <CategoryTypeahead
                    tree={tree}
                    chosenCategory={form.category}
                    chosenSubcategory={form.subcategory}
                    label={unsuggested ? 'Choose a category' : 'Another category'}
                    onPick={(option, event) => (answersAtOnce ? onAnswer(option) : onChoose(option, event))}
                    onCreate={onCreateCategory}
                    onDone={() => cardRef.current?.focus({ preventScroll: true })}
                    inputRef={typeaheadRef}
                  />
                </div>

                <Button
                  variant="ghost"
                  size="sm"
                  icon={Tag}
                  onClick={() => setShowTags(v => !v)}
                  aria-expanded={showTags}
                  className="mt-3 -ml-2.5"
                >
                  {showTags ? 'Hide' : 'Edit'} tags
                  {showTags ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
                </Button>
                {showTags && (
                  <div className="mt-3">
                    <span className="mb-1.5 block text-sm font-medium text-ink">Tags</span>
                    <TagInput tags={form.tags} onChange={tags => setForm(f => ({ ...f, tags }))} aria-label="Tags" />
                  </div>
                )}
              </>
            )}
          </div>

          <div className="mt-auto flex flex-wrap items-center gap-2 px-6 pb-6 pt-2 max-nav:px-4 max-nav:pb-4">
            {!needsPick && (
              <Button variant="primary" onClick={onConfirm} loading={saving}>{saving ? 'Saving…' : action}</Button>
            )}
            {!picking && <Button onClick={() => onPicking(true)}>Change</Button>}
            {canClose && <Button onClick={onReset}>Back</Button>}
            <Button variant="ghost" onClick={onSkip}>Later</Button>
            {canUndo && <Button variant="ghost" icon={Undo2} onClick={onUndo}>Undo</Button>}
          </div>
        </>
      )}

      {position && (
        <div className="flex items-center justify-between gap-2 border-t border-rule px-3 py-2">
          <Button size="sm" variant="ghost" icon={ChevronLeft} onClick={onPrevious} disabled={!onPrevious} className={NAV_OFF}>
            Previous
          </Button>
          <span className="num whitespace-nowrap text-sm text-muted" aria-live="polite">
            {position.index + 1} of {position.total}
          </span>
          <Button size="sm" variant="ghost" onClick={onNext} disabled={!onNext} className={NAV_OFF}>
            Next <ChevronRight size={14} aria-hidden="true" />
          </Button>
        </div>
      )}
    </div>
  )
}
