import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { dotDigits } from '../Amount.jsx'
import { usePrivacy } from '../../contexts/PrivacyContext.jsx'
import { blocksOf, figuresIn, settle } from '../../lib/markdown.js'
import { plainDirection } from '../../lib/bidi.js'
import { cx } from '../ui/cx.js'
import CopyButton from './CopyButton.jsx'

// An answer's words. They are the model's, so no HTML and no picture is ever made of them,
// and nothing in them is to be clicked: a payee's text can steer a model, an address can
// carry data away, and a link's name can lie about where it leads. A link is its words and
// the whole address, as text. `figures` are the money amounts in `text`, found by the server;
// null while the answer is still arriving or when it was cut off. `live` is a text that may
// stop half way. With amounts hidden every digit is a dot.

// Written from the right: its numbers and bullets go on that side.
const RTL = /^[^\p{L}]*[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u
const WEB = /^https?:\/\//i
// A name or number held against more of them: the mark between is arithmetic, not emphasis.
const DIGIT = /\d/
const inApp = url => url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\')
// A sign and what it is the sign of: they are never parted at the end of a line.
const SIGNED = /(?<![\p{L}\p{N}])[-−+](?:(?:[₹$€£]|Rs\.?|INR)\s?)?[\d•]+(?:[,.][\d•]+)*%?/gu
const NUMBER = /^\s*[+\-−]?\s*(?:[₹$€£]|Rs\.?\s?|INR\s?)?\s*[\d•][\d•,.]*\s*%?\s*$/

const visit = (node, change) => {
  node.children?.forEach((child, i) => {
    const next = change(child, node)
    if (next) node.children[i] = next
    visit(node.children[i], change)
  })
}
const words = node => node.value ?? (node.children ?? []).map(words).join('')

// Before the text becomes elements: what may not be drawn stays as the characters it is, a
// link out of the app becomes text, and a column of numbers is lined up on the right.
function remarkSafe({ source, hidden }) {
  const written = node => ({ type: 'text', value: source.slice(node.position.start.offset, node.position.end.offset), position: node.position })
  return tree => {
    // A footnote's name goes into ids, which keep no digit of the text while amounts are hidden.
    if (hidden) {
      const names = new Map()
      visit(tree, node => {
        if (node.type !== 'footnoteReference' && node.type !== 'footnoteDefinition') return
        const n = names.get(node.identifier) ?? names.size
        names.set(node.identifier, n)
        node.label = `note-${String.fromCharCode(97 + (n % 26)).repeat(Math.floor(n / 26) + 1)}`
        node.identifier = node.label
      })
    }
    const definitions = new Map()
    visit(tree, node => { if (node.type === 'definition') definitions.set(node.identifier, node.url) })
    visit(tree, node => {
      if (node.type === 'image' || node.type === 'imageReference') return written(node)
      if (node.type === 'emphasis' || node.type === 'strong') {
        const from = node.position.start.offset
        const size = node.type === 'strong' ? 2 : 1
        if (DIGIT.test(source[from - 1] ?? '') && DIGIT.test(source[from + size] ?? '')) return written(node)
      }
      if (node.type === 'link' || node.type === 'linkReference') {
        const url = node.type === 'link' ? node.url : definitions.get(node.identifier) ?? ''
        const shown = words(node)
        const itself = [url, url.replace(/^mailto:/, ''), url.replace(/^http:\/\//, '')].includes(shown)
        if (!WEB.test(url) && !inApp(url) && !(itself && url.startsWith('mailto:'))) return written(node)
        const address = { type: 'text', value: shown ? ` (${url})` : url }
        return { type: 'plainLink', data: { hName: 'span' }, position: node.position, children: itself ? node.children : [...node.children, address] }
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
  const pieces = (from, to) => {
    const out = []
    let at = from
    for (const figure of found) {
      if (figure.from < at || figure.to > to) continue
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
    if (at < to) out.push({ type: 'text', value: show(node.value.slice(at, to)) })
    return out
  }
  const out = []
  let at = 0
  for (const match of node.value.matchAll(SIGNED)) {
    let [from, to] = [match.index, match.index + match[0].length]
    for (const figure of found) {
      if (figure.from < to && figure.to > from) [from, to] = [Math.min(from, figure.from), Math.max(to, figure.to)]
    }
    if (from < at) continue
    out.push(...pieces(at, from), { type: 'element', tagName: 'bdi', properties: { dir: 'ltr', className: ['whitespace-nowrap'] }, children: pieces(from, to) })
    at = to
  }
  out.push(...pieces(at, node.value.length))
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
      return [child]
    })
  }
  return walk
}

// What is left of a footnote's link: its words.
function Anchor({ children }) {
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
  const words = (from, to) => {
    const plain = plainDirection(text.slice(from, to))
    return hidden ? dotDigits(plain) : plain
  }
  // Each figure once, however often the answer says it.
  const unfound = [...new Set((figures ?? []).filter(f => !f.found).map(f => words(f.start, f.end)))]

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
          {unfound.map((figure, i) => (
            <Fragment key={figure}>
              {i > 0 && ', '}
              <bdi dir="ltr" className="num">{figure}</bdi>
            </Fragment>
          ))}
        </p>
      )}
    </div>
  )
}
