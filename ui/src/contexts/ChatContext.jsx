import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, apiStream } from '../lib/api.js'
import { readEvents } from '../lib/chatStream.js'

// Ask AI: whether it can be used, its conversations, and the answers being written. It lives
// above the router, so an answer goes on while the person moves between the side panel, the
// full screen and other pages.

export const CHECK_POLL_MS = 1000
// A conversation can only answer until changes from chat arrive.
const MODE = 'answer'

const NONE = {
  status: null, statusError: null, ready: false, refreshStatus: () => {}, saveStatus: () => {},
  panelOpen: false,
}
const ChatContext = createContext(NONE)

export const isDraft = key => key.startsWith('draft-')

const empty = uid => ({ uid, title: '', messages: [], loaded: true, loadError: null, turn: null, input: '', pending: false })

const starting = question => ({ question, running: true, text: '', steps: [], error: null, canRetry: false })

const said = (id, role, text, rest) => ({
  id, role, text, figures: [], steps: [], blocks: [], stopped: null, ...rest,
})

export function ChatProvider({ children }) {
  const [status, setStatus] = useState(null)
  const [statusError, setStatusError] = useState(null)
  const [conversations, setConversations] = useState([])
  const [conversationsError, setConversationsError] = useState(null)
  const [currentKey, setCurrentKey] = useState('draft-0')
  const [panelOpen, setPanelOpen] = useState(false)
  // Counts the requests to open the panel, so an open one takes the keyboard again.
  const [panelAsked, setPanelAsked] = useState(0)
  const [threads, setThreads] = useState({ 'draft-0': empty('draft-0') })
  // The threads as they are now, for the stream that writes to them between two renders.
  const held = useRef(threads)
  const current = useRef(currentKey)
  current.current = currentKey
  const counter = useRef(0)
  const controllers = useRef(new Map())
  const opener = useRef(null)
  const latestStatus = useRef(0)
  const statusNow = useRef(status)

  const write = useCallback(change => {
    held.current = change(held.current)
    setThreads(held.current)
  }, [])
  const update = useCallback((key, change) => {
    write(all => (all[key] ? { ...all, [key]: { ...all[key], ...change(all[key]) } } : all))
  }, [write])

  const took = useCallback(next => {
    statusNow.current = next
    setStatus(next)
    setStatusError(null)
  }, [])
  const refreshStatus = useCallback(() => {
    const mine = ++latestStatus.current
    api.get('/chat/status').then(
      answer => { if (mine === latestStatus.current && answer?.state) took(answer) },
      e => { if (mine === latestStatus.current) setStatusError(e) },
    )
  }, [took])
  // The answer to a change of settings: newer than any question still out.
  const saveStatus = useCallback(async json => {
    const answer = await api.put('/chat/settings', json)
    latestStatus.current += 1
    took(answer)
    return answer
  }, [took])

  useEffect(() => {
    refreshStatus()
    window.addEventListener('focus', refreshStatus)
    return () => window.removeEventListener('focus', refreshStatus)
  }, [refreshStatus])

  const checking = status?.state === 'checking'
  useEffect(() => {
    if (!checking) return undefined
    const timer = setInterval(refreshStatus, CHECK_POLL_MS)
    return () => clearInterval(timer)
  }, [checking, refreshStatus])

  const ready = status?.state === 'ready'

  const loadConversations = useCallback(() => {
    setConversationsError(null)
    api.get('/chat/conversations').then(
      list => setConversations(Array.isArray(list) ? list : []),
      setConversationsError,
    )
  }, [])
  useEffect(() => { if (ready) loadConversations() }, [ready, loadConversations])

  const listed = useCallback((id, title) => {
    setConversations(list => [
      { id, title, updated_at: new Date().toISOString() },
      ...list.filter(c => c.id !== id),
    ])
  }, [])

  const load = useCallback(async id => {
    update(id, () => ({ loaded: false, loadError: null }))
    try {
      const found = await api.get(`/chat/conversations/${encodeURIComponent(id)}`)
      update(id, () => ({ loaded: true, title: found.title, messages: found.messages }))
    } catch (e) {
      update(id, () => ({ loadError: e }))
    }
  }, [update])

  const open = useCallback(id => {
    setCurrentKey(id)
    const thread = held.current[id]
    if (thread && !thread.loadError) return
    write(all => ({ ...all, [id]: empty(id) }))
    load(id)
  }, [load, write])

  const newChat = useCallback(() => {
    const now = current.current
    const thread = held.current[now]
    if (isDraft(now) && thread && !thread.messages.length && !thread.turn) return
    const key = `draft-${++counter.current}`
    write(all => ({ ...all, [key]: empty(key) }))
    setCurrentKey(key)
  }, [write])

  const run = useCallback(async (key, question) => {
    const controller = new AbortController()
    const { signal } = controller
    controllers.current.set(key, controller)
    let id = key
    const turn = change => update(id, t => (t.turn ? { turn: { ...t.turn, ...change(t.turn) } } : {}))
    const fail = (error, canRetry) => turn(() => ({ running: false, error, canRetry }))
    try {
      if (isDraft(key)) {
        const made = await api.post('/chat/conversations', { mode: MODE })
        id = made.id
        write(all => {
          const { [key]: thread, ...rest } = all
          return thread ? { ...rest, [id]: thread } : all
        })
        controllers.current.delete(key)
        setCurrentKey(now => (now === key ? id : now))
        listed(id, question)
        // Stopped meanwhile: the conversation is made all the same, and the next question goes to it.
        if (signal.aborted) return
        controllers.current.set(id, controller)
      }
      const response = await apiStream(`/chat/conversations/${encodeURIComponent(id)}/messages`, { text: question }, signal)
      for await (const { event, data } of readEvents(response.body)) {
        if (signal.aborted) return
        if (event === 'text') turn(t => ({ text: t.text + data.delta }))
        else if (event === 'reset') turn(() => ({ text: '' }))
        else if (event === 'step') {
          turn(t => ({
            steps: t.steps.some(s => s.id === data.id)
              ? t.steps.map(s => (s.id === data.id ? data : s))
              : [...t.steps, data],
          }))
        } else if (event === 'done') {
          const title = data.title || question
          update(id, t => ({ title, turn: null, messages: [...t.messages, data.message] }))
          listed(id, title)
          return
        } else if (event === 'error') {
          fail(data.message, Boolean(data.can_retry))
          return
        }
      }
      if (!signal.aborted) fail('The answer was cut off.', true)
    } catch (e) {
      if (signal.aborted) return
      if (e instanceof ApiError) {
        // A refusal can mean the model is no longer ready, or consent is wanted again.
        if (e.status === 409) refreshStatus()
        fail(e.message || "Couldn't get an answer.", e.status !== 404 && e.status !== 422)
      } else {
        fail("Couldn't get an answer. Finance Copilot isn't answering.", true)
      }
    } finally {
      if (controllers.current.get(id) === controller) controllers.current.delete(id)
    }
  }, [update, write, listed, refreshStatus])

  // True when the message was taken. Without consent it waits in the box.
  const send = useCallback((text, key = current.current) => {
    const question = text.trim()
    const thread = held.current[key]
    if (!question || !thread || thread.turn?.running) {
      if (question && thread) update(key, () => ({ input: question }))
      return false
    }
    if (statusNow.current?.consent_needed) {
      update(key, () => ({ input: question, pending: true }))
      return false
    }
    const id = `local-${++counter.current}`
    update(key, t => ({
      input: '', pending: false, messages: [...t.messages, said(id, 'user', question)], turn: starting(question),
    }))
    run(key, question)
    return true
  }, [run, update])

  const retry = useCallback(key => {
    const turn = held.current[key]?.turn
    if (!turn || turn.running) return
    update(key, () => ({ turn: starting(turn.question) }))
    run(key, turn.question)
  }, [run, update])

  const stop = useCallback(key => {
    const turn = held.current[key]?.turn
    if (!turn?.running) return
    controllers.current.get(key)?.abort()
    controllers.current.delete(key)
    const stopped = said(`local-${++counter.current}`, 'assistant', turn.text, {
      figures: null,
      steps: turn.steps.map(s => ({ label: s.label, failed: s.state === 'failed' })),
      stopped: 'You stopped this answer.',
    })
    update(key, t => ({ turn: null, messages: [...t.messages, stopped] }))
  }, [update])

  const setInput = useCallback((key, input) => update(key, () => ({ input, pending: false })), [update])

  const agree = useCallback(async () => {
    const key = current.current
    await saveStatus({ agree: true })
    const thread = held.current[key]
    if (thread?.pending) send(thread.input, key)
  }, [saveStatus, send])

  const forget = useCallback(ids => {
    for (const id of ids) {
      controllers.current.get(id)?.abort()
      controllers.current.delete(id)
    }
    const key = `draft-${++counter.current}`
    write(all => {
      const rest = Object.fromEntries(Object.entries(all).filter(([id]) => !ids.includes(id)))
      return ids.includes(current.current) ? { ...rest, [key]: empty(key) } : rest
    })
    if (ids.includes(current.current)) setCurrentKey(key)
  }, [write])

  const remove = useCallback(async id => {
    await api.delete(`/chat/conversations/${encodeURIComponent(id)}`)
    setConversations(list => list.filter(c => c.id !== id))
    forget([id])
  }, [forget])

  const removeAll = useCallback(async () => {
    await api.delete('/chat/conversations')
    setConversations([])
    forget(Object.keys(held.current))
  }, [forget])

  const openPanel = useCallback(() => {
    const at = document.activeElement
    if (at && !at.closest('[data-chat-panel]')) opener.current = at
    setPanelOpen(true)
    setPanelAsked(n => n + 1)
  }, [])
  // `keepFocus`: the person is going on to the full screen, which takes the keyboard itself.
  const closePanel = useCallback(({ keepFocus = false } = {}) => {
    setPanelOpen(false)
    if (keepFocus) return
    const back = opener.current?.isConnected && opener.current !== document.body
      ? opener.current : document.getElementById('main')
    back?.focus()
  }, [])

  const value = useMemo(() => ({
    status, statusError, ready, refreshStatus, saveStatus, agree,
    conversations, conversationsError, loadConversations,
    threads, currentKey, open, newChat, send, stop, retry, setInput, remove, removeAll,
    panelOpen, panelAsked, openPanel, closePanel,
  }), [status, statusError, ready, refreshStatus, saveStatus, agree, conversations, conversationsError,
    loadConversations, threads, currentKey, open, newChat, send, stop, retry, setInput, remove, removeAll,
    panelOpen, panelAsked, openPanel, closePanel])

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>
}

export const useChat = () => useContext(ChatContext)
