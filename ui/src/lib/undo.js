import { useCallback } from 'react'
import { api } from './api.js'
import { announceUndone } from './undone.js'
import { couldnt } from './errors.js'
import { count, joinWords } from './plural.js'
import { shortName } from './text.js'
import { useToast } from '../contexts/ToastContext.jsx'

// The one way anything is taken back: POST /changes/{id}/undo. The messages, Check, This
// month and the list of changes all come through here.

// How many names are said before the rest are counted.
const NAMED = 3

/**
 * Undo these changes, the last made first. One refused does not stop the others: each puts
 * back only what is still as it left it. Returns what happened, for `undoWords`.
 */
export async function undoChanges(ids) {
  const outcome = {
    undone: [], transactions: [], left: [], restored: 0, alreadyThere: 0, groupsMissing: 0,
    reevaluationFailed: false, reevaluated: [], refused: [], putBack: false, error: null,
  }
  const leftBy = {}
  for (const id of [...ids].reverse()) {
    try {
      const done = await api.post(`/changes/${id}/undo`)
      outcome.undone.push(id)
      outcome.restored += done?.restored ?? 0
      outcome.transactions.push(...(done?.transactions ?? []))
      outcome.left.push(...(done?.left ?? []))
      leftBy[id] = done?.left ?? []
      // Only a put-back statement says these.
      if (done?.already_there != null) {
        outcome.putBack = true
        outcome.alreadyThere += done.already_there
        outcome.groupsMissing += done.groups_missing ?? 0
      }
      if (done?.reevaluation_failed) outcome.reevaluationFailed = true
      outcome.reevaluated.push(...(done?.reevaluated ?? []).map(r => r.transaction_id))
    } catch (e) {
      outcome.refused.push(id)
      outcome.error ??= e
    }
  }
  outcome.transactions = [...new Set(outcome.transactions)]
  if (outcome.undone.length) announceUndone({ ids: outcome.undone, transactions: outcome.transactions, ...(outcome.left.length && { leftBy }) })
  return outcome
}

// What a refusal says, in the server's words; anything else in ours.
export function refusalWords(error) {
  return error?.status && error.status < 500 ? error.message : couldnt('undo that', error)
}

// "Left as it is, edited since: Swiggy (2 transactions), Uber and 3 more." One sentence for
// each reason. A message cuts names short and counts past a few; `full` says them all.
export function leftWords(left, { full = false } = {}) {
  const reasons = new Map()
  for (const item of left) {
    if (!reasons.has(item.why)) reasons.set(item.why, new Map())
    const names = reasons.get(item.why)
    names.set(item.name, (names.get(item.name) ?? 0) + 1)
  }
  return [...reasons].map(([why, names]) => {
    const all = [...names].map(([name, n]) => {
      const said = full ? name : shortName(name)
      return n > 1 ? `${said} (${count(n, 'transaction')})` : said
    })
    const shown = !full && all.length > NAMED ? [...all.slice(0, NAMED), `${all.length - NAMED} more`] : all
    const sentence = `Left as it is, ${why}: ${joinWords(shown)}`
    return sentence.endsWith('\u2026') ? sentence : `${sentence}.`
  })
}

/** The message after an undo: `stays` when there is something to read, not just a yes. */
export function undoWords(outcome, done = 'Undone') {
  if (!outcome.undone.length) return { message: refusalWords(outcome.error), type: 'error', stays: true }
  const more = []
  const n = outcome.alreadyThere
  if (n) more.push(`${n} more ${n === 1 ? 'was' : 'were'} in the account already, from a file added since.`)
  const g = outcome.groupsMissing
  if (g) {
    more.push(`${count(g, 'transaction')} ${g === 1 ? 'was in a group that has' : 'were in groups that have'} `
      + `been deleted since, and ${g === 1 ? 'is' : 'are'} in no group now.`)
  }
  more.push(...leftWords(outcome.left))
  // Beyond what was put back: what the undo made the app decide again.
  const back = new Set(outcome.transactions)
  const again = new Set((outcome.reevaluated ?? []).filter(id => !back.has(id))).size
  if (again) more.push(`${count(again, 'other transaction')} ${again === 1 ? 'was' : 'were'} categorised again.`)
  if (outcome.reevaluationFailed) more.push('The other transactions it affects could not be categorised again.')
  if (outcome.error) more.unshift(refusalWords(outcome.error))
  let first = outcome.putBack ? `Put back ${count(outcome.restored, 'transaction')}` : done
  if (outcome.error) first = 'Only part of that was undone'
  if (!more.length) return { message: first, type: 'info', stays: false }
  return { message: [`${first}.`, ...more].join(' '), type: outcome.error ? 'error' : 'info', stays: true }
}

/** Undo and say what happened: `run(ids, { done: 'Paired again' })`. */
export function useUndo() {
  const toast = useToast()
  return useCallback(async (ids, { done } = {}) => {
    const outcome = await undoChanges(ids)
    const { message, type, stays } = undoWords(outcome, done)
    toast(message, type, { duration: stays ? 0 : undefined })
    return outcome
  }, [toast])
}

/**
 * The message after an edit, with Undo when there is something to take back:
 * `say('Saved', saved.change_id)`. `changes` is one id or several made by one step.
 * Options: `type`, `key` (see useToast), `done` (what an undo of it is called), `onUndo`
 * (a screen with more to do around the undo), `onlyIfChanged` (say nothing when the edit
 * changed nothing).
 */
export function useChangeMessage() {
  const toast = useToast()
  const undo = useUndo()
  return useCallback((message, changes, { type = 'success', key, done, onUndo, onlyIfChanged = false } = {}) => {
    const ids = [changes].flat().filter(Boolean)
    if (!ids.length && onlyIfChanged) return
    const action = ids.length ? { label: 'Undo', onClick: onUndo ?? (() => undo(ids, { done })), changes: ids } : undefined
    if (action || key) toast(message, type, { key, action })
    else toast(message, type)
  }, [toast, undo])
}
