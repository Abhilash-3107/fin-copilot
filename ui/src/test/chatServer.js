import { vi } from 'vitest'
import { act } from '@testing-library/react'

// A stand-in for /api/chat as R9-chat-contract.md describes it, in place of fetch. The test
// sends each answer's events itself, in whatever pieces it likes.
export const READY = {
  state: 'ready', reason: null, model: 'gpt-6-luna', hosted: true, host: 'api.openai.com',
  hide_amounts: true, save: true, consent_needed: false, progress: null, check: null,
}

const enc = new TextEncoder()
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

// `changes`: what an assistant has asked for, by id, as GET /changes/{id} answers. Deciding one
// changes it there.
export function chatServer({ status = READY, conversations = [], stored = {}, changes = {} } = {}) {
  const server = {
    status: { ...status },
    conversations: [...conversations],
    stored,
    changes,
    calls: [],
    turns: [],
    found: {}, // what a search outside chat finds, by path
    refuse: null, // { status, detail } for the next message
    sent: path => server.calls.filter(c => `${c.method} ${c.path}` === path),
  }

  function turn(signal) {
    const t = { signal }
    const body = new ReadableStream({ start: controller => { t.controller = controller } })
    signal?.addEventListener('abort', () => {
      try { t.controller.error(new DOMException('Aborted', 'AbortError')) } catch { /* closed */ }
    })
    const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })
    t.raw = async piece => { t.controller.enqueue(typeof piece === 'string' ? enc.encode(piece) : piece); await settle() }
    t.send = (event, data) => t.raw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    t.close = async () => { t.controller.close(); await settle() }
    t.done = async (message, title = 'A title') => {
      await t.send('done', { title, message: { id: `m${server.turns.length}`, role: 'assistant', created_at: '2026-12-24T10:00:00Z', figures: [], steps: [], blocks: [], stopped: null, ...message } })
      await t.close()
    }
    server.turns.push(t)
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }

  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const method = options.method ?? 'GET'
    const path = url.replace(/^\/api/, '')
    const body = options.body ? JSON.parse(options.body) : undefined
    server.calls.push({ method, path, body })
    if (path === '/changes/waiting') {
      return json(Object.values(server.changes).filter(c => c.status === 'pending'))
    }
    const change = path.match(/^\/changes\/([^/]+?)(\/decide)?$/)
    if (change) {
      const found = server.changes[change[1]]
      if (!found) return json({ detail: 'There is no such change.' }, 404)
      if (!change[2]) return json(found)
      if (found.status !== 'pending') return json({ detail: 'That change was already decided.' }, 409)
      found.status = body.approve ? 'applied' : 'cancelled'
      found.can_undo = body.approve
      return json({ id: found.id, status: found.status })
    }
    if (path === '/chat/status') return json(server.status)
    if (path === '/chat/settings') {
      const { agree, ...rest } = body
      server.status = { ...server.status, ...rest, ...(agree ? { consent_needed: false } : {}) }
      return json(server.status)
    }
    if (path === '/chat/check') {
      server.status = method === 'POST'
        ? { ...server.status, state: 'checking', reason: 'The model is being checked.', progress: { done: 0, total: 24 } }
        : { ...server.status, state: 'not_checked', reason: 'This model has not been checked.', progress: null }
      return new Response(null, { status: method === 'POST' ? 202 : 204 })
    }
    if (path === '/chat/conversations' && method === 'GET') return json(server.conversations)
    if (path === '/chat/conversations' && method === 'POST') {
      return json({ id: `c${server.turns.length + 1}`, title: '', mode: body.mode, messages: [] })
    }
    if (path === '/chat/conversations' && method === 'DELETE') { server.conversations = []; return new Response(null, { status: 204 }) }
    const messages = path.match(/^\/chat\/conversations\/([^/]+)\/messages$/)
    if (messages) {
      if (server.refuse) {
        const { status: code, detail } = server.refuse
        server.refuse = null
        return json({ detail }, code)
      }
      return turn(options.signal)
    }
    const one = path.match(/^\/chat\/conversations\/([^/]+)$/)
    if (one && method === 'DELETE') {
      server.conversations = server.conversations.filter(c => c.id !== one[1])
      return new Response(null, { status: 204 })
    }
    if (one && method === 'PATCH') return json({ id: one[1], ...body })
    if (one) return Object.hasOwn(server.stored, one[1]) ? json(server.stored[one[1]]) : json({ detail: 'Not found' }, 404)
    return json(server.found[path.split('?')[0]] ?? [])
  }))
  return server
}
