import { memo, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { Button } from '../ui'
import { dotDigits } from '../Amount.jsx'
import { cx } from '../ui/cx.js'
import { useChat } from '../../contexts/ChatContext.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import AnswerText from './AnswerText.jsx'
import Steps from './Steps.jsx'
import { usePaced } from './usePaced.js'

const SLOW_MS = 20000

// Nothing new for a while: said once, under the dot.
function useSlow(running, progress) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    setSlow(false)
    if (!running) return undefined
    const timer = setTimeout(() => setSlow(true), SLOW_MS)
    return () => clearTimeout(timer)
  }, [running, progress])
  return slow
}

// The answer being written, or what became of it. Its words come straight from the store,
// so that a piece of one redraws this and nothing else. `said` is what the kept answer above
// already says of it; `onGrow` hears that it got longer.
function Turn({ threadKey, turn, said, under, onRetry, onGrow }) {
  const { hidden } = usePrivacy()
  const { subscribe, textOf, noteShown } = useChat()
  const whole = useSyncExternalStore(subscribe, () => textOf(threadKey))
  const text = usePaced(whole, turn.ending)
  // How much of it is on the screen: Stop keeps that, and the kept answer waits for the rest.
  useLayoutEffect(() => { noteShown(threadKey, text.length) }, [noteShown, threadKey, text])
  useLayoutEffect(() => () => noteShown(threadKey, null), [noteShown, threadKey])
  const current = turn.steps.findLast(s => s.state === 'started')
  const done = turn.steps.filter(s => s !== current).map(s => ({ label: s.label, failed: s.state === 'failed' }))
  const slow = useSlow(turn.running && !text, turn.steps.map(s => `${s.id}${s.state}`).join())
  useLayoutEffect(() => { onGrow() }, [text, slow, onGrow])
  const label = current ? current.label : 'Thinking'
  return (
    // Only a note, under the answer it speaks of: that one's row of buttons is room enough.
    <div className={under && !turn.running && !text && !done.length ? '-mt-6' : undefined}>
      <Steps steps={done} />
      {text && <AnswerText text={text} figures={null} live />}
      {turn.running && (current || !text) && (
        <div className={text ? 'mt-3' : undefined}>
          <p className="flex min-h-7 items-center gap-2.5 text-muted">
            <span aria-hidden="true" className="mx-0.5 size-2 shrink-0 rounded-full bg-accent motion-safe:animate-pulse" />
            <span>{hidden ? dotDigits(label) : label}</span>
          </p>
          {slow && <p className="pl-[1.375rem] text-sm text-muted">This is taking longer than usual. You can wait, or stop and ask again.</p>}
        </div>
      )}
      {turn.error && (turn.error !== said || turn.canRetry) && (
        <div role="alert" className={cx('flex flex-wrap items-center gap-x-4 gap-y-2', (done.length > 0 || text) && 'mt-3')}>
          {turn.error !== said && <p className="text-ink [overflow-wrap:anywhere]">{hidden ? dotDigits(turn.error) : turn.error}</p>}
          {turn.canRetry && onRetry && <Button size="sm" onClick={onRetry}>Try again</Button>}
        </div>
      )}
    </div>
  )
}

export default memo(Turn)
