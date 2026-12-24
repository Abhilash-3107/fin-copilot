import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, apiStream } from '../lib/api.js'
import { readEvents } from '../lib/chatStream.js'

// Ask AI: whether it can be used, its conversations, and the answers being written. It lives
// above the router, so an answer goes on while the person moves between the side panel, the
// full screen and other pages.

export const CHECK_POLL_MS = 1000
// How long after a stop the server is waited for to have kept the answer.
const SETTLE_MS = 300
const SETTLE_TRIES = 20
// A conversation can only answer until changes from chat arrive.
const MODE = 'answer'

const NONE = {
  status: null, statusError: null, ready: false, refreshStatus: () => {}, saveStatus: () => {},
  panelOpen: false,
}
const ChatContext = createContext(NONE)

export const isDraft = key => key.startsWith('draft-')

const empty = uid => ({ uid, title: '', messages: [], loaded: true, loadError: null, turn: null, input: '', waiting: null })

// `stored`: the server has kept the question, so asking again needs no words.
const starting = (question, stored = false) => ({ question, stored, running: true, text: '', steps: [], error: null, canRetry: false })

const said = (id, role, text, rest) => ({
  id, role, text, figures: [], steps: [], blocks: [], stopped: null, ...rest,
})

// The draft in the box and another question, neither of them lost.
const together = (draft, question) => [...new Set([draft.trim(), question.trim()].filter(Boolean))].join('\n')

const asked = messages => messages.filter(m => m.role === 'user').length

// The thread with the conversation as the server keeps it. Nothing the person asked is taken
// off the screen: with fewer questions there than here, the thread stays as it is.
function keptAs(thread, found) {
  const last = found.messages.at(-1)
  const question = found.messages.findLast(m => m.role === 'user')
  let { turn } = thread
  let { messages } = found
  if (turn) {
    const kept = asked(found.messages) >= asked(thread.messages) && question?.text === turn.question
    if (!kept && turn.stored) turn = null
    else if (!kept) messages = [...messages, thread.messages.findLast(m => m.role === 'user')]
    else if (last.role === 'assistant' && !last.stopped) turn = null
    else turn = { ...turn, stored: true, text: '', steps: [] }
  } else if (asked(found.messages) < asked(thread.messages)) {
    return thread
  }
  return { ...thread, loaded: true, loadError: null, title: found.title, messages, turn }
}

