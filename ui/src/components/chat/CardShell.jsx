import { useEffect, useRef } from 'react'
import { Minus, X } from 'lucide-react'
import { Button, IconButton } from '../ui'
import { cx } from '../ui/cx.js'

/**
 * The card above the message box: Solon's requests and questions, joined to the box they sit on.
 * Folded it is one line (`summary`). `onClose` is given once nothing in it waits, and then takes
 * the place of minimising. `away` keeps it mounted and out of sight. `detached` is for where no
 * message box is under it. Escape folds or closes it.
 */
export default function CardShell({
  name, title, titleRef, pager, tools, summary, folded, onFold, onClose, away = false, detached = false, foot, rootRef, children,
}) {
  const review = useRef(null)
  // Folded by the person here, the keyboard goes with it; opened, to the title.
  const moved = useRef(false)
  useEffect(() => {
    if (!moved.current) return
    moved.current = false
    const to = folded ? review.current : titleRef.current
    to?.focus({ preventScroll: true })
  }, [folded]) // eslint-disable-line react-hooks/exhaustive-deps
  const fold = value => {
    moved.current = true
    onFold(value)
  }

  function onKeyDown(event) {
    // A list that is open inside the card takes its own Escape.
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
    // The side panel under it stays open.
    event.stopPropagation()
    if (onClose) onClose()
    else if (!folded) fold(true)
  }

  return (
    <section
      ref={rootRef}
      aria-label={name}
      data-answer-card
      data-folded={folded && !onClose ? true : undefined}
      hidden={away}
      onKeyDown={onKeyDown}
      className={away ? undefined : cx(
        'flex min-h-0 flex-col overflow-hidden border border-control bg-surface text-left transition-colors duration-base',
        detached ? 'mb-2 rounded-[1.25rem]' : 'rounded-t-[1.25rem] border-b-0',
      )}
    >
      {folded && !onClose && (
        <div className="flex min-h-12 items-center gap-3 py-2 pl-5 pr-3">
          <p className="mr-auto min-w-0 text-sm text-ink [overflow-wrap:anywhere]"><bdi>{summary}</bdi></p>
          <Button ref={review} size="sm" onClick={() => fold(false)}>Review</Button>
        </div>
      )}
      <div hidden={folded && !onClose} className={folded && !onClose ? undefined : 'flex min-h-0 flex-col'}>
        {/* In a narrow column the pager has a line of its own, so the title keeps the width. */}
        <div className="@container shrink-0 pb-1 pl-5 pr-3 pt-2.5 [@media(max-height:40rem)]:pb-0 [@media(max-height:40rem)]:pt-1">
          <div className={cx('flex items-start gap-2', pager && '@max-md:flex-col-reverse @max-md:items-stretch @max-md:gap-0 [@media(max-height:35rem)]:flex-row! [@media(max-height:35rem)]:items-start!')}>
            <div className="mr-auto min-w-0 py-1">
              <h2 ref={titleRef} tabIndex={-1} data-card-title className="rounded-control text-[0.9375rem] font-medium text-ink [overflow-wrap:anywhere]">
                <bdi>{title}</bdi>
              </h2>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {pager}
              {tools}
              <span className="ml-auto flex">
                {onClose
                  ? <IconButton size="sm" icon={X} label="Close" onClick={onClose} />
                  : <IconButton size="sm" icon={Minus} label="Minimise" onClick={() => fold(true)} />}
              </span>
            </div>
          </div>
        </div>
        {children}
        {foot}
      </div>
    </section>
  )
}
