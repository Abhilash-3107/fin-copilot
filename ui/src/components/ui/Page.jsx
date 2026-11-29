import { useEffect } from 'react'
import { cx } from './cx.js'

/**
 * Page: the container a screen's content sits in (padding, a readable maximum
 * width, centred). width: 'default' (about 1150px), 'narrow' (about 770px, for
 * forms and settings) or 'full'. It is not the <main> landmark: the app shell owns that.
 *
 * PageHeader: the screen's one h1, a subtitle, and the actions on the right.
 * It also names the browser tab "<title> - Finance Copilot" while it is on screen,
 * so a screen reader hears the page change and the history reads sensibly.
 * `documentTitle` names the tab differently when the visible title is a greeting or
 * carries a figure. The tab name goes back when the header leaves.
 */
const WIDTH = { default: 'max-w-6xl', narrow: 'max-w-3xl', full: '' }

export function Page({ width = 'default', className, children, ...rest }) {
  return (
    <div {...rest} className={cx('mx-auto w-full px-4 py-6 sm:px-8', WIDTH[width], className)}>
      {children}
    </div>
  )
}

export function PageHeader({ title, subtitle, actions, documentTitle, className }) {
  const tab = documentTitle ?? title
  useEffect(() => {
    const before = document.title
    document.title = `${tab} - Finance Copilot`
    return () => { document.title = before }
  }, [tab])

  return (
    <div className={cx('mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-3', className)}>
      <div className="min-w-0">
        <h1 className="text-2xl font-medium tracking-tight text-ink">{title}</h1>
        {subtitle && <p className="mt-1 max-w-prose text-sm text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2 max-sm:w-full">{actions}</div>}
    </div>
  )
}
