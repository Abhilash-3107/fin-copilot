import { RotateCcw } from 'lucide-react'
import { Button, IconButton } from '../ui'
import { dotDigits } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'
import { cx } from '../ui/cx.js'
import CopyButton from './CopyButton.jsx'
import { answerText } from './copy.js'
import AnswerText from './AnswerText.jsx'
import ChangeLines, { QuestionLine } from './AskedChange.jsx'
import ResultBlock from './ResultBlock.jsx'
import Steps from './Steps.jsx'

// `latest`: the answer the conversation ends on, with nothing being written after it.
// `onRetry` asks its question again.
export default function Message({ message, card, questions, names, latest, onRetry }) {
  const { hidden } = usePrivacy()
  if (message.role === 'user') {
    const text = plainDirection(message.text)
    return (
      <div data-asked className="max-w-[85%] self-end rounded-[1.125rem] bg-raised px-4 py-2.5 [overflow-wrap:anywhere]">
        <span className="sr-only">You asked: </span>
        <p dir="auto" className="whitespace-pre-wrap">{hidden ? dotDigits(text) : text}</p>
      </div>
    )
  }
  // An answer that asked for a change stays, as the server keeps it.
  const again = latest && onRetry && !message.blocks?.some(b => b.kind === 'change')
  return (
    <div className="group">
      <span className="sr-only">Answer: </span>
      <Steps steps={message.steps ?? []} />
      {message.text && <AnswerText text={message.text} figures={message.figures} live={Boolean(message.stopped)} />}
      {message.blocks?.filter(block => block.kind !== 'change' && block.kind !== 'questions').map((block, i) => <ResultBlock key={i} block={block} />)}
      {message.blocks?.some(block => block.kind === 'change') && (
        <ChangeLines blocks={message.blocks.filter(block => block.kind === 'change')} card={card} />
      )}
      {message.blocks?.filter(block => block.kind === 'questions').map(block => (
        <QuestionLine key={block.id} block={block} name={names.get(block.id)} read={questions.get(block.id)} card={card} />
      ))}
      {message.stopped && (
        <div className="mt-3.5 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted">
          <p>{message.stopped}</p>
          {again && <Button size="sm" onClick={onRetry}>Try again</Button>}
        </div>
      )}
      {message.text && (
        <div
          data-actions
          data-print-hide
          className={cx(
            'mt-1.5 flex min-h-9 items-center gap-0.5 transition-opacity duration-base pointer-coarse:min-h-11 pointer-coarse:opacity-100',
            '-ml-2',
            !latest && 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
          )}
        >
          <CopyButton label="Copy answer" text={() => answerText(message, hidden)} />
          {again && !message.stopped && <IconButton size="sm" icon={RotateCcw} label="Try again" onClick={onRetry} />}
        </div>
      )}
    </div>
  )
}
