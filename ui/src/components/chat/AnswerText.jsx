import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { dotDigits } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { blocksOf, figuresIn, settle } from '../../lib/markdown.js'
import { plainDirection } from '../../lib/bidi.js'
import { cx } from '../ui/cx.js'
import CopyButton from './CopyButton.jsx'

// An answer's words. They are the model's, so no HTML and no picture is ever made of them,
// and a link opens only a page of the app or, in a new tab, an http address. `figures` are
// the money amounts in `text`, found by the server; null while the answer is still arriving
// or when it was cut off. `live` is a text that may stop half way. With amounts hidden
// every digit is a dot.

// Written from the right: its numbers and bullets go on that side.
const RTL = /^[^\p{L}]*[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u
const WEB = /^https?:\/\//i
const inApp = url => url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\')
const NUMBER = /^\s*[+\-−]?\s*(?:[₹$€£]|Rs\.?\s?|INR\s?)?\s*[\d•][\d•,.]*\s*%?\s*$/

const visit = (node, change) => {
  node.children?.forEach((child, i) => {
    const next = change(child, node)
    if (next) node.children[i] = next
    visit(node.children[i], change)
  })
}
const words = node => node.value ?? (node.children ?? []).map(words).join('')

// Before the text becomes elements: what may not be drawn stays as the characters it is,
// and a column of numbers is lined up on the right.
function remarkSafe({ source, hidden }) {
  const written = node => ({ type: 'text', value: source.slice(node.position.start.offset, node.position.end.offset), position: node.position })
  return tree => {
    visit(tree, node => {
      if (node.type === 'image' || node.type === 'imageReference') return written(node)
      if (node.type === 'link') {
        const { url } = node
        // A hidden amount could be carried in an address, which hovering would show.
        const kept = inApp(url) || (WEB.test(url) && !(hidden && /\d/.test(url)))
        if (!kept) return written(node)
      }
      if (node.type === 'table') {
        const body = node.children.slice(1)
        node.align = node.children[0].children.map((_, i) => node.align?.[i]
          ?? (i > 0 && body.length > 0 && body.every(row => NUMBER.test(words(row.children[i] ?? { value: '' }))) ? 'right' : null))
      }
      return null
    })
  }
}

// One run of text: hidden, without direction marks, and its unfound figures set apart.
function runs(node, { source, offset, figures, hidden }) {
  const show = value => (hidden ? dotDigits(plainDirection(value)) : plainDirection(value))
  const start = node.position?.start.offset
  const found = start == null || !figures.length ? []
    : figuresIn(node.value, start + offset, node.position.end.offset + offset, source.text, figures)
  const out = []
  let at = 0
  for (const figure of found) {
    if (figure.from < at) continue
    if (figure.from > at) out.push({ type: 'text', value: show(node.value.slice(at, figure.from)) })
    const amount = { type: 'element', tagName: 'bdi', properties: { dir: 'ltr', className: ['num'] }, children: [{ type: 'text', value: show(node.value.slice(figure.from, figure.to)) }] }
    out.push(figure.found ? amount : {
      type: 'element',
      tagName: 'span',
      properties: { dataUnfound: true, className: ['underline', 'decoration-dotted', 'decoration-2', 'underline-offset-4'] },
      children: [amount, { type: 'element', tagName: 'span', properties: { className: ['sr-only'] }, children: [{ type: 'text', value: ' (not found in your transactions)' }] }],
    })
    at = figure.to
  }
  if (at < node.value.length) out.push({ type: 'text', value: show(node.value.slice(at)) })
  return out
}

function rehypeAnswer(options) {
  const walk = node => {
    if (!node.children) return
    node.children = node.children.flatMap(child => {
      if (child.type === 'text' || child.type === 'raw') return runs({ ...child, type: 'text' }, options)
      if ((child.tagName === 'ul' || child.tagName === 'ol') && RTL.test(words(child))) child.properties.dir = 'rtl'
      walk(child)
      if (child.tagName === 'ol' && options.hidden) delete child.properties.start
      // Where a link leads is said beside it when its words do not say.
      const url = child.tagName === 'a' ? String(child.properties.href ?? '') : ''
      if (WEB.test(url)) {
        let host = ''
        try { host = new URL(url).host } catch { /* drawn as it was written */ }
        if (host && !words(child).includes(host)) {
          const where = { type: 'element', tagName: 'span', properties: { className: ['text-muted'] }, children: [{ type: 'text', value: ` (${options.hidden ? dotDigits(host) : host})` }] }
          return [child, where]
        }
      }
      return [child]
    })
  }
  return walk
}

function Anchor({ href = '', children }) {
  if (WEB.test(href)) return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
  if (inApp(href)) return <Link to={href}>{children}</Link>
  return <span>{children}</span>
}

function Code({ node, children }) {
  const code = node.children[0]
  const language = /language-(\S+)/.exec(code?.properties?.className?.join(' ') ?? '')?.[1]
  const label = language ?? 'Code'
  const { hidden } = usePrivacy()
  return (
    <div className="md-code">
      <div>
        <span>{hidden ? dotDigits(label) : label}</span>
        <CopyButton label="Copy code" text={() => words(code).replace(/\n$/, '')} />
      </div>
      {/* Reached by keyboard, so that a long line can be scrolled. */}
      <pre tabIndex={0} role="group" aria-label={hidden ? dotDigits(label) : label}>{children}</pre>
    </div>
  )
}

// A table with no room scrolls inside itself; one with many columns holds its first in place.
function Table({ node, children }) {
  const head = node.children.find(c => c.tagName === 'thead')?.children.find(c => c.tagName === 'tr')
  const wide = (head?.children.filter(c => c.type === 'element').length ?? 0) > 5
  const box = useRef(null)
  const [over, setOver] = useState(false)
  const [moved, setMoved] = useState(false)
  // There is more of it past the right edge.
  const [more, setMore] = useState(false)
  const seeMore = el => setMore(el.scrollWidth - el.clientWidth - el.scrollLeft > 2)
  useEffect(() => {
    const el = box.current
    if (typeof ResizeObserver === 'undefined') return undefined
    const look = () => { setOver(el.scrollWidth > el.clientWidth + 1); seeMore(el) }
    const observer = new ResizeObserver(look)
    observer.observe(el)
    observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [])
  return (
    // Positioned, so the hidden words in its cells cannot widen the page.
    <div
      ref={box}
      {...(over && { tabIndex: 0, role: 'region', 'aria-label': 'Table, scrolls sideways' })}
      onScroll={event => { setMoved(event.currentTarget.scrollLeft > 2); seeMore(event.currentTarget) }}
      className={cx('md-table relative overflow-x-auto', wide && 'wide', moved && 'moved', more && 'more')}
    >
      <table>
        {children}
      </table>
    </div>
  )
}

const cell = Tag => function Cell({ style, children }) {
  return <Tag {...(Tag === 'th' && { scope: 'col' })} dir="auto" className={style?.textAlign === 'right' ? 'r' : undefined}>{children}</Tag>
}
const dirAuto = Tag => function Block({ node: _node, ...props }) { return <Tag dir="auto" {...props} /> }

const COMPONENTS = {
  a: Anchor, pre: Code, table: Table, th: cell('th'), td: cell('td'),
  p: dirAuto('p'), li: dirAuto('li'), h1: dirAuto('h2'), h2: dirAuto('h2'), h3: dirAuto('h3'),
  h4: dirAuto('h4'), h5: dirAuto('h4'), h6: dirAuto('h4'),
}

const same = (a, b) => a.source === b.source && a.offset === b.offset && a.hidden === b.hidden && a.marks === b.marks

// A finished block is drawn once.
export const Block = memo(function Block({ source, offset, figures, text, hidden }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, [remarkSafe, { source, hidden }]]}
      rehypePlugins={[[rehypeAnswer, { source: { text }, offset, figures, hidden }]]}
      components={COMPONENTS}
      urlTransform={url => url}
    >
      {source}
    </ReactMarkdown>
  )
}, same)

export default function AnswerText({ text, figures, live = false }) {
  const { hidden } = usePrivacy()
  const shown = live ? settle(text) : text
  const blocks = useMemo(() => blocksOf(shown), [shown])
  const unfound = (figures ?? []).filter(f => !f.found)
  const words = (from, to) => {
    const plain = plainDirection(text.slice(from, to))
    return hidden ? dotDigits(plain) : plain
  }

  return (
    <div className="md">
      {blocks.map(({ source, offset }) => {
        const within = (figures ?? []).filter(f => f.start >= offset && f.end <= offset + source.length)
        return (
          <Block
            key={offset}
            source={source}
            offset={offset}
            text={shown}
            figures={within}
            marks={within.map(f => `${f.start}-${f.end}-${f.found}`).join()}
            hidden={hidden}
          />
        )
      })}
      {unfound.length > 0 && (
        <p className="text-sm text-muted">
          Not found in your transactions:{' '}
          {unfound.map((f, i) => (
            <Fragment key={f.start}>
              {i > 0 && ', '}
              <bdi dir="ltr" className="num">{words(f.start, f.end)}</bdi>
            </Fragment>
          ))}
        </p>
      )}
    </div>
  )
}
