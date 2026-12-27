import '@testing-library/jest-dom/vitest'
import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'
import { FakeIntersectionObserver } from './intersection.js'

globalThis.IntersectionObserver = FakeIntersectionObserver

// jsdom in this environment doesn't expose a Storage implementation, so provide
// a minimal in-memory localStorage for code that persists UI state (privacy
// mode, active statement, etc.).
if (typeof globalThis.localStorage === 'undefined' || typeof globalThis.localStorage.getItem !== 'function') {
  const store = new Map()
  globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: key => { store.delete(key) },
    clear: () => { store.clear() },
    key: index => Array.from(store.keys())[index] ?? null,
    get length() { return store.size },
  }
}

// jsdom 25 has HTMLDialogElement but not show, showModal or close, so a component
// built on a native <dialog> could not open in a test. These stand in for them:
// they set and clear `open` and fire `close`, which is all the components read.
// The top layer, the inert page behind and the backdrop are the browser's own and
// are checked in the e2e journeys, not here.
if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
  const open = function () {
    if (this.hasAttribute('open')) throw new DOMException('The dialog is already open.', 'InvalidStateError')
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.show = open
  HTMLDialogElement.prototype.showModal = open
  HTMLDialogElement.prototype.close = function () {
    if (!this.hasAttribute('open')) return
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
}

// Unmount and reset the DOM between tests so nothing leaks across specs.
afterEach(() => {
  cleanup()
  FakeIntersectionObserver.sees = () => true
  localStorage.clear()
})
