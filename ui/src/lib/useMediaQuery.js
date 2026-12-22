import { useEffect, useState } from 'react'

// Whether a CSS media query matches now, and again whenever it changes. For a layout that
// swaps what it renders (not just how it looks), which CSS classes alone cannot do. Where
// there is no matchMedia (a test with no window of its own) it is false.
export function useMediaQuery(query) {
  const read = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false)
  const [matches, setMatches] = useState(read)

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined
    const list = window.matchMedia(query)
    const onChange = () => setMatches(list.matches)
    onChange()
    list.addEventListener('change', onChange)
    return () => list.removeEventListener('change', onChange)
  }, [query])

  return matches
}
