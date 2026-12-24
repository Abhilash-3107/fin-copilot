import { describe, it, expect } from 'vitest'
import { readEvents } from './chatStream.js'

const enc = new TextEncoder()
const stream = chunks => new ReadableStream({
  start(controller) {
    chunks.forEach(c => controller.enqueue(typeof c === 'string' ? enc.encode(c) : c))
    controller.close()
  },
})
async function all(chunks) {
  const events = []
  for await (const e of readEvents(stream(chunks))) events.push(e)
  return events
}

const TWO = 'event: text\ndata: {"delta":"₹8,054"}\n\n: still here\n\nevent: done\ndata: {"title":"x"}\n\n'
const EXPECTED = [{ event: 'text', data: { delta: '₹8,054' } }, { event: 'done', data: { title: 'x' } }]

describe('readEvents', () => {
  it('reads events and skips comment lines', async () => {
    expect(await all([TWO])).toEqual(EXPECTED)
  })

  it('reads pieces that split a line, an event or a character, at any place', async () => {
    const bytes = enc.encode(TWO)
    for (let at = 1; at < bytes.length; at++) {
      expect(await all([bytes.slice(0, at), bytes.slice(at)])).toEqual(EXPECTED)
    }
    expect(await all([...bytes].map(b => new Uint8Array([b])))).toEqual(EXPECTED)
  })

  it('takes Windows line ends, also split between CR and LF', async () => {
    const crlf = TWO.replace(/\n/g, '\r\n')
    const at = crlf.indexOf('\r\n') + 1
    expect(await all([crlf.slice(0, at), crlf.slice(at)])).toEqual(EXPECTED)
  })

  it('leaves out an event the connection cut in half, and one that is not JSON', async () => {
    expect(await all(['event: text\ndata: {"delta":"a"}\n\nevent: done\ndata: {"ti'])).toEqual([
      { event: 'text', data: { delta: 'a' } },
    ])
    expect(await all(['event: text\ndata: nonsense\n\n'])).toEqual([])
  })
})
