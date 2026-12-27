import { useEffect, useRef, useState } from 'react'
import { dotDigits } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'
import { spokenText } from '../../lib/markdown.js'

function spoken(message) {
  const unfound = (message.figures ?? []).filter(f => !f.found).sort((a, b) => a.end - b.end)
  const after = new Map(unfound.map(f => [f.end, ' (not found in your transactions)']))
  const changes = (message.blocks ?? []).filter(b => b.kind === 'change')
  const waiting = changes.filter(c => !c.at_once).length
  const asked = waiting
    ? (waiting > 1 ? `${waiting} changes are waiting for your approval.` : 'A change is waiting for your approval.')
    : changes.length > 0 && 'A change was made at once.'
  const questions = (message.blocks ?? []).some(b => b.kind === 'questions') && 'Solon has questions for you.'
  return plainDirection([spokenText(message.text, after), message.stopped, asked, questions].filter(Boolean).join(' '))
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
      setWords(error || (last?.role === 'assistant' ? spoken(last) : ''))
    }
  }, [thread, running])

  // Hidden as it is drawn, so that amounts hidden afterwards are hidden here too.
  return hidden ? dotDigits(words) : words
}
