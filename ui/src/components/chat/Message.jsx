import { dotDigits } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { plainDirection } from '../../lib/bidi.js'
import AnswerText from './AnswerText.jsx'
import AnswerTrace from './AnswerTrace.jsx'
import ChangeBlock from './AskedChange.jsx'
import ResultBlock from './ResultBlock.jsx'
import Steps from './Steps.jsx'

export default function Message({ message, threadKey, pane }) {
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
  return (
    <div>
      <span className="sr-only">Answer: </span>
      <Steps steps={message.steps ?? []} />
      {message.text && <AnswerText text={message.text} figures={message.figures} live={Boolean(message.stopped)} />}
      {message.blocks?.map((block, i) => (block.kind === 'change'
        ? <ChangeBlock key={block.id} block={block} threadKey={threadKey} pane={pane} />
        : <ResultBlock key={i} block={block} />))}
      {message.stopped && <p className="mt-2 text-sm text-muted">{message.stopped}</p>}
      <AnswerTrace trace={message.trace} />
    </div>
  )
}
