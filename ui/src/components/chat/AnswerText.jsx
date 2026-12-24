import { Fragment, useMemo } from 'react'
import { Figure, dotDigits } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { inline, parseMarkdown } from '../../lib/markdown.js'
import { plainDirection } from '../../lib/bidi.js'

// An answer's words. They are the model's, so they are drawn as text and nothing else.
// `figures` are the money amounts in `text`, found by the server; null while the answer is
// still arriving or when it was cut off. With amounts hidden every digit is a dot.
export default function AnswerText({ text, figures }) {
  const { hidden } = usePrivacy()
  const shown = hidden ? dotDigits : plain => plain
  const found = figures ?? []
  // Read from the answer as it came, so a numbered list stays one when its digits are dots.
  const blocks = useMemo(() => parseMarkdown(text), [text])
  const unfound = found.filter(f => !f.found)

  const words = (from, to) => shown(plainDirection(text.slice(from, to)))

  // One run of text, its figures set apart.
  function run(from, to) {
    const parts = []
    let at = from
    for (const figure of found) {
      const start = Math.max(figure.start, at)
      const end = Math.min(figure.end, to)
      if (start >= end) continue
      if (start > at) parts.push(<Fragment key={at}>{words(at, start)}</Fragment>)
      const amount = <bdi dir="ltr" className="num"><Figure text={words(start, end)} /></bdi>
      parts.push(figure.found
        ? <Fragment key={start}>{amount}</Fragment>
        : (
          <span key={start} data-unfound className="underline decoration-dotted decoration-2 underline-offset-4">
            {amount}
            <span className="sr-only"> (not found in your transactions)</span>
          </span>
        ))
      at = end
    }
    if (to > at) parts.push(<Fragment key={at}>{words(at, to)}</Fragment>)
    return parts
  }

  const rich = (from, to) => inline(text, from, to).map(piece => (piece.bold
    ? <strong key={piece.from} className="font-semibold">{run(piece.from, piece.to)}</strong>
    : <Fragment key={piece.from}>{run(piece.from, piece.to)}</Fragment>))

  const lines = spans => spans.map(([from, to], i) => (
    <Fragment key={from}>{i > 0 && <br />}{rich(from, to)}</Fragment>
  ))

  return (
    <div className="space-y-3 [overflow-wrap:anywhere]">
      {blocks.map((block, i) => {
        if (block.kind === 'paragraph') return <p key={i} dir="auto">{lines(block.spans)}</p>
        if (block.kind === 'list') {
          const List = block.ordered ? 'ol' : 'ul'
          return (
            <List key={i} start={block.ordered && !hidden ? block.start : undefined} className={`space-y-1 pl-6 ${block.ordered ? 'list-decimal' : 'list-disc'}`}>
              {block.items.map((item, n) => (
                <li key={n} dir="auto" className={item.depth ? 'ml-5' : undefined}>{lines(item.spans)}</li>
              ))}
            </List>
          )
        }
        const align = n => (block.right[n] ? 'text-right' : 'text-left')
        return (
          // Positioned, so the hidden words in its cells cannot widen the page.
          <div key={i} className="relative overflow-x-auto">
            <table className="w-full border-collapse text-[0.9375rem] [overflow-wrap:normal]">
              <thead>
                <tr>
                  {block.head.map(([from, to], n) => (
                    <th key={n} scope="col" dir="auto" className={`border-b border-rule py-2 pr-4 font-medium text-muted last:pr-0 ${align(n)}`}>{rich(from, to)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map(([from, to], n) => (
                      <td key={n} dir="auto" className={`border-b border-rule py-2 pr-4 align-top last:pr-0 ${align(n)}`}>{rich(from, to)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      })}
      {unfound.length > 0 && (
        <p className="text-sm text-muted">
          Not found in your transactions:{' '}
          {unfound.map((f, i) => (
            <Fragment key={f.start}>
              {i > 0 && ', '}
              <bdi dir="ltr" className="num"><Figure text={words(f.start, f.end)} /></bdi>
            </Fragment>
          ))}
        </p>
      )}
    </div>
  )
}
