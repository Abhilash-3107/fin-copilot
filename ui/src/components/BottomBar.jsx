import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Link, useLocation } from 'react-router-dom'
import ShellActions from './ShellActions.jsx'
import { Drawer } from './ui'
import { places, currentIn } from '../lib/navigation.js'
import { useChat } from '../contexts/ChatContext.jsx'

// The items take the width their words need and share what is left. Below 360px the words are
// smaller, so all four still fit on one line at 320px.
const ITEM = 'flex min-h-11 min-w-11 flex-auto items-center justify-center rounded-control px-1 text-center text-sm max-[22.5rem]:text-xs '
  + 'text-muted aria-[current]:bg-active aria-[current]:text-ink'
const ROW = 'flex min-h-12 w-full shrink-0 items-center rounded-control px-3 text-left text-muted transition-colors duration-base '
  + 'hover:text-ink aria-[current]:bg-active aria-[current]:text-ink'

// The menu of a narrow window: four places along the bottom, where a thumb reaches. The
// last, More, is a sheet over the screen, so the screen keeps its filters and its place.
export default function BottomBar() {
  const { pathname } = useLocation()
  const [open, setOpen] = useState(false)
  const chosen = useRef(false)
  const { bar, more } = places(useChat().offered)

  // Any way to another screen closes the sheet: its own links, search, the browser's Back.
  useEffect(() => setOpen(false), [pathname])

  // A person who chose a screen is taken to it. This runs after the sheet has handed focus
  // back to More, which is where it stays when the sheet is only closed.
  useEffect(() => {
    if (open || !chosen.current) return
    chosen.current = false
    document.getElementById('main')?.focus({ preventScroll: true })
  }, [open])

  function choose(event) {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return // opens elsewhere
    chosen.current = true
    setOpen(false)
  }

  // Search and the shortcuts take the sheet's place: it is gone, and More has focus again,
  // before they open and remember where to return to.
  function replaceSheet(openOther) {
    flushSync(() => setOpen(false))
    openOther()
  }

  return (
    <>
      <nav aria-label="Main" className="flex shrink-0 gap-1 border-t border-rule bg-ground px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        {bar.map(item => (item.to ? (
          <Link key={item.label} to={item.to} aria-current={currentIn(item, pathname)} className={ITEM}>
            {item.label}
          </Link>
        ) : (
          <button
            key={item.label}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-current={currentIn(item, pathname)}
            // Not every browser focuses a clicked button, and focus returns to what had it.
            onClick={event => { event.currentTarget.focus(); setOpen(true) }}
            className={ITEM}
          >
            {item.label}
          </button>
        )))}
      </nav>
      <Drawer open={open} side="bottom" title="More" onClose={() => setOpen(false)}>
        <nav aria-label="More screens" className="flex flex-col gap-0.5">
          {more.map(item => (
            <Link key={item.to} to={item.to} aria-current={currentIn(item, pathname)} onClick={choose} className={ROW}>
              {item.label}
            </Link>
          ))}
        </nav>
        <div className="mt-3 flex flex-col gap-0.5 border-t border-rule pt-3">
          <ShellActions className={ROW} onReplace={replaceSheet} />
        </div>
      </Drawer>
    </>
  )
}
