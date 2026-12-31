import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, apiStream } from '../lib/api.js'
import { readEvents } from '../lib/chatStream.js'
import { couldnt } from '../lib/errors.js'
import { announceDecided } from '../lib/undone.js'
import { useApprovals } from './ApprovalsContext.jsx'
import { useToast } from './ToastContext.jsx'

// Ask Solon: whether it can be used, its conversations, and the answers being written. It lives
// above the router, so an answer goes on while the person moves between the side panel, the
// full screen and other pages.

export const CHECK_POLL_MS = 1000
// How long after a stop the server is waited for to have kept the answer.
const SETTLE_MS = 300
const SETTLE_TRIES = 20
// "Only answers" was once remembered by the browser. The app holds it now, and this is kept
// only until it has been told.
const MODE_KEY = 'fc-chat-mode'
const browserMode = () => {
  try { return localStorage.getItem(MODE_KEY) } catch { return null }
}
// The app's setting decides, so every message asks: that also frees a conversation left
// answering only.
const sendMode = () => (browserMode() === 'answer' ? 'answer' : 'ask')

const NONE = {
  status: null, statusError: null, ready: false, offered: false, outdated: false, onlyAnswers: false, refreshStatus: () => {}, saveStatus: () => {},
  panelOpen: false, threads: new Map(), onScreen: null, cardMemory: new Map(),
}
const ChatContext = createContext(NONE)

export const isDraft = key => key.startsWith('draft-')

// `running`: the server says a turn is being run here, which may be another tab's. `goOn`:
// the change it can be gone on from, one approved somewhere else.
const empty = uid => ({
  uid, title: '', messages: [], loaded: true, loadError: null, turn: null, input: '', waiting: null,
  running: false, goOn: null,
})

// `stored`: the server has kept the question, so asking again needs no words. A turn that
// goes on after a change has no question, and `after` is that change.
const starting = (question, { stored = false, after = null, goingOn = Boolean(after), old = null } = {}) => ({
  question, stored, after, goingOn, old, running: true, text: '', steps: [], error: null, canRetry: false,
})

export const changesOf = message => (message?.blocks ?? []).filter(b => b.kind === 'change')
// The change the conversation ends on, which approving goes on from. None for one made at once.
export const askedLast = thread => {
  const last = changesOf(thread?.messages.at(-1)).at(-1)
  return last && !last.at_once ? last.id : null
}

const said = (id, role, text, rest) => ({
  id, role, text, figures: [], steps: [], blocks: [], stopped: null, ...rest,
})

// The draft in the box and another question, neither of them lost.
const together = (draft, question) => [...new Set([draft.trim(), question.trim()].filter(Boolean))].join('\n')

const asked = messages => messages.filter(m => m.role === 'user').length
const STOPPED = 'You stopped this answer.'

// Whether the server has an answer that was not on the screen when `messages` were.
const answeredSince = messages => {
  const known = new Set(messages.map(m => m.id))
  return found => {
    const last = found.messages.at(-1)
    return last?.role === 'assistant' && !known.has(last.id)
  }
}

// `cuts`: by the number of the question, how much of its answer was on the screen when it
// was stopped. The server may have kept more; nothing is added to what the person saw.
function asShown(messages, cuts) {
  let n = 0
  return messages.map((message, i) => {
    if (message.role === 'user') n++
    const shown = cuts[n]
    const last = messages[i + 1]?.role !== 'assistant'
    if (shown == null || message.role !== 'assistant' || !last || message.text.length <= shown.length || !message.text.startsWith(shown)) return message
    return {
      ...message,
      text: shown,
      figures: (message.figures ?? []).filter(f => f.end <= shown.length),
      stopped: message.stopped ?? STOPPED,
    }
  })
}