export function ChatProvider({ children }) {
  const [status, setStatus] = useState(null)
  const [statusError, setStatusError] = useState(null)
  const [conversations, setConversations] = useState([])
  const [conversationsError, setConversationsError] = useState(null)
  const [currentKey, setCurrentKey] = useState('draft-0')
  const [panelOpen, setPanelOpen] = useState(false)
  // Counts the requests to open the panel, so an open one takes the keyboard again.
  const [panelAsked, setPanelAsked] = useState(0)
  const [threads, setThreads] = useState(() => new Map([['draft-0', empty('draft-0')]]))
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
  const put = useCallback((key, thread) => write(all => new Map(all).set(key, thread)), [write])
  const update = useCallback((key, change) => {
    write(all => (all.has(key) ? new Map(all).set(key, { ...all.get(key), ...change(all.get(key)) }) : all))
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
  // Closed with the rest of chat, and not opened again by its coming back.
  const unready = Boolean(status) && !ready
  useEffect(() => { if (unready) setPanelOpen(false) }, [unready])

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

  const fetched = useCallback(id => api.get(`/chat/conversations/${encodeURIComponent(id)}`), [])

  // Loads a conversation on screen again, saying nothing if it cannot. An answer being
  // written here, and anything that happens while the question is out, is left alone.
  const reload = useCallback(async (id, { until } = {}) => {
    const before = held.current.get(id)
    if (!before?.loaded || isDraft(id) || before.turn?.running) return false
    const found = await fetched(id).catch(() => null)
    const now = held.current.get(id)
    if (!found || !now || now.messages !== before.messages || now.turn !== before.turn) return false
    if (until && !until(found)) return false
    const next = keptAs(now, found)
    put(id, next)
    setConversations(list => list.map(c => (c.id === id && next.title ? { ...c, title: next.title } : c)))
    return true
  }, [fetched, put])

  // The server keeps a stopped answer a moment after the request is closed.
  const settle = useCallback(async (id, question) => {
    const kept = found => found.messages.at(-1)?.role === 'assistant'
      && found.messages.findLast(m => m.role === 'user')?.text === question
    const before = held.current.get(id)?.messages
    for (let tries = 0; tries < SETTLE_TRIES; tries++) {
      if (await reload(id, { until: kept })) return
      if (held.current.get(id)?.messages !== before) return
      await new Promise(resolve => setTimeout(resolve, SETTLE_MS))
    }
  }, [reload])

  // A 409 for a conversation another window is answering: the words go back to the box.
  const refused = useCallback(async (id, question) => {
    const before = held.current.get(id)
    const found = await fetched(id).catch(() => null)
    const now = held.current.get(id)
    if (!found || !now || now.turn !== before?.turn) return
    const last = found.messages.at(-1)
    if (last?.role === 'user' && !(now.turn.stored && last.text === question)) {
      put(id, { ...now, title: found.title, messages: found.messages, turn: null, input: together(now.input, question) })
    } else {
      put(id, keptAs(now, found))
    }
  }, [fetched, put])

  const load = useCallback(async id => {
    update(id, () => ({ loaded: false, loadError: null }))
    try {
      const found = await fetched(id)
      update(id, () => ({ loaded: true, title: found.title, messages: found.messages }))
    } catch (e) {
      update(id, () => ({ loadError: e }))
    }
  }, [fetched, update])

  const open = useCallback(id => {
    setCurrentKey(id)
    const thread = held.current.get(id)
    if (thread && !thread.loadError) {
      reload(id)
      return
    }
    put(id, empty(id))
    load(id)
  }, [load, put, reload])

  useEffect(() => {
    const back = () => reload(current.current)
    window.addEventListener('focus', back)
    return () => window.removeEventListener('focus', back)
  }, [reload])

  const newChat = useCallback(() => {
    const now = current.current
    const thread = held.current.get(now)
    if (isDraft(now) && thread && !thread.messages.length && !thread.turn) return
    const key = `draft-${++counter.current}`
    put(key, empty(key))
    setCurrentKey(key)
  }, [put])

  const run = useCallback(async (key, question, { again = false } = {}) => {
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
          if (!all.has(key)) return all
          const next = new Map(all).set(id, all.get(key))
          next.delete(key)
          return next
        })
        controllers.current.delete(key)
        setCurrentKey(now => (now === key ? id : now))
        listed(id, question)
        // Stopped meanwhile: the conversation is made all the same, and the next question goes to it.
        if (signal.aborted) return
        controllers.current.set(id, controller)
      }
      const path = `/chat/conversations/${encodeURIComponent(id)}/messages`
      const response = await apiStream(path, again ? { retry: true } : { text: question }, signal)
      turn(() => ({ stored: true }))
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
          // An answer stopped just before is still the copy made here: its figures are not marked.
          if (held.current.get(id)?.messages.some(m => m.figures === null)) reload(id)
          return
        } else if (event === 'error') {
          fail(data.message, Boolean(data.can_retry))
          reload(id)
          return
        }
      }
      if (!signal.aborted) {
        fail('The answer was cut off.', true)
        reload(id)
      }
    } catch (e) {
      if (signal.aborted) return
      if (e instanceof ApiError) {
        // A refusal can mean the model is no longer ready, or consent is wanted again.
        fail(e.message || "Couldn't get an answer.", e.status !== 404 && e.status !== 422)
        if (e.status === 409) {
          refreshStatus()
          refused(id, question)
        } else {
          reload(id)
        }
      } else {
        fail("Couldn't get an answer. Finance Copilot isn't answering.", true)
        reload(id)
      }
    } finally {
      if (controllers.current.get(id) === controller) controllers.current.delete(id)
    }
  }, [update, write, listed, refreshStatus, reload, refused])

  // True when the message was taken. What else is in the box stays there.
  const send = useCallback((text, key = current.current) => {
    const question = text.trim()
    const thread = held.current.get(key)
    if (!question || !thread) return false
    const rest = thread.input.trim() === question ? '' : thread.input
    if (thread.turn?.running) {
      update(key, () => ({ input: together(rest, question) }))
      return false
    }
    // Without consent it waits, shown where consent is asked for.
    if (statusNow.current?.consent_needed) {
      update(key, () => ({ input: rest, waiting: question }))
      return false
    }
    const id = `local-${++counter.current}`
    update(key, t => ({
      input: rest, waiting: null, messages: [...t.messages, said(id, 'user', question)], turn: starting(question),
    }))
    run(key, question)
    return true
  }, [run, update])

  // The failed answer gives way to the new one.
  const retry = useCallback(key => {
    const turn = held.current.get(key)?.turn
    if (!turn || turn.running) return
    update(key, t => ({
      messages: t.messages.slice(0, t.messages.findLastIndex(m => m.role === 'user') + 1),
      turn: starting(turn.question, turn.stored),
    }))
    run(key, turn.question, { again: turn.stored })
  }, [run, update])

  const stop = useCallback(key => {
    const turn = held.current.get(key)?.turn
    if (!turn?.running) return
    controllers.current.get(key)?.abort()
    controllers.current.delete(key)
    const stopped = said(`local-${++counter.current}`, 'assistant', turn.text, {
      figures: null,
      steps: turn.steps.map(s => ({ label: s.label, failed: s.state === 'failed' })),
      stopped: 'You stopped this answer.',
    })
    update(key, t => ({ turn: null, messages: [...t.messages, stopped] }))
    if (!isDraft(key)) settle(key, turn.question)
  }, [update, settle])

  const setInput = useCallback((key, input) => update(key, () => ({ input })), [update])
  const setWaiting = useCallback((key, waiting) => update(key, () => ({ waiting })), [update])
  // Not agreed to: the question is not sent, and its words are put back in the box.
  const notNow = useCallback(key => {
    update(key, t => ({ input: together(t.input, t.waiting ?? ''), waiting: null }))
  }, [update])

  const agree = useCallback(async () => {
    const key = current.current
    await saveStatus({ agree: true })
    const waiting = held.current.get(key)?.waiting
    if (waiting == null) return
    update(key, () => ({ waiting: null }))
    send(waiting, key)
  }, [saveStatus, send, update])

  const forget = useCallback(ids => {
    for (const id of ids) {
      controllers.current.get(id)?.abort()
      controllers.current.delete(id)
    }
    const key = `draft-${++counter.current}`
    write(all => {
      const rest = new Map([...all].filter(([id]) => !ids.includes(id)))
      return ids.includes(current.current) ? rest.set(key, empty(key)) : rest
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
    forget([...held.current.keys()])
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
    threads, currentKey, open, reload, newChat, send, stop, retry, setInput, setWaiting, notNow, remove, removeAll,
    panelOpen, panelAsked, openPanel, closePanel,
  }), [status, statusError, ready, refreshStatus, saveStatus, agree, conversations, conversationsError,
    loadConversations, threads, currentKey, open, reload, newChat, send, stop, retry, setInput, setWaiting, notNow, remove, removeAll,
    panelOpen, panelAsked, openPanel, closePanel])

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>
}

export const useChat = () => useContext(ChatContext)
