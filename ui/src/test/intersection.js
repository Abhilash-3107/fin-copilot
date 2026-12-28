// jsdom lays nothing out and has no IntersectionObserver. In tests, whatever is observed and
// not inside something hidden counts as wholly in view, unless `sees` says otherwise. The
// real thing is checked in the e2e journeys.
export class FakeIntersectionObserver {
  static sees = () => true

  constructor(callback) {
    this.callback = callback
    this.watched = new Set()
  }

  observe(element) {
    this.watched.add(element)
    queueMicrotask(() => {
      if (!this.watched.has(element) || element.closest('[hidden]') || !FakeIntersectionObserver.sees(element)) return
      const box = { height: 40 }
      this.callback([{ target: element, isIntersecting: true, intersectionRect: box, boundingClientRect: box, rootBounds: { height: 300 } }], this)
    })
  }

  unobserve(element) { this.watched.delete(element) }

  disconnect() { this.watched.clear() }
}
