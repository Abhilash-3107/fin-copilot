import { useEffect, useRef, useState } from 'react'
import { ChevronRight, X } from 'lucide-react'
import { IconButton } from '../ui'
import { dotDigits } from '../Amount.jsx'
import { useChat } from '../../contexts/ChatContext.jsx'
import { useDevMode } from '../../contexts/DevModeContext.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'
import { count } from '../../lib/plural.js'
import { cx } from '../ui/cx.js'
import { PILL } from './ModelButton.jsx'
import Popover from './Popover.jsx'

// Developer mode only: what the last answer was sent and used, as the server recorded it.
// Everything in it that came from the ledger or a model is drawn as text.

const number = n => n.toLocaleString('en-US')
const short = n => (n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}k`)
const seconds = s => (s < 0.01 ? 'under 0.01 s' : `${s.toFixed(s < 0.1 ? 2 : 1)} s`)
const sum = values => values.reduce((a, b) => a + b, 0)
const calls = trace => trace.steps.filter(s => s.kind === 'model')

// The parts of an input, in the order they are sent.
const PARTS = [
  ['instructions', 'Instructions', 'bg-ink'],
  ['tools', 'Tool descriptions', 'bg-ink/65'],
  ['earlier', 'Earlier in this chat', 'bg-ink/45'],
  ['question', 'This question', 'bg-accent'],
  ['results', 'What was looked up', 'bg-accent-faded'],
]
// How a reply that did not simply end.
const ENDED = { empty: 'Replied with nothing.', timeout: 'Timed out.', stopped: 'Stopped.', failed: 'Failed.' }
const ROLES = { system: 'System', user: 'You', assistant: 'Answer', tool: 'Result' }

// The last answer that was recorded, and the size of its last call.
function lastOf(messages) {
  const trace = messages.findLast(m => m.role === 'assistant' && m.trace && calls(m.trace).length)?.trace
  if (!trace) return null
  const last = calls(trace).at(-1)
  const estimated = sum(Object.values(last.parts))
  return { trace, made: calls(trace), last, estimated, used: last.input ?? estimated }
}

const Unknown = () => <span className="text-muted">not reported</span>
const amount = n => (n == null ? <Unknown /> : number(n))

function Box({ label, mono, children }) {
  return (
    // Reached by keyboard, so that a long one can be scrolled.
    <pre
      role="group"
      aria-label={label}
      tabIndex={0}
      className={cx('mt-1 max-h-36 overflow-auto whitespace-pre-wrap rounded-control bg-raised px-3 py-2 text-[0.8125rem] [overflow-wrap:anywhere]', !mono && 'font-sans')}
    >
      {children}
    </pre>
  )
}

function Sent({ sent, hidden: kept, grammar, show }) {
  return (
    <div className="pb-2">
      {kept && <p className="mt-1">Amounts were hidden from this model: names such as AMOUNT_1 are what it was sent. What you typed was sent as you typed it.</p>}
      {grammar && <p className="mt-1">This model has no tool calls of its own. The tools are described in the system message, and its replies are held to a format that lists your category names.</p>}
      {sent.tools.length > 0 && <p className="mt-1">{count(sent.tools.length, 'tool')} described: {sent.tools.join(', ')}.</p>}
      <ol>
        {sent.messages.map((message, i) => {
          const role = message.tool ? `${ROLES[message.role]} of ${show(message.tool)}` : ROLES[message.role]
          return (
            <li key={i} className="mt-2.5">
              <p className="text-muted [overflow-wrap:anywhere]">{role}</p>
              <Box label={`Message ${i + 1}, ${role[0].toLowerCase()}${role.slice(1)}`} mono={message.role === 'tool'}>
                {[
                  message.content && show(message.content),
                  ...(message.calls ?? []).map(c => show(`${c.name} ${typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments)}`)),
                ].filter(Boolean).join('\n')}
              </Box>
            </li>
          )
        })}
      </ol>
    </div>
  )
}

const CELL = 'border-b border-rule py-1.5 pl-3 align-top first:pl-0'
const NUM = cx(CELL, 'num whitespace-nowrap text-right')

function Steps({ trace, show }) {
  let n = 0
  return (
    <table className="w-full border-collapse [&_tbody_tr:last-child_td]:border-0">
      <thead>
        <tr className="text-muted">
          <th scope="col" className={cx(CELL, 'text-left font-normal')}>Step</th>
          <th scope="col" className={cx(NUM, 'font-normal')}>Input</th>
          <th scope="col" className={cx(NUM, 'font-normal @max-[35rem]:hidden')}>Cached</th>
          <th scope="col" className={cx(NUM, 'font-normal')}>Output</th>
          <th scope="col" className={cx(NUM, 'font-normal')}>Time</th>
        </tr>
      </thead>
      <tbody>
        {trace.steps.map((step, i) => {
          if (step.kind === 'model') {
            const said = [ENDED[step.ended], step.reasoning != null && `Reasoning ${number(step.reasoning)}.`].filter(Boolean).join(' ')
            return (
              <tr key={i}>
                <td className={CELL}>Model call {++n}{said && <span className="block text-[0.8125rem] text-muted">{said}</span>}</td>
                <td className={NUM}>{amount(step.input)}</td>
                <td className={cx(NUM, '@max-[35rem]:hidden')}>{amount(step.cached)}</td>
                <td className={NUM}>{amount(step.output)}</td>
                <td className={NUM}>{seconds(step.seconds)}</td>
              </tr>
            )
          }
          const sent = typeof step.arguments === 'string' ? step.arguments : JSON.stringify(step.arguments)
          return (
            <tr key={i}>
              <td className={cx(CELL, '[overflow-wrap:anywhere]')} colSpan={2}>
                {show(step.name)}
                <span className="block text-[0.8125rem] text-muted">{show(sent)}</span>
                {step.error && (
                  <span className={cx('block text-[0.8125rem]', step.ran ? 'text-negative' : 'text-muted')}>
                    {step.ran && 'Did not work: '}{show(step.error)}
                  </span>
                )}
              </td>
              <td className={cx(CELL, '@max-[35rem]:hidden')} />
              <td className={NUM}>{step.ran ? (step.rows != null && count(step.rows, 'row')) : 'not run'}</td>
              <td className={NUM}>{step.ran && seconds(step.seconds)}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function Panel({ found, asked, show, trigger, onClose }) {
  const [opened, setOpened] = useState(false)
  const { trace, made, last, estimated, used } = found ?? {}
  const share = found && trace.window ? (used / trace.window) * 100 : null
  const parts = found ? PARTS.filter(([key]) => last.parts[key] > 0) : []
  const whole = found ? Math.max(used, estimated) : 0
  const first = found && made.at(-1).first_s != null
    ? sum(trace.steps.slice(0, trace.steps.indexOf(last)).map(s => s.seconds ?? 0)) + last.first_s
    : null
  return (
    <Popover label="Context" trigger={trigger} onClose={onClose} className="inset-x-0 px-4 pb-3 pt-4 text-sm @min-[35rem]:px-5">
      <div className="flex items-start gap-3">
        <div className="mr-auto min-w-0">
          <h2 className="text-base font-medium">Context</h2>
          <p className="num text-muted">
            {!found && (asked
              ? 'Nothing was recorded for this chat. Answers are recorded while developer mode is on.'
              : 'Nothing has been sent in this chat yet.')}
            {found && `${last.input == null ? 'About ' : ''}${number(used)} tokens sent for the last answer${
              last.input == null ? ', as estimated here' : ''}${
              share != null ? `, ${share < 1 ? 'under 1' : Math.round(share)}% of what fits` : ''}`}
          </p>
        </div>
        <IconButton icon={X} label="Close" size="sm" onClick={() => { onClose(); trigger.current?.focus() }} className="-mr-1.5 -mt-1" />
      </div>
      {found && (
        <>
          <div aria-hidden="true" className="mt-3 flex h-3 gap-0.5 overflow-hidden rounded-full">
            {parts.map(([key, , shade]) => (
              <span key={key} className={cx('min-w-[3px]', shade)} style={{ flex: `${last.parts[key] / whole} 0 0` }} />
            ))}
          </div>
          {last.cached > 0 && <div aria-hidden="true" className="mt-1 h-[3px] rounded-full bg-control" style={{ width: `${Math.min(100, (last.cached / used) * 100)}%` }} />}
          <p className="num mt-1 text-muted">
            {last.cached == null ? 'Cached not reported'
              : last.cached === 0 ? 'Nothing was cached'
                : `${Math.floor((last.cached / used) * 100)}% cached: the first ${number(last.cached)} tokens were already known to the model`}
          </p>
          <ul aria-label="What the input is made of, estimated" className="mt-3.5 grid grid-cols-1 gap-x-8 gap-y-1 @min-[35rem]:grid-cols-2">
            {parts.map(([key, name, shade]) => (
              <li key={key} className="flex items-center gap-2">
                <span aria-hidden="true" className={cx('size-2.5 shrink-0 rounded-[3px]', shade)} />
                {name}
                <span className="num ml-auto">{number(last.parts[key])}</span>
              </li>
            ))}
          </ul>
          <h3 className="mb-0.5 mt-4 font-medium">
            Last answer, {seconds(sum(trace.steps.map(s => s.seconds ?? 0)))}
            {first != null && <span className="font-normal text-muted">, first words after {seconds(first)}</span>}
          </h3>
          {trace.hidden && trace.steps.some(s => s.kind === 'tool') && (
            <p className="text-muted">Arguments are shown with your real amounts. The model wrote names such as AMOUNT_1.</p>
          )}
          <Steps trace={trace} show={show} />
          <details className="mt-1.5 border-t border-rule" onToggle={event => { if (event.currentTarget.open) setOpened(true) }}>
            <summary className="flex min-h-10 cursor-pointer list-none items-center gap-1 rounded-control font-medium pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden [[open]>&>svg]:rotate-90">
              <ChevronRight size={16} aria-hidden="true" />
              What was sent
            </summary>
            {opened && <Sent sent={trace.sent} hidden={trace.hidden} grammar={trace.grammar} show={show} />}
          </details>
        </>
      )}
    </Popover>
  )
}

export default function ContextButton({ threadKey, messages }) {
  const devMode = useDevMode()
  const { reload } = useChat()
  const { hidden } = usePrivacy()
  const [open, setOpen] = useState(false)
  const trigger = useRef(null)
  // Switched on with the conversation already here: it is read again, with its records.
  useEffect(() => { if (devMode) reload?.(threadKey) }, [devMode]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!devMode) return null
  const found = lastOf(messages)
  const show = text => {
    const plain = plainDirection(text)
    return hidden ? dotDigits(plain) : plain
  }
  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-print-hide
        aria-label={found ? `Context: ${number(found.used)} tokens` : 'Context'}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Context"
        onClick={() => setOpen(!open)}
        className={cx(PILL, 'num mr-1')}
      >
        {found ? short(found.used) : 'Context'}
      </button>
      {open && (
        <Panel found={found} asked={messages.length > 0} show={show} trigger={trigger} onClose={() => setOpen(false)} />
      )}
    </>
  )
}
