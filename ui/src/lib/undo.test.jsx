import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const { mockApi, toastSpy } = vi.hoisted(() => ({ mockApi: { post: vi.fn() }, toastSpy: vi.fn() }))
vi.mock('./api.js', () => ({ api: mockApi }))
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => toastSpy }))

import { undoChanges, undoWords, useChangeMessage } from './undo.js'
import { UNDONE_EVENT } from './undone.js'

const answer = (extra = {}) => ({ restored: 1, handed_on: 0, transactions: ['t1'], left: [], ...extra })
const refusal = (message, status = 409) => Object.assign(new Error(message), { status })
const left = (name, why = 'edited since', id = name) => ({ transaction_id: id, name, why })

beforeEach(() => { mockApi.post.mockReset(); toastSpy.mockReset() })

describe('undoChanges', () => {
  it('undoes the last first, through the one undo route, and says so once', async () => {
    mockApi.post.mockResolvedValue(answer())
    const heard = vi.fn()
    window.addEventListener(UNDONE_EVENT, heard)
    const outcome = await undoChanges(['a', 'b'])
    window.removeEventListener(UNDONE_EVENT, heard)
    expect(mockApi.post.mock.calls).toEqual([['/changes/b/undo'], ['/changes/a/undo']])
    expect(outcome.undone).toEqual(['b', 'a'])
    expect(heard).toHaveBeenCalledTimes(1)
    expect(heard.mock.calls[0][0].detail).toEqual({ ids: ['b', 'a'], transactions: ['t1'] })
  })

  it('a refusal changes nothing on screen and keeps the server words', async () => {
    mockApi.post.mockRejectedValue(refusal('October 2026 is closed. Reopen it to undo this.'))
    const heard = vi.fn()
    window.addEventListener(UNDONE_EVENT, heard)
    const outcome = await undoChanges(['a'])
    window.removeEventListener(UNDONE_EVENT, heard)
    expect(heard).not.toHaveBeenCalled()
    expect(undoWords(outcome)).toEqual({
      message: 'October 2026 is closed. Reopen it to undo this.', type: 'error', stays: true,
    })
  })
})

describe('undoChanges and what was decided again', () => {
  it('gathers the refused changes and the transactions categorised again', async () => {
    mockApi.post
      .mockResolvedValueOnce(answer({ reevaluated: [{ transaction_id: 't7' }] }))
      .mockRejectedValueOnce(refusal('No.'))
    const outcome = await undoChanges(['a', 'b'])
    expect(outcome.reevaluated).toEqual(['t7'])
    expect(outcome.refused).toEqual(['a'])
  })
})

describe('undoWords', () => {
  const words = (extra, done) => undoWords({
    undone: ['a'], left: [], restored: 1, alreadyThere: 0, groupsMissing: 0, reevaluationFailed: false, error: null, ...extra,
  }, done)

  it('is one word when everything went back', () => {
    expect(words({})).toEqual({ message: 'Undone', type: 'info', stays: false })
    expect(words({}, 'Paired again').message).toBe('Paired again')
  })

  it('names what was left and why, and stays', () => {
    expect(words({ left: [left('Swiggy'), left('Uber'), left('Blue Tokai', 'in another group now')] })).toEqual({
      message: 'Undone. Left as it is, edited since: Swiggy and Uber. Left as it is, in another group now: Blue Tokai.',
      type: 'info',
      stays: true,
    })
  })

  it('counts transactions to one payee and names three of many', () => {
    const many = [left('A', 'edited since', 1), left('A', 'edited since', 2), ...['B', 'C', 'D', 'E'].map(n => left(n))]
    expect(words({ left: many }).message).toBe('Undone. Left as it is, edited since: A (2 transactions), B, C and 2 more.')
  })

  it('says what a put-back left out', () => {
    const { message, stays } = words({ putBack: true, restored: 40, alreadyThere: 3, groupsMissing: 1 }, undefined)
    expect(message).toBe(
      'Put back 40 transactions. 3 more were in the account already, from a file added since. '
      + '1 transaction was in a group that has been deleted since, and is in no group now.')
    expect(stays).toBe(true)
  })

  it('says how many other transactions were categorised again', () => {
    expect(words({ transactions: ['t1'], reevaluated: ['t1', 't2', 't3', 't3'] })).toEqual({
      message: 'Undone. 2 other transactions were categorised again.', type: 'info', stays: true,
    })
    expect(words({ transactions: [], reevaluated: ['t2'] }).message).toBe('Undone. 1 other transaction was categorised again.')
  })

  it('says when the others were not categorised again', () => {
    expect(words({ reevaluationFailed: true }).message)
      .toBe('Undone. The other transactions it affects could not be categorised again.')
  })

  it('says a part was refused', () => {
    expect(words({ error: refusal('That change was already undone.') }).message)
      .toBe('Only part of that was undone. That change was already undone.')
  })

  it('does not show what a crash said', () => {
    expect(words({ undone: [], error: refusal('<pre>boom</pre>', 500) }).message).toBe("Couldn't undo that.")
  })
})

describe('useChangeMessage', () => {
  it('offers Undo when there is a change to take back, and runs it', async () => {
    mockApi.post.mockResolvedValue(answer())
    const { result } = renderHook(() => useChangeMessage())
    act(() => result.current('Saved', 'c1'))
    const [message, type, options] = toastSpy.mock.lastCall
    expect([message, type, options.action.label]).toEqual(['Saved', 'success', 'Undo'])
    await act(async () => options.action.onClick())
    expect(mockApi.post).toHaveBeenCalledWith('/changes/c1/undo')
    expect(toastSpy.mock.lastCall).toEqual(['Undone', 'info', { duration: undefined }])
  })

  it('a partial undo stays until it is closed', async () => {
    mockApi.post.mockResolvedValue(answer({ left: [left('Swiggy')] }))
    const { result } = renderHook(() => useChangeMessage())
    act(() => result.current('Saved', 'c1'))
    await act(async () => toastSpy.mock.lastCall[2].action.onClick())
    expect(toastSpy.mock.lastCall[2]).toEqual({ duration: 0 })
  })

  it('offers no Undo when nothing was changed', () => {
    const { result } = renderHook(() => useChangeMessage())
    act(() => result.current('Saved', null))
    act(() => result.current('Saved', [null, undefined]))
    expect(toastSpy.mock.calls).toEqual([['Saved', 'success'], ['Saved', 'success']])
  })

  it('says nothing for a quiet edit that changed nothing', () => {
    const { result } = renderHook(() => useChangeMessage())
    act(() => result.current('Name saved', null, { onlyIfChanged: true }))
    expect(toastSpy).not.toHaveBeenCalled()
  })
})

describe('long names', () => {
  const left = [{ name: 'SRI VENKATESHWARA SUPERSPECIALITY HOSPITAL AND DIAGNOSTICS', why: 'edited since' }]
  it('are cut in a message', () => {
    expect(undoWords({ undone: ['a'], left }).message)
      .toBe('Undone. Left as it is, edited since: SRI VENKATESHWARA SUPERSPECIA…')
  })
})
