import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { maskRupees } from '../components/Amount.jsx'
import { ToastStack } from '../components/ui/Toast.jsx'
import { useOnUndone } from '../lib/undone.js'
import { usePrivacy } from './PrivacyContext.jsx'

const ToastCtx = createContext(null)

// A toast that must outlive a hard reload (restore, delete-all) is parked in
// sessionStorage and shown by the provider when the reloaded app mounts.
const AFTER_RELOAD_KEY = 'fc_toast_after_reload'

export function reloadWithToast(message, type = 'info', duration = 8000) {
  try {
    sessionStorage.setItem(AFTER_RELOAD_KEY, JSON.stringify({ message, type, duration }))
  } catch {
    // Storage unavailable: the reload still happens, the message is lost.
  }
  window.location.reload()
}

function takeToastAfterReload() {
  try {
    const raw = sessionStorage.getItem(AFTER_RELOAD_KEY)
    if (!raw) return null
    sessionStorage.removeItem(AFTER_RELOAD_KEY)
    const parsed = JSON.parse(raw)
    return typeof parsed?.message === 'string' ? parsed : null
  } catch {
    return null
  }
}

const DEFAULT_MS = 2500
// A toast with an action is a chance to take something back: it stays longer. An error
// stays longer still, because a person has to read what went wrong.
const ACTION_MS = 8000
const ERROR_MS = 6000
const MAX_TOASTS = 3

// A refusal, or anything that stays until it is closed: it has to be read.
const staysUp = t => t.type === 'error' || t.duration === 0

// At most three: the oldest goes, one that would leave by itself before one that stays.
function newest(list) {
  const over = list.length - MAX_TOASTS
  if (over <= 0) return list
  const passing = list.slice(0, -1).filter(t => t.duration !== 0)
  const gone = new Set([...passing, ...list].slice(0, over))
  return list.filter(t => !gone.has(t))
}

// useToast() returns toast(message, type, options): type is 'info' (default), 'success'
// or 'error'; options is a duration in milliseconds or { duration, key, action: { label, onClick } }.
// A duration of 0 stays until it is dismissed: for the refusal of something the person asked.
// A `key` names what a toast is about: the next one with it takes its place, and
// toast.clear(key) takes it away. toast.clear() takes away all but errors and the ones that stay.
// Up to three toasts show at once, newest last; a fourth pushes out the oldest (one that stays only when all do), and the
// same message raised again replaces its earlier toast (so a retry loop does not stack
// copies), unless either one has an action: those are never merged. Each has a Dismiss button and waits while the pointer or focus is on it.
export function ToastProvider({ children }) {
  const { hidden } = usePrivacy()
  const [toasts, setToasts] = useState([])
  const counter = useRef(0)

  const dismiss = useCallback(id => setToasts(list => list.filter(t => t.id !== id)), [])

  const clear = useCallback(key => setToasts(list => list.filter(t => (key ? t.key !== key : staysUp(t)))), [])

  // Undone from the list or another screen, a change is no longer offered here.
  useOnUndone(({ ids }) => setToasts(list => list.filter(t => !t.action?.changes?.some(c => ids.includes(c)))))

  const show = useCallback((message, type = 'info', options) => {
    const { duration, action, key } = typeof options === 'object' && options !== null ? options : { duration: options }
    const id = ++counter.current
    const ms = duration ?? (action ? ACTION_MS : type === 'error' ? ERROR_MS : DEFAULT_MS)
    const next = { id, message, type, action, key, duration: ms }
    // A repeat of a plain toast replaces it; a toast with an action is never replaced or
    // merged, because each one carries its own way to take something back.
    const repeat = t => (key && t.key === key) || (!action && !t.action && t.type === type && t.message === message)
    setToasts(list => newest([...list.filter(t => !repeat(t)), next]))
  }, [])
  const toast = useMemo(() => Object.assign((...args) => show(...args), { clear }), [show, clear])

  useEffect(() => {
    const parked = takeToastAfterReload()
    if (parked) toast(parked.message, parked.type, parked.duration)
  }, [toast])

  const runAction = useCallback(t => {
    dismiss(t.id)
    t.action.onClick()
  }, [dismiss])

  // A message stays as written until it is shown, so hiding amounts also hides the ones
  // in a toast that is already on screen. Messages the app builds from a figure use
  // useMoney(); this covers text that comes from the server. A message that is not a
  // string (a fragment) is shown as written, for a figure that must stay visible, such
  // as a policy limit.
  const shown = toasts.map(t => (hidden && typeof t.message === 'string' ? { ...t, message: maskRupees(t.message) } : t))

  return (
    <ToastCtx.Provider value={toast}>
      {children}
      <ToastStack toasts={shown} onDismiss={dismiss} onAction={runAction} />
    </ToastCtx.Provider>
  )
}

export const useToast = () => useContext(ToastCtx)
