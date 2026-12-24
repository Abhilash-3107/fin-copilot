import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { useOnUndone } from '../lib/undone.js'

// What assistants have asked for and not yet been answered. Asked every few seconds while
// an assistant may ask for changes (or while something waits), and whenever the window is
// looked at again. The tab title counts them, so a person in another app sees it.
export const POLL_MS = 3000

const NONE = { waiting: [], refresh: () => {}, setMode: () => {} }
const ApprovalsContext = createContext(NONE)

const COUNT = /^\(\d+\) /

export function ApprovalsProvider({ children }) {
  const [waiting, setWaiting] = useState([])
  // 'off', 'read' or 'change'; null until known.
  const [mode, setMode] = useState(null)
  // Only the latest question's answer is taken.
  const asked = useRef(0)
  const asking = useRef(false)

  const refresh = useCallback(async () => {
    const mine = ++asked.current
    asking.current = true
    try {
      const list = await api.get('/changes/waiting')
      if (mine === asked.current) setWaiting(Array.isArray(list) ? list : [])
    } catch {
      // What was last heard stands: the next question, or the screens, will say what is wrong.
    } finally {
      if (mine === asked.current) asking.current = false
    }
  }, [])

  const look = useCallback(() => {
    refresh()
    api.get('/assistant').then(a => { if (a?.mode) setMode(a.mode) }, () => {})
  }, [refresh])

  useEffect(() => {
    look()
    window.addEventListener('focus', look)
    return () => window.removeEventListener('focus', look)
  }, [look])
  useOnUndone(look)

  const poll = mode === 'change' || waiting.length > 0
  useEffect(() => {
    if (!poll) return undefined
    const timer = setInterval(() => { if (!asking.current) refresh() }, POLL_MS)
    return () => clearInterval(timer)
  }, [poll, refresh])

  // Each screen names the tab as it arrives, so the count is put back whenever it does.
  const count = waiting.length
  useEffect(() => {
    const name = () => {
      const bare = document.title.replace(COUNT, '')
      const wanted = count ? `(${count}) ${bare}` : bare
      if (document.title !== wanted) document.title = wanted
    }
    name()
    const observer = new MutationObserver(name)
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    return () => observer.disconnect()
  }, [count])

  const value = useMemo(() => ({ waiting, refresh, setMode }), [waiting, refresh])
  return <ApprovalsContext.Provider value={value}>{children}</ApprovalsContext.Provider>
}

export const useApprovals = () => useContext(ApprovalsContext)
