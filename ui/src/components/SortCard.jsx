import { useEffect, useState } from 'react'
import { Check, CheckCircle, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, SkipForward, Tag, Undo2 } from 'lucide-react'
import dayjs from 'dayjs'
import Amount from './Amount.jsx'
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

// One payment to sort: who and what it was, up to three suggestions with the
// reason for each, a filter over every other category, and the answer keys.
export default function SortCard({
  item, form, setForm, tree, chosen, needsPick, saving, canUndo, devMode,
  groupSize, applyToGroup, onApplyToGroup,
  onChoose, onCreateCategory, onConfirm, onSkip, onUndo,
  cardRef, typeaheadRef,
  position, onPrevious, onNext, progress = null,
  answered = null, canChange = false, changePending = false, reopens = 0, onChangeAnswer,
}) {
  const { multiple } = useLedger()
  const [showPrinted, setShowPrinted] = useState(false)
  const [showTags, setShowTags] = useState(false)
  useEffect(() => { setShowPrinted(false); setShowTags(false) }, [item.transaction_id])

  const suggestions = item.suggestions ?? []
  const pickedFromList = suggestions.some(s => isChosen(s, chosen))
  // With nothing suggested and nothing chosen yet, say what to do; once a pick is on screen it speaks for itself.
  const heading = suggestions.length ? 'Which is it?' : (chosen ? null : 'No suggestion for this one. Pick a category.')

  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      role="group"
      aria-label={`Payment to ${payeeName(item)}`}
      className="@container relative mx-auto flex w-full max-w-3xl flex-col overflow-hidden rounded-panel border border-border bg-surface focus:outline-none"
    >
      {progress && (
        <div
          role="progressbar"
          aria-label="To sort progress"
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.done}
          className="absolute inset-x-0 top-0 h-0.5 bg-active"
        >
          <div className="h-full bg-primary transition-[width]" style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }} />
        </div>
      )}
      {position && (
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <Button size="sm" variant="ghost" icon={ChevronLeft} onClick={onPrevious} disabled={!onPrevious} className={NAV_OFF}>
            Previous <Kbd>{keyLabel(TEACH_ME_KEYS.previous)}</Kbd>
          </Button>
          <span className="num whitespace-nowrap text-xs text-muted" aria-live="polite">
            <span className="max-sm:hidden">Payment {position.index + 1} of {position.total}</span>
            <span className="sm:hidden">{position.index + 1} of {position.total}</span>
          </span>
          <Button size="sm" variant="ghost" onClick={onNext} disabled={!onNext} className={NAV_OFF}>
            Next <Kbd>{keyLabel(TEACH_ME_KEYS.next)}</Kbd> <ChevronRight size={14} aria-hidden="true" />
          </Button>
        </div>
      )}
      <div className="px-6 pb-3 pt-4">
        <PayeeHeading
          item={item}
          aside={<Amount value={item.amount} debitCredit={item.debit_credit} className="whitespace-nowrap text-2xl font-medium text-ink" />}
        />
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
          <span>{dayjs(item.txn_date).format('DD MMM YYYY')}</span>
          {multiple && item.account_label && <span>{item.account_label}</span>}
          {/* The printed line is the heading when no payee could be read from it. */}
          {item.payee && (
            <button
              type="button"
              onClick={() => setShowPrinted(v => !v)}
              aria-expanded={showPrinted}
              className="inline-flex items-center gap-1 rounded-control underline-offset-2 hover:text-ink hover:underline pointer-coarse:min-h-11"
            >
              As printed on the statement {showPrinted ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
            </button>
          )}
        </div>
        {showPrinted && item.payee && <p className="mt-2 break-all text-xs text-muted">{item.raw_description}</p>}
        {/* A pair answers for this payment alone: the group box has nothing to say then. */}
        {groupSize > 1 && !chosen?.pairWith && (
          <div className="mt-3 flex items-center gap-2 text-xs text-muted">
            <Checkbox
              checked={applyToGroup}
              onChange={e => onApplyToGroup(e.target.checked)}
              label={<>Do the same for all {count(groupSize, 'payment')} to <span className="text-ink">{groupName(item)}</span></>}
              className="text-xs text-muted"
            />
            <Kbd>{keyLabel(TEACH_ME_KEYS.group)}</Kbd>
          </div>
        )}
      </div>

      {devMode && <ReasoningPanel reasoning={item.reasoning} />}

      {answered ? (
        <>
          <div className="px-6 py-4">
            <p className="flex items-start gap-2 text-sm text-ink">
              <Check size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-positive" />
              <span>{answered.text}</span>
            </p>
            {reopens > 0 && (
              <p className="mt-2 text-xs text-muted">
                It was answered together with {count(reopens, 'other payment')} to the same payee. Changing it opens {reopens === 1 ? 'that one' : 'those'} again too.
              </p>
            )}
            {!canChange && !changePending && <p className="mt-2 text-xs text-muted">This answer can no longer be changed from here. Open the payment from the ledger to change it.</p>}
          </div>
          {(canChange || changePending) && (
            <div className="flex flex-wrap items-center gap-2 px-6 py-4 sm:gap-3">
              <Button variant="primary" icon={Undo2} onClick={onChangeAnswer} disabled={!canChange || saving}>
                {saving ? 'Working…' : 'Change answer'}
              </Button>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="px-6 pb-4 pt-2">
            {heading && <p className="mb-2 text-sm text-muted">{heading}</p>}
            <div className="grid gap-2">
              {suggestions.map((s, i) => {
                const pressed = isChosen(s, chosen)
                return (
                  <button
                    key={s.pair_with ?? labelOf(s)}
                    type="button"
                    aria-pressed={pressed}
                    onClick={e => onChoose(s, e)}
                    className={`${ROW} ${pressed ? CHOSEN : 'border-control hover:bg-raised'}`}
                  >
                    <Kbd>{keyLabel(TEACH_ME_KEYS.choose[i] ?? String(i + 1))}</Kbd>
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-ink">{s.title ?? labelOf(s)}</span>
                      <span className="block text-xs text-muted">{s.reason}</span>
                      {/* The app's own reasoning for its answer, in plain words, for everyone (the full trace is dev mode). */}
                      {s.why && <span className="mt-0.5 block text-xs text-muted"><span className="font-medium text-ink">Why: </span>{s.why}</span>}
                    </span>
                  </button>
                )
              })}
              {chosen && !pickedFromList && (
                <div className={`${ROW} ${CHOSEN}`} role="group" aria-label="Your pick">
                  <Check size={16} aria-hidden="true" className="shrink-0 text-ink" />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-ink">{labelOf(chosen)}</span>
                    <span className="block text-xs text-muted">Your pick</span>
                  </span>
                </div>
              )}
            </div>

            <div className="mt-3">
              <CategoryTypeahead
                tree={tree}
                chosenCategory={form.category}
                chosenSubcategory={form.subcategory}
                onPick={onChoose}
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
          </div>

          <div className="mt-auto flex items-center gap-2 border-t border-border px-6 py-4 sm:gap-3">
            {needsPick ? (
              <Button aria-disabled="true" className="cursor-not-allowed text-muted">
                Pick a category
              </Button>
            ) : (
              <Button variant="primary" icon={CheckCircle} onClick={onConfirm} disabled={saving}>
                {saving ? 'Saving…' : 'Confirm'} <Kbd>{keyLabel(TEACH_ME_KEYS.confirm)}</Kbd>
              </Button>
            )}
            <Button icon={SkipForward} onClick={onSkip} aria-label="Skip">
              <span className="@max-[30rem]:sr-only">Skip</span> <Kbd>{keyLabel(TEACH_ME_KEYS.skip)}</Kbd>
            </Button>
            <Button variant="ghost" icon={Undo2} onClick={onUndo} disabled={!canUndo} className={NAV_OFF} aria-label="Undo">
              <span className="@max-[30rem]:sr-only">Undo</span> <Kbd>{keyLabel(TEACH_ME_KEYS.undo)}</Kbd>
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
