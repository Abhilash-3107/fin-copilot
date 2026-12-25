import { memo, useEffect, useState } from 'react'
import { dotDigits } from '../Amount.jsx'
import { useChat } from '../../contexts/ChatContext.jsx'
import { useDevMode } from '../../contexts/DevModeContext.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'
import { count } from '../../lib/plural.js'
import { cx } from '../ui/cx.js'

// Developer mode only: what an answer used, as the server recorded it. Everything in it that
// came from the ledger or a model is drawn as text.

const number = n => n.toLocaleString('en-US')
const seconds = s => (s < 0.01 ? 'under 0.01 s' : `${s.toFixed(s < 0.1 ? 2 : 1)} s`)
const sum = values => values.reduce((a, b) => a + b, 0)
const calls = trace => trace.steps.filter(s => s.kind === 'model')

// The parts of an input, darkest first, in the order they are sent.
const PARTS = [
  ['instructions', 'Instructions', 'opacity-100'],
  ['tools', 'Tool descriptions', 'opacity-70'],
  ['earlier', 'Earlier conversation', 'opacity-50'],
  ['question', 'This question', 'opacity-35'],
  ['results', 'Tool results', 'opacity-25'],
]
const ENDED = {
  answered: 'Answered.', empty: 'Replied with nothing.', tools: 'Asked for tools.', timeout: 'Timed out.', stopped: 'Stopped.', failed: 'Failed.',
}
const ROLES = { system: 'System', user: 'User', assistant: 'Assistant', tool: 'Tool result' }

// What the calls used, in one line. A count the provider did not give stays unknown. An
// answer's share is given only when each of its calls reported one; the conversation's
// (`total`) is that of the calls that did, and says so.
export function summary(made, { total = false } = {}) {
  const told = made.filter(c => c.input != null)
  const input = sum(told.map(c => c.input))
  const counted = told.filter(c => c.cached != null)
  const of = sum(counted.map(c => c.input))
  const every = counted.length === told.length
  const share = of > 0 && (every || total)
    ? `${Math.floor((sum(counted.map(c => c.cached)) / of) * 100)}% cached${every ? '' : ', not reported for every call'}`
    : 'cached not reported'
  const written = made.filter(c => c.output != null)
  const silent = made.length - told.length
  return [
    told.length ? `Input ${number(input)} tokens, ${share}.` : 'Input tokens not reported.',
    written.length ? `Output ${number(sum(written.map(c => c.output)))}.` : 'Output not reported.',
    `${count(made.length, 'model call')}, ${seconds(sum(made.map(c => c.seconds)))}.`,
    told.length > 0 && silent > 0 && `${count(silent, 'call')} reported no tokens.`,
  ].filter(Boolean).join(' ')
}

// The conversation's totals so far, above it.
export function ConversationTrace({ messages, threadKey, className, column }) {
  const devMode = useDevMode()
  const { reload } = useChat()
  // Switched on with the conversation already here: it is read again, with its records.
  useEffect(() => { if (devMode) reload?.(threadKey) }, [devMode]) // eslint-disable-line react-hooks/exhaustive-deps
  const answers = messages.filter(m => m.role === 'assistant')
  const traces = answers.map(m => m.trace).filter(Boolean)
  if (!devMode || !traces.length) return null
  const words = summary(traces.flatMap(calls), { total: true })
  return (
    <div data-print-hide className={cx('shrink-0 pb-2', className)}>
      <p className={cx('border-b border-rule pb-2 text-sm text-muted', column)}>
        This conversation: {words[0].toLowerCase() + words.slice(1)}
        {traces.length < answers.length && ` Recorded for ${traces.length} of ${count(answers.length, 'answer')}.`}
      </p>
    </div>
  )
}

// A folded part. Its body is made once it has been opened: a long conversation holds many.
function Fold({ line, lineClass, children, ...rest }) {
  const [opened, setOpened] = useState(false)
  return (
    <details {...rest} onToggle={event => { if (event.currentTarget.open) setOpened(true) }}>
      <summary className={cx('cursor-pointer rounded-control py-0.5 pointer-coarse:min-h-11 pointer-coarse:content-center', lineClass)}>
        {line}
      </summary>
      {opened && children()}
    </details>
  )
}

function Box({ label, children }) {
  return (
    // Reached by keyboard, so that a long one can be scrolled.
    <pre
      role="group"
      aria-label={label}
      tabIndex={0}
      className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-control bg-raised px-2.5 py-1.5 font-sans [overflow-wrap:anywhere]"
    >
      {children}
    </pre>
  )
}

