import { describe, it, expect, afterEach, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useMediaQuery } from './useMediaQuery.js'

function stubMatchMedia(initial) {
  let listener = null
  const list = {
    matches: initial,
    addEventListener: (_type, fn) => { listener = fn },
    removeEventListener: vi.fn(),
  }
  window.matchMedia = vi.fn(() => list)
  return {
    set(next) { list.matches = next; act(() => listener?.()) },
    list,
  }
}

afterEach(() => { delete window.matchMedia })

describe('useMediaQuery', () => {
  it('is false where the window cannot answer', () => {
    const { result } = renderHook(() => useMediaQuery('(min-width: 640px)'))
    expect(result.current).toBe(false)
  })

  it('starts from the query\'s answer and follows it as the window changes', () => {
    const media = stubMatchMedia(true)
    const { result } = renderHook(() => useMediaQuery('(min-width: 640px)'))
    expect(result.current).toBe(true)
    media.set(false)
    expect(result.current).toBe(false)
  })

  it('stops listening when it unmounts', () => {
    const media = stubMatchMedia(true)
    const { unmount } = renderHook(() => useMediaQuery('(min-width: 640px)'))
    unmount()
    expect(media.list.removeEventListener).toHaveBeenCalled()
  })
})
