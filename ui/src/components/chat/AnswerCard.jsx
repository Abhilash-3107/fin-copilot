import { useEffect, useRef, useState } from 'react'
import { changesOf, useChat } from '../../contexts/ChatContext.jsx'
import ChangeCards from './ChangeCards.jsx'
import Questions from './QuestionsCard.jsx'
import { isGone, waitingIn } from './useQuestions.js'

export const questionsOf = message => (message?.blocks ?? []).filter(b => b.kind === 'questions')

/**
 * The one card above the message box: the changes that wait, and after them Solon's
 * questions. Folding it, and the questions finished with, are remembered for the
 * conversation while the app is open.
 *
 * - picked: { id, kind: 'changes' | 'questions', at } of the line last pressed.
 * - detached: no message box is under it (consent, a check to be run), so it starts folded.
 * - onOpen(id | null): the change or block of questions in sight, for its line.
 */
export default function AnswerCard({ uid, threadKey, messages, questions, picked, detached, onOpen }) {
  const { cardMemory } = useChat()
  if (!cardMemory.has(uid)) cardMemory.set(uid, { foldedAt: null, done: new Set() })
  const memory = cardMemory.get(uid)

  // Folded until something new is asked, which opens it again.
  const latest = messages.flatMap(m => [...changesOf(m).filter(c => !c.at_once), ...questionsOf(m)]).at(-1)?.id ?? null
  const [foldedAt, setFoldedAt] = useState(memory.foldedAt)
  const [unfolded, setUnfolded] = useState(false)
  const folded = detached ? !unfolded : latest !== null && foldedAt === latest
  const fold = value => {
    setUnfolded(!value)
    memory.foldedAt = value ? latest : null
    setFoldedAt(memory.foldedAt)
  }

  // Which of the two is in front: the changes, unless the person asked for the questions.
  const [front, setFront] = useState('changes')
  const [changes, setChanges] = useState({ visible: false, pending: 0 })
  const [openChange, setOpenChange] = useState(null)

  const blocks = messages.flatMap(questionsOf)
  const newest = questionsOf(messages.at(-1)).at(-1)?.id
  const [held, setHeld] = useState(null)
  // Counts the times a finished block was opened again, which starts it over.
  const [epoch, setEpoch] = useState({})
  // A new object each time the keyboard is to go to the questions.
  const [focusAsked, setFocusAsked] = useState(null)
  // A card needs something to say: a payee, or why they cannot be read.
  const shows = b => {
    const read = questions.get(b.id)
    if (!read || isGone(read)) return false
    return read.data ? read.data.groups.length > 0 : Boolean(read.error || read.again)
  }
  const open = blocks.find(b => b.id === held && (shows(b) || !questions.get(b.id))) ?? blocks.findLast(b => {
    if (memory.done.has(b.id) || !shows(b)) return false
    const { data } = questions.get(b.id)
    return data ? waitingIn(data).length > 0 : true
  })
  // How many payees wait in all of them, each once.
  const asking = new Set(blocks.filter(b => !memory.done.has(b.id))
    .flatMap(b => (questions.get(b.id)?.data?.groups ?? []).filter(g => !g.answered).map(g => `${g.key}|${g.direction}`))).size
  const read = open && questions.get(open.id)
  // Questions just asked are the ones in front.
  useEffect(() => { setHeld(null) }, [newest])
  // Once shown with something waiting, a block stays until Done, answered or not.
  const waits = Boolean(read?.data) && waitingIn(read.data).length > 0
  // An older one is not kept in front while the newest is still being read.
  const unread = Boolean(newest) && newest !== open?.id && !questions.get(newest)
  useEffect(() => { if (waits && !unread && held !== open.id) setHeld(open.id) }, [waits, unread, open?.id, held])
  useEffect(() => { setFront('changes') }, [latest])

  useEffect(() => {
    if (!picked) return
    fold(false)
    setFront(picked.kind)
    if (picked.kind !== 'questions') return
    if (memory.done.delete(picked.id)) setEpoch(old => ({ ...old, [picked.id]: (old[picked.id] ?? 0) + 1 }))
    setHeld(picked.id)
    setFocusAsked({})
    questions.load(picked.id)
  }, [picked?.at]) // eslint-disable-line react-hooks/exhaustive-deps

  const away = changes.visible && front !== 'questions'
  const inSight = open && !away && !folded ? open.id : null
  useEffect(() => { onOpen(inSight ?? openChange) }, [inSight, openChange]) // eslint-disable-line react-hooks/exhaustive-deps

  const root = useRef(null)
  // What is finished with is held outside what is drawn: this draws it again.
  const [, setFinished] = useState(0)
  function done() {
    setFinished(n => n + 1)
    const back = root.current?.contains(document.activeElement)
    memory.done.add(open.id)
    // An earlier block that has nothing more to ask than this one is finished with too.
    const seen = new Set((read?.data?.groups ?? []).flatMap(g => g.transactions.map(t => t.id)))
    for (const b of blocks.slice(0, blocks.indexOf(open))) {
      const { data } = questions.get(b.id) ?? {}
      if (data && waitingIn(data).every(t => seen.has(t.id))) memory.done.add(b.id)
    }
    if (back) document.querySelector(`[data-questions="${open.id}"]`)?.focus({ preventScroll: true })
    setHeld(null)
    setFront('changes')
  }

  return (
    <>
      <ChangeCards
        threadKey={threadKey}
        picked={picked?.kind === 'changes' ? picked : null}
        folded={folded}
        onFold={fold}
        detached={detached}
        questions={asking}
        onNext={() => setFocusAsked({})}
        away={Boolean(open) && front === 'questions'}
        onState={setChanges}
        onOpen={setOpenChange}
      />
      {open && (
        <Questions
          key={`${open.id}/${epoch[open.id] ?? 0}`}
          rootRef={root}
          read={read}
          onRetry={() => questions.load(open.id)}
          folded={folded}
          onFold={fold}
          away={away}
          detached={detached}
          changes={changes.pending}
          questions={asking}
          onDone={done}
          focusAsked={focusAsked}
        />
      )}
    </>
  )
}
