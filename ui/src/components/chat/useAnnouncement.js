import { useEffect, useRef, useState } from 'react'
import { dotDigits } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'
import { spokenText } from '../../lib/markdown.js'

function spoken(message, hidden) {
  const unfound = (message.figures ?? []).filter(f => !f.found).sort((a, b) => a.end - b.end)
  const after = new Map(unfound.map(f => [f.end, ' (not found in your transactions)']))
  const changes = (message.blocks ?? []).filter(b => b.kind === 'change')
  const asked = changes.some(c => !c.at_once)
    ? 'A change is waiting for your approval.'
    : changes.length > 0 && 'A change was made at once.'
  const words = plainDirection([spokenText(message.text, after), message.stopped, asked].filter(Boolean).join(' '))
  return hidden ? dotDigits(words) : words
}

// What a screen reader is told about the answer: that it is being written, and then the whole
// of it once, never word by word. Only what happens while the conversation is on screen.
export function useAnnouncement(thread) {
  const { hidden } = usePrivacy()
  const [words, setWords] = useState('')
  const running = Boolean(thread.turn?.running)
  const was = useRef({ uid: thread.uid, running })

  useEffect(() => {
    const before = was.current
    was.current = { uid: thread.uid, running }
    if (before.uid !== thread.uid) setWords('')
    else if (running && !before.running) setWords('Writing an answer')
    else if (!running && before.running) {
      const last = thread.messages[thread.messages.length - 1]
      const error = thread.turn?.error
      setWords(error ? (hidden ? dotDigits(error) : error) : last?.role === 'assistant' ? spoken(last, hidden) : '')
    }
  }, [thread, running, hidden])

  return words
}
