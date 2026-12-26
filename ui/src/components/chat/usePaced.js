import { useEffect, useRef, useState } from 'react'

// Characters a second, at least: about 40 words. Behind by more, it catches up in a quarter
// of a second, so a fast model is never held back for long.
const RATE = 250

const HURRY_MS = 300

const still = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches !== false

/** `text` shown at a steady pace, whatever the pieces it arrives in. All of it at once with
 * reduced motion, and what is already there when it is first drawn. With `ending`, no more
 * is to come: the rest is drawn within HURRY_MS. */
export function usePaced(text, ending = false) {
  const [calm] = useState(still)
  const [, redraw] = useState(0)
  const latest = useRef(text)
  latest.current = text
  const hurried = useRef(ending)
  hurried.current = ending
  const shown = useRef(text.length)
  // Cleared, and begun again.
  if (shown.current > text.length) shown.current = text.length

  useEffect(() => {
    if (calm) return undefined
    let frame
    let last
    let until
    const tick = now => {
      const left = latest.current.length - shown.current
      if (left > 0) {
        const past = Math.min(100, now - (last ?? now))
        if (hurried.current) until ??= now + HURRY_MS
        const pace = Math.round((Math.max(RATE, left * 4) * past) / 1000)
        const rush = hurried.current ? Math.ceil((left * past) / Math.max(past, until - now)) : 0
        shown.current += Math.max(1, pace, rush)
        // Never half of a character outside the first plane.
        const code = latest.current.charCodeAt(shown.current - 1)
        if (code >= 0xd800 && code <= 0xdbff) shown.current += 1
        redraw(n => n + 1)
      }
      last = now
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [calm])

  return calm ? text : text.slice(0, shown.current)
}