// The thread with the conversation as the server keeps it. Nothing the person asked is taken
// off the screen: with fewer questions there than here, the thread stays as it is.
function keptAs(thread, found) {
  const last = found.messages.at(-1)
  const question = found.messages.findLast(m => m.role === 'user')
  let { turn } = thread
  let { messages } = found
  if (turn?.goingOn) {
    if (asked(found.messages) < asked(thread.messages)) return thread
    const fresh = answeredSince(thread.messages)(found)
    turn = fresh && !last.stopped ? null : { ...turn, stored: turn.stored || fresh, text: '', steps: [] }
  } else if (turn) {
    const kept = asked(found.messages) >= asked(thread.messages) && question?.text === turn.question
    // Asked again and failed, the answer kept is the one there was: the turn still says why.
    const again = turn.old?.some(m => m.id === last?.id)
    if (!kept && turn.stored) turn = null
    else if (!kept) messages = [...messages, thread.messages.findLast(m => m.role === 'user')]
    else if (last.role === 'assistant' && !last.stopped && !again) turn = null
    else turn = { ...turn, stored: true, text: '', steps: [] }
  } else if (asked(found.messages) < asked(thread.messages)) {
    return thread
  }
  const running = Boolean(found.running)
  messages = asShown(messages, thread.cuts ?? {})
  return {
    ...thread, loaded: true, loadError: null, title: found.title, running, messages, turn,
    goOn: found.go_on ?? null,
  }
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
  const givesBack = useRef(false)
  const latestStatus = useRef(0)
  const statusNow = useRef(status)
  // The conversation now drawn, so that its changes are not also said by the card.
  const [onScreen, setOnScreen] = useState(null)
  const { waiting: asking = [], refresh: refreshApprovals = () => {} } = useApprovals()
  const toast = useToast()

  // What the card above the message box remembers of each conversation: folded, finished with.
  const cardMemory = useRef(new Map())
  const listeners = useRef(new Set())
  const subscribe = useCallback(listener => {
    listeners.current.add(listener)
    return () => listeners.current.delete(listener)
  }, [])
  const textOf = useCallback(key => held.current.get(key)?.turn?.text ?? '', [])
  // How much of the answer being written is on the screen, by conversation.
  const onPage = useRef(new Map())
  const noteShown = useCallback((key, length) => {
    if (length == null) onPage.current.delete(key)
    else onPage.current.set(key, length)
  }, [])
  const tell = useCallback(() => { for (const listener of listeners.current) listener() }, [])
  const write = useCallback(change => {
    held.current = change(held.current)
    setThreads(held.current)
    tell()
  }, [tell])
  // The words of an answer arriving: kept, and told only to what draws them, so that a piece
  // of one redraws neither the conversation nor the rest of the app.
  const say = useCallback((key, words) => {
    const thread = held.current.get(key)
    if (!thread?.turn) return
    held.current = new Map(held.current).set(key, { ...thread, turn: { ...thread.turn, text: words(thread.turn.text) } })
    tell()
  }, [tell])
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
  const outdated = !ready && Boolean(status?.outdated)

  // Only answers, as the app holds it.
  const [kept, setKept] = useState(browserMode)
  const forgetKept = useCallback(() => {
    try { localStorage.removeItem(MODE_KEY) } catch { /* nothing to move, then */ }
    setKept(null)
  }, [])
  const moving = useRef(false)
  useEffect(() => {
    if (!status || kept == null || moving.current) return
    moving.current = true
    const moved = kept === 'answer' && !status.only_answers ? saveStatus({ only_answers: true }) : Promise.resolve()
    // Not told: it stays, and is tried again when the status is next heard.
    moved.then(forgetKept, () => {}).finally(() => { moving.current = false })
  }, [status, kept, saveStatus, forgetKept])
  const onlyAnswers = Boolean(status?.only_answers) || kept === 'answer'
  const setOnlyAnswers = useCallback(async only => {
    await saveStatus({ only_answers: only })
    forgetKept()
  }, [saveStatus, forgetKept])
  // Whether Solon is on the screens. After an update that asks for a new check it stays,
  // to be read, with the check where the message box was.
  const offered = ready || outdated
  // Closed with the rest of chat, and not opened again by its coming back.
  const unready = Boolean(status) && !offered
  useEffect(() => { if (unready) setPanelOpen(false) }, [unready])

  const loadConversations = useCallback(() => {
    setConversationsError(null)
    api.get('/chat/conversations').then(
      list => setConversations(Array.isArray(list) ? list : []),
      setConversationsError,
    )
  }, [])
  useEffect(() => { if (offered) loadConversations() }, [offered, loadConversations])

  const listed = useCallback((id, title) => {
    setConversations(list => [
      { id, title, updated_at: new Date().toISOString() },
      ...list.filter(c => c.id !== id),
    ])
  }, [])

  const fetched = useCallback(id => api.get(`/chat/conversations/${encodeURIComponent(id)}`), [])

  // Loads a conversation on screen again, saying nothing if it cannot. An answer being
  // written here, and anything that happens while the question is out, is left alone.
  // The answer to an earlier look is not such a thing: the later look's takes its place.
  const looks = useRef(0)
  const looked = useRef(new Map())
  const reload = useCallback(async (id, { until } = {}) => {
    const mine = ++looks.current
    const before = held.current.get(id)
    if (!before?.loaded || isDraft(id) || before.turn?.running) return false
    const found = await fetched(id).catch(() => null)
    const now = held.current.get(id)
    const last = looked.current.get(id)
    const fromEarlierLook = last?.messages === now?.messages && last?.look < mine
    if (!found || !now || (now.messages !== before.messages && !fromEarlierLook) || now.turn !== before.turn) return false
    if (until && !until(found)) return false
    const next = keptAs(now, found)
    put(id, next)
    looked.current.set(id, { look: mine, messages: next.messages })
    setConversations(list => list.map(c => (c.id === id && next.title ? { ...c, title: next.title } : c)))
    // Made already in an answer that was stopped, that failed or that another window asked
    // for: the screens read again, as after one that ended here.
    const had = new Set(now.messages.map(m => m.id))
    if (found.messages.some(m => !had.has(m.id) && changesOf(m).some(c => c.at_once))) announceDecided()
    return true
  }, [fetched, put])

  // The server keeps a stopped answer a moment after the request is closed.
  // `old` are answers asked again: the server may still hold them for that moment.
  const settle = useCallback(async (id, question, old = []) => {
    const before = held.current.get(id)?.messages ?? []
    const kept = question === null ? answeredSince(before) : found => found.messages.at(-1)?.role === 'assistant'
      && !old.some(m => m.id === found.messages.at(-1).id)
      && found.messages.findLast(m => m.role === 'user')?.text === question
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
    // Refused because another window is already going on, or asking the same again: it is
    // being written, as anywhere else, and is read once it is.
    if (found.running && (question === null || (now.turn?.stored && found.messages.findLast(m => m.role === 'user')?.text === question))) {
      put(id, { ...now, title: found.title, running: true, messages: found.messages, turn: null, goOn: found.go_on ?? null })
      return
    }
    if (question !== null && last?.role === 'user' && !(now.turn.stored && last.text === question)) {
      put(id, {
        ...now, title: found.title, running: Boolean(found.running), messages: found.messages, turn: null, goOn: found.go_on ?? null,
        input: together(now.input, question),
      })
    } else {
      put(id, keptAs(now, found))
    }
  }, [fetched, put])

  const load = useCallback(async id => {
    update(id, () => ({ loaded: false, loadError: null }))
    try {
      const found = await fetched(id)
      update(id, () => ({
        loaded: true, title: found.title, running: Boolean(found.running), messages: found.messages,
        goOn: found.go_on ?? null,
      }))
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

  // A request that stops waiting may have been approved in the card or in another tab: the
  // conversation on the screen is read again, to offer to go on from it.
  const askingBefore = useRef(asking)
  useEffect(() => {
    const now = new Set(asking.map(w => w.id))
    const gone = askingBefore.current.some(w => !now.has(w.id))
    askingBefore.current = asking
    if (gone) reload(current.current)
  }, [asking, reload])

  const newChat = useCallback(() => {
    const now = current.current
    const thread = held.current.get(now)
    if (isDraft(now) && thread && !thread.messages.length && !thread.turn) return
    const key = `draft-${++counter.current}`
    put(key, empty(key))
    setCurrentKey(key)
  }, [put])

  const run = useCallback(async (key, question, { again = false, after = null } = {}) => {
    const controller = new AbortController()
    const { signal } = controller
    controllers.current.set(key, controller)
    let id = key
    const turn = change => update(id, t => (t.turn ? { turn: { ...t.turn, ...change(t.turn) } } : {}))
    // A whole answer asked again comes back where the new one does not.
    const fail = (error, canRetry) => update(id, t => (t.turn ? {
      messages: t.turn.old ? [...t.messages, ...t.turn.old] : t.messages,
      turn: { ...t.turn, running: false, error, canRetry, ...(t.turn.old && { text: '', steps: [] }) },
    } : {}))
    try {
      if (isDraft(key)) {
        const made = await api.post('/chat/conversations', { mode: sendMode() })
        id = made.id
        write(all => {
          if (!all.has(key)) return all
          const now = all.get(key)
          const next = new Map(all).set(id, now)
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
      const body = { ...(again ? { retry: true } : after ? { after } : { text: question }), mode: sendMode() }
      const response = await apiStream(path, body, signal)
      turn(() => ({ stored: true }))
      for await (const { event, data } of readEvents(response.body)) {
        if (signal.aborted) return
        if (event === 'text') say(id, text => text + data.delta)
        else if (event === 'reset') say(id, () => '')
        else if (event === 'step') {
          turn(t => ({
            steps: t.steps.some(s => s.id === data.id)
              ? t.steps.map(s => (s.id === data.id ? data : s))
              : [...t.steps, data],
          }))
        } else if (event === 'done') {
          // The answer is whole: what it asked for is heard at once, however long its words
          // then take to be drawn.
          const changes = changesOf(data.message)
          if (changes.length) refreshApprovals()
          // Made already, because the person allows it: the screens read again.
          if (changes.some(c => c.at_once)) announceDecided()
          const title = data.title || question
          const keep = () => {
            update(id, t => ({ title, turn: null, running: false, goOn: null, messages: [...t.messages, data.message] }))
            listed(id, title)
            // An answer stopped just before is still the copy made here: its figures are not marked.
            if (held.current.get(id)?.messages.some(m => m.figures === null)) reload(id)
          }
          // The words on the screen reach the end before the kept answer takes their place.
          const behind = () => (onPage.current.get(id) ?? Infinity) < textOf(id).length
          if (data.message.text && behind()) {
            turn(() => ({ ending: true, keep }))
            for (let tries = 0; tries < 16 && behind(); tries++) await new Promise(resolve => setTimeout(resolve, 30))
            // Stop has kept it already.
            if (signal.aborted) return
          }
          keep()
          return
        } else if (event === 'error') {
          fail(data.message, Boolean(data.can_retry))
          refreshApprovals()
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
        fail("Couldn't get an answer. Unomic isn't answering.", true)
        reload(id)
      }
    } finally {
      if (controllers.current.get(id) === controller) controllers.current.delete(id)
    }
  }, [update, write, say, listed, refreshStatus, refreshApprovals, reload, refused, textOf])

  // True when the message was taken. What else is in the box stays there.
  const send = useCallback((text, key = current.current) => {
    const question = text.trim()
    const thread = held.current.get(key)
    if (!question || !thread) return false
    const rest = thread.input.trim() === question ? '' : thread.input
    // While a new check is wanted, the words wait in the box.
    if (thread.turn?.running || statusNow.current?.outdated) {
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
      input: rest, waiting: null, running: false, goOn: null, messages: [...t.messages, said(id, 'user', question)],
      turn: starting(question),
    }))
    run(key, question)
    return true
  }, [run, update])

  // Goes on from a change approved here, while it is still the last thing said.
  const goOn = useCallback((key, id) => {
    const thread = held.current.get(key)
    if (!thread || statusNow.current?.outdated || thread.turn?.running || thread.running || askedLast(thread) !== id) return false
    update(key, () => ({ goOn: null, turn: starting(null, { after: id }) }))
    run(key, null, { after: id })
    return true
  }, [run, update])

  // The failed answer gives way to the new one. One that holds a change stays, as the server
  // keeps it. With no failed turn, the question is one the server never answered.
  const retry = useCallback(key => {
    const thread = held.current.get(key)
    const turn = thread?.turn
    if (turn?.running) return
    const messages = thread?.messages ?? []
    const question = messages.findLastIndex(m => m.role === 'user')
    const change = messages.findLastIndex(m => changesOf(m).length > 0)
    const goingOn = change > question
    const stored = turn ? turn.stored : true
    const cut = Math.max(question, change) + 1
    // A whole answer asked again stays, as the server keeps it, until the new one is whole.
    const dropped = messages.slice(cut)
    const old = dropped.length && !dropped.at(-1).stopped ? dropped : null
    const next = turn && !turn.stored && turn.after
      ? starting(null, { after: turn.after })
      : starting(goingOn ? null : turn?.question ?? messages[question]?.text, { stored, goingOn, old })
    update(key, t => ({ messages: t.messages.slice(0, cut), running: false, turn: next, cuts: { ...t.cuts, [asked(t.messages)]: null } }))
    run(key, next.question, { again: stored, after: next.after })
  }, [run, update])

  // A change answered here. The server says when there is something to go on from: once none
  // of the last answer's changes waits and one was approved, whoever answered the others.
  const wentOn = useRef(new Set())
  const decidedChange = useCallback(async key => {
    const found = await fetched(key).catch(() => null)
    const id = found?.go_on
    if (!id || found.running || wentOn.current.has(id)) return
    // Once, however many answers ask.
    if (goOn(key, id)) wentOn.current.add(id)
  }, [fetched, goOn])

  // Declined, with what the person wants instead as their next message.
  const suggest = useCallback(async (key, id, text) => {
    try {
      await api.post(`/changes/${id}/decide`, { approve: false, without: [] })
    } catch (e) {
      // Already decided or gone: the prompt says which, and the words stay theirs.
      update(key, t => ({ input: together(t.input, text) }))
      toast(couldnt('do that', e), 'error')
      refreshApprovals()
      return false
    }
    refreshApprovals()
    send(text, key)
    return true
  }, [send, update, toast, refreshApprovals])

  const stop = useCallback(key => {
    const turn = held.current.get(key)?.turn
    if (!turn?.running) return
    controllers.current.get(key)?.abort()
    controllers.current.delete(key)
    // Finished, and only still being drawn: nothing is left to stop.
    if (turn.keep) {
      turn.keep()
      return
    }
    // Asked again and stopped, the answer there was stays, as the server keeps it. A new one
    // is read only where it asked for a change.
    if (turn.old) {
      update(key, t => ({
        messages: [...t.messages, ...turn.old],
        turn: { ...t.turn, running: false, text: '', steps: [], error: 'Stopped. The earlier answer stays.', canRetry: true },
      }))
      settle(key, turn.question, turn.old)
      return
    }
    // Kept as it stood on the screen.
    const length = onPage.current.get(key)
    const text = length == null ? turn.text : turn.text.slice(0, length)
    const stopped = said(`local-${++counter.current}`, 'assistant', text, {
      figures: null,
      steps: turn.steps.map(s => ({ label: s.label, failed: s.state === 'failed' })),
      stopped: STOPPED,
    })
    update(key, t => ({ turn: null, messages: [...t.messages, stopped], cuts: { ...t.cuts, [asked(t.messages)]: text } }))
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
    // What waited there is declined: read before it leaves the screen, so the card says nothing of it.
    await refreshApprovals()
    setConversations(list => list.filter(c => c.id !== id))
    forget([id])
  }, [forget, refreshApprovals])

  const removeAll = useCallback(async () => {
    await api.delete('/chat/conversations')
    await refreshApprovals()
    setConversations([])
    forget([...held.current.keys()])
  }, [forget, refreshApprovals])

  const openPanel = useCallback(() => {
    const at = document.activeElement
    if (at && !at.closest('[data-chat-panel]')) opener.current = at
    setPanelOpen(true)
    setPanelAsked(n => n + 1)
  }, [])
  // `keepFocus`: the person is going on to the full screen, which takes the keyboard itself.
  const closePanel = useCallback(({ keepFocus = false } = {}) => {
    givesBack.current = !keepFocus
    setPanelOpen(false)
  }, [])
  // The keyboard goes back to what opened the panel once the page is drawn without it: Ask
  // Solon's own button is on the page only then, and is a new one.
  useLayoutEffect(() => {
    if (panelOpen || !givesBack.current) return
    givesBack.current = false
    const from = opener.current
    const back = from?.matches('[data-ask-button]') ? document.querySelector('[data-ask-button]')
      : from?.isConnected && from !== document.body && from
    ;(back || document.getElementById('main'))?.focus()
  }, [panelOpen])

  const value = useMemo(() => ({
    cardMemory: cardMemory.current,
    status, statusError, ready, offered, outdated, refreshStatus, saveStatus, agree,
    conversations, conversationsError, loadConversations,
    threads, currentKey, open, reload, newChat, send, stop, retry, goOn, decidedChange, suggest, setInput, setWaiting,
    notNow, remove, removeAll, onScreen, setOnScreen, subscribe, textOf, noteShown,
    onlyAnswers, setOnlyAnswers,
    panelOpen, panelAsked, openPanel, closePanel,
  }), [status, statusError, ready, offered, outdated, refreshStatus, saveStatus, agree, conversations, conversationsError,
    loadConversations, threads, currentKey, open, reload, newChat, send, stop, retry, goOn, decidedChange, suggest, setInput,
    setWaiting, notNow, remove, removeAll, onScreen, panelOpen, panelAsked, openPanel, closePanel, subscribe, textOf, noteShown, onlyAnswers, setOnlyAnswers])

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>
}

export const useChat = () => useContext(ChatContext)
