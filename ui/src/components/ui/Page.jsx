import { useEffect } from 'react'
import { cx } from './cx.js'
import AskButton from '../chat/AskButton.jsx'
import { useChat } from '../../contexts/ChatContext.jsx'

/**
 * Page: the container a screen's content sits in. Every screen has the same one
 * (COLUMN: centred, 1160px with its gutters, so 1080px of content on a wide screen), so
 * every block of every page shares its left and right edges. A page has no width of its
 * own. A block that needs a reading width (Check's card) narrows itself and stays on the
 * left edge. It is not the <main> landmark: the app shell owns that. A narrow window keeps
 * room under the page, so its last control can be scrolled clear of a toast.
 *
 * PageHeader: the screen's one h1, a subtitle, and the actions on the right. The title row
 * is 44px, the height of a button, and starts at the top of the page: there is no bar above
 * it. It also names the browser tab "<title> - Finance Copilot" while it is on screen,
 * so a screen reader hears the page change and the history reads sensibly.
 * `documentTitle` names the tab differently when the visible title is a greeting or
 * carries a figure. The tab name goes back when the header leaves. When Ask AI can be used,
 * its button follows the actions.
 */
export const COLUMN = 'mx-auto w-full max-w-[72.5rem] px-4 nav:px-10'

export function Page({ className, children, ...rest }) {
  return (
    <div {...rest} className={cx(COLUMN, 'pt-4 pb-24 nav:py-7', className)}>
      {children}
    </div>
  )
}

export function PageHeader({ title, subtitle, actions, documentTitle, className }) {
  const tab = documentTitle ?? title
  const { offered } = useChat()
  useEffect(() => {
    const before = document.title
    document.title = `${tab} - Finance Copilot`
    return () => { document.title = before }
  }, [tab])

  return (
    <div className={cx('mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-3', className)}>
      <div className="min-w-0">
        <h1 className="flex min-h-11 items-center text-[1.625rem] font-medium leading-tight tracking-[-0.015em] text-ink max-nav:text-[1.3125rem]">{title}</h1>
        {subtitle && <p className="max-w-prose text-base text-muted">{subtitle}</p>}
      </div>
      {(actions || offered) && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 max-sm:max-w-full">
          {actions}
          {/* The bar along the bottom has it on a narrow window. */}
          <div className="contents max-nav:hidden"><AskButton /></div>
        </div>
      )}
    </div>
  )
}
