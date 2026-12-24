import { useEffect, useRef, useState } from 'react'
import { HIDDEN_FIGURE, maskRupees } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'

function spoken(message, hidden) {
  let text = message.text
  if (hidden) {
    if (!message.figures) text = text.replace(/\p{Nd}/gu, '•')
    for (const f of [...(message.figures ?? [])].reverse()) text = text.slice(0, f.start) + HIDDEN_FIGURE + text.slice(f.end)
    text = maskRupees(text)
  }
  return plainDirection([text.replaceAll('**', ''), message.stopped].filter(Boolean).join(' '))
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
      setWords(thread.turn?.error ?? (last?.role === 'assistant' ? spoken(last, hidden) : ''))
    }
  }, [thread, running, hidden])

  return words
}