function Context({ window, last }) {
  const estimated = sum(Object.values(last.parts))
  const used = last.input ?? estimated
  const share = window ? (used / window) * 100 : null
  const made = PARTS.filter(([key]) => last.parts[key] > 0)
  const whole = Math.max(window ?? 0, estimated)
  return (
    <section>
      <h4 className="font-medium text-ink">Context</h4>
      <p>
        {last.input == null
          ? `The last call was about ${number(used)} tokens, as estimated here${window ? `, of ${number(window)}` : ''}.`
          : window
            ? `${number(used)} of ${number(window)} tokens (${share < 1 ? 'under 1' : Math.round(share)}%) in the last call.`
            : `${number(used)} tokens in the last call.`}
      </p>
      <div aria-hidden="true" className="mt-1.5 flex h-2 overflow-hidden rounded-full bg-rule">
        {made.map(([key, , shade]) => (
          <span key={key} className={cx('bg-ink', shade)} style={{ width: `${(last.parts[key] / whole) * 100}%` }} />
        ))}
      </div>
      <ul aria-label="What the input was made of, estimated" className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5">
        {made.map(([key, name, shade]) => (
          <li key={key} className="flex items-center gap-1.5">
            <span aria-hidden="true" className={cx('size-2 shrink-0 rounded-sm bg-ink', shade)} />
            {name} about {number(last.parts[key])}
          </li>
        ))}
      </ul>
    </section>
  )
}

function ModelCall({ step, n }) {
  const used = step.input == null && step.output == null
    ? 'tokens not reported'
    : [
      step.input != null && `input ${number(step.input)}`,
      step.input != null && (step.cached == null ? 'cached not reported' : `cached ${number(step.cached)}`),
      step.output != null && `output ${number(step.output)}`,
      step.reasoning != null && `reasoning ${number(step.reasoning)}`,
    ].filter(Boolean).join(', ')
  return (
    <p>
      <span className="text-ink">Model call {n}</span>: {used}, {seconds(step.seconds)}
      {step.first_s != null && `, first piece after ${seconds(step.first_s)}`}. {ENDED[step.ended]}
    </p>
  )
}

function ToolRun({ step, show }) {
  const name = show(step.name)
  const sent = typeof step.arguments === 'string' ? step.arguments : JSON.stringify(step.arguments)
  return (
    <div>
      <p>
        <span className="text-ink [overflow-wrap:anywhere]">{name}</span>: {step.ran
          ? `${seconds(step.seconds)}${step.rows != null ? `, ${count(step.rows, 'row')}` : ''}.`
          : 'not run.'}
      </p>
      <Box label={`Arguments of ${name}`}>{show(sent)}</Box>
      {step.error && (
        <p className={cx('mt-1 [overflow-wrap:anywhere]', step.ran && 'text-negative')}>
          {step.ran && 'Did not work: '}{show(step.error)}
        </p>
      )}
    </div>
  )
}

function Sent({ sent, amountsKept, grammar, show }) {
  return (
    <>
      <p className="mt-1">The messages of the last call, as they were sent.</p>
      {amountsKept && <p>Amounts were hidden from this model: names such as AMOUNT_1 are what it was sent. What you typed was sent as you typed it.</p>}
      {grammar && <p>This model has no tool calls of its own. The tools are described in the system message, and its replies are held to a format that lists your category names.</p>}
      {sent.tools.length > 0 && <p>{count(sent.tools.length, 'tool')} described: {sent.tools.join(', ')}.</p>}
      <ol className="mt-2 space-y-2">
        {sent.messages.map((message, i) => {
          const role = ROLES[message.role] + (message.tool ? `, ${show(message.tool)}` : '')
          return (
            <li key={i}>
              <p className="text-ink [overflow-wrap:anywhere]">{role}</p>
              <Box label={`Message ${i + 1}, ${role.toLowerCase()}`}>
                {[
                  message.content && show(message.content),
                  ...(message.calls ?? []).map(c => show(`${c.name} ${typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments)}`)),
                ].filter(Boolean).join('\n')}
              </Box>
            </li>
          )
        })}
      </ol>
    </>
  )
}

function Body({ trace, made, show }) {
  let n = 0
  return (
    <div className="mt-2 space-y-4 border-l border-rule pl-3">
      <Context window={trace.window} last={made.at(-1)} />
      <section>
        <h4 className="font-medium text-ink">Steps</h4>
        {trace.hidden && trace.steps.some(s => s.kind === 'tool') && (
          <p>Arguments are shown with your real amounts. The model wrote names such as AMOUNT_1.</p>
        )}
        <ol aria-label="Steps" className="mt-1 space-y-2">
          {trace.steps.map((step, i) => (
            <li key={i}>
              {step.kind === 'model' ? <ModelCall step={step} n={++n} /> : <ToolRun step={step} show={show} />}
            </li>
          ))}
        </ol>
      </section>
      <Fold line="What was sent" lineClass="w-fit font-medium text-ink">
        {() => <Sent sent={trace.sent} amountsKept={trace.hidden} grammar={trace.grammar} show={show} />}
      </Fold>
    </div>
  )
}

function AnswerTrace({ trace }) {
  const devMode = useDevMode()
  const { hidden } = usePrivacy()
  if (!devMode || !trace) return null
  const made = calls(trace)
  if (!made.length) return null
  const show = text => {
    const plain = plainDirection(text)
    return hidden ? dotDigits(plain) : plain
  }
  return (
    <Fold
      data-print-hide
      className="mt-2 text-sm text-muted"
      line={<><span className="sr-only">What this answer used: </span>{summary(made)}</>}
    >
      {() => <Body trace={trace} made={made} show={show} />}
    </Fold>
  )
}

export default memo(AnswerTrace)
