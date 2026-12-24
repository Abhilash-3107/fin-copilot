import { useEffect } from 'react'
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
  answered: 'Answered.', tools: 'Asked for tools.', timeout: 'Timed out.', stopped: 'Stopped.', failed: 'Failed.',
}
const ROLES = { system: 'System', user: 'User', assistant: 'Assistant', tool: 'Tool result' }

// What the calls used, in one line. A count the provider did not give stays unknown.
export function summary(made) {
  const told = made.filter(c => c.input != null)
  const input = sum(told.map(c => c.input))
  const known = told.length > 0 && input > 0 && told.every(c => c.cached != null)
  const written = made.filter(c => c.output != null)
  const silent = made.length - told.length
  return [
    told.length
      ? `Input ${number(input)} tokens, ${known ? `${Math.floor((sum(told.map(c => c.cached)) / input) * 100)}% cached` : 'cached not reported'}.`
      : 'Input tokens not reported.',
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
  const words = summary(traces.flatMap(calls))
  return (
    <div data-print-hide className={cx('shrink-0 pb-2', className)}>
      <p className={cx('border-b border-rule pb-2 text-sm text-muted', column)}>
        This conversation: {words[0].toLowerCase() + words.slice(1)}
        {traces.length < answers.length && ` Recorded for ${traces.length} of ${count(answers.length, 'answer')}.`}
      </p>
    </div>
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
      <span className="text-ink">Model call {n}</span>: {used}. {seconds(step.seconds)}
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
        <span className="text-ink [overflow-wrap:anywhere]">{name}</span>: {seconds(step.seconds)}
        {step.rows != null && `, ${count(step.rows, 'row')}`}, about {number(step.tokens)} tokens of result.
      </p>
      <Box label={`Arguments of ${name}`}>{show(sent)}</Box>
      {step.error && <p className="mt-1 text-negative [overflow-wrap:anywhere]">Did not work: {show(step.error)}</p>}
    </div>
  )
}

function Sent({ sent, amountsKept, show }) {
  return (
    <details>
      <summary className="w-fit cursor-pointer rounded-control py-0.5 font-medium text-ink pointer-coarse:min-h-11 pointer-coarse:content-center">
        What was sent
      </summary>
      <p className="mt-1">The messages of the last call, as they were sent.</p>
      {amountsKept && <p>Amounts were hidden from this model: names such as AMOUNT_1 are what it was sent.</p>}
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
    </details>
  )
}

export default function AnswerTrace({ trace }) {
  const devMode = useDevMode()
  const { hidden } = usePrivacy()
  if (!devMode || !trace) return null
  const made = calls(trace)
  if (!made.length) return null
  const show = text => {
    const plain = plainDirection(text)
    return hidden ? dotDigits(plain) : plain
  }
  let n = 0
  return (
    <details data-print-hide className="mt-2 text-sm text-muted">
      <summary className="cursor-pointer rounded-control py-0.5 pointer-coarse:min-h-11 pointer-coarse:content-center">
        <span className="sr-only">What this answer used: </span>
        {summary(made)}
      </summary>
      <div className="mt-2 space-y-4 border-l border-rule pl-3">
        <Context window={trace.window} last={made.at(-1)} />
        <section>
          <h4 className="font-medium text-ink">Steps</h4>
          <ol aria-label="Steps" className="mt-1 space-y-2">
            {trace.steps.map((step, i) => (
              <li key={i}>
                {step.kind === 'model' ? <ModelCall step={step} n={++n} /> : <ToolRun step={step} show={show} />}
              </li>
            ))}
          </ol>
        </section>
        <Sent sent={trace.sent} amountsKept={trace.hidden} show={show} />
      </div>
    </details>
  )
}
