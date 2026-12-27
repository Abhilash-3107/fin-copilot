import { useEffect, useRef, useState } from 'react'
import { changesOf, useChat } from '../../contexts/ChatContext.jsx'
import ChangeCards from './ChangeCards.jsx'
import Questions from './QuestionsCard.jsx'
import { waitingIn } from './useQuestions.js'

export const questionsOf = message => (message?.blocks ?? []).filter(b => b.kind === 'questions')

/**
 * The one card above the message box: the changes that wait, and after them Solon's
 * questions. Folding it, and the questions finished with, are remembered for the
 * conversation while the app is open.
 *
 * - picked: { id, kind: 'changes' | 'questions', at } of the line last pressed.
 * - onOpen(id | null): the change or block of questions in sight, for its line.
 */
export default function AnswerCard({ uid, threadKey, messages, questions, picked, onOpen }) {
  const { cardMemory } = useChat()
  if (!cardMemory.has(uid)) cardMemory.set(uid, { foldedAt: null, done: new Set() })
  const memory = cardMemory.get(uid)

  // Folded until something new is asked, which opens it again.
  const latest = messages.flatMap(m => [...changesOf(m).filter(c => !c.at_once), ...questionsOf(m)]).at(-1)?.id ?? null
  const [foldedAt, setFoldedAt] = useState(memory.foldedAt)
  const folded = latest !== null && foldedAt === latest
  const fold = value => {
    memory.foldedAt = value ? latest : null
    setFoldedAt(memory.foldedAt)
  }

  // Which of the two is in front: the changes, unless the person asked for the questions.
  const [front, setFront] = useState('changes')
  const [changes, setChanges] = useState(false)
  const [openChange, setOpenChange] = useState(null)

  const blocks = messages.flatMap(questionsOf)
  const newest = questionsOf(messages.at(-1)).at(-1)?.id
  const [held, setHeld] = useState(null)
  // Counts the times a finished block was opened again, which starts it over.
  const [epoch, setEpoch] = useState({})
  const [focusAsked, setFocusAsked] = useState(0)
  const open = blocks.find(b => b.id === held) ?? blocks.findLast(b => {
    if (memory.done.has(b.id)) return false
    const read = questions.get(b.id)
    return read?.data ? waitingIn(read.data).length > 0 : Boolean(read?.error) || b.id === newest
  })
  const read = open && questions.get(open.id)
  // Questions just asked are the ones in front.
  useEffect(() => { setHeld(null) }, [newest])
  // Once shown with something waiting, a block stays until Done, answered or not.
  const waits = Boolean(read?.data) && waitingIn(read.data).length > 0
  useEffect(() => { if (waits && held !== open.id) setHeld(open.id) }, [waits, open?.id, held])
  useEffect(() => { setFront('changes') }, [latest])

  useEffect(() => {
    if (!picked) return
    fold(false)
    setFront(picked.kind)
    if (picked.kind !== 'questions') return
    if (memory.done.delete(picked.id)) setEpoch(old => ({ ...old, [picked.id]: (old[picked.id] ?? 0) + 1 }))
    setHeld(picked.id)
    setFocusAsked(picked.at)
    questions.load(picked.id)
  }, [picked?.at]) // eslint-disable-line react-hooks/exhaustive-deps

  const away = changes && front !== 'questions'
  const inSight = open && !away && !folded ? open.id : null
  useEffect(() => { onOpen(inSight ?? openChange) }, [inSight, openChange]) // eslint-disable-line react-hooks/exhaustive-deps

  const root = useRef(null)
  function done() {
    const back = root.current?.contains(document.activeElement)
    memory.done.add(open.id)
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
        away={Boolean(open) && front === 'questions'}
        onVisible={setChanges}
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
          onDone={done}
          focusAsked={focusAsked}
        />
      )}
    </>
  )
}
