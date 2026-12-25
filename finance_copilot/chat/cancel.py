"""How a turn is stopped from another thread.

The thread that asks the model runs inside `scope(cancel)`. Whatever it waits on registers
a way to be woken with `hook`, and `set` calls those from the thread that stops it.
"""
from __future__ import annotations

import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager

_current = threading.local()


class Cancel:
    def __init__(self):
        self.event = threading.Event()
        self.reason: str | None = None
        self._hooks: list[Callable[[], None]] = []
        self._lock = threading.Lock()

    def set(self, reason: str = "stopped") -> None:
        with self._lock:
            if self.event.is_set():
                return
            self.reason = reason  # before the event: who sees it sees why
            self.event.set()
            hooks = list(self._hooks)
        for hook in hooks:
            hook()

    @contextmanager
    def hook(self, wake: Callable[[], None]) -> Iterator[None]:
        with self._lock:
            stopped = self.event.is_set()
            self._hooks.append(wake)
        try:
            if stopped:
                wake()
            yield
        finally:
            with self._lock:
                self._hooks.remove(wake)


def current() -> Cancel | None:
    return getattr(_current, "cancel", None)


def stopped() -> bool:
    cancel = current()
    return cancel is not None and cancel.event.is_set()


@contextmanager
def scope(cancel: Cancel) -> Iterator[None]:
    before = current()
    _current.cancel = cancel
    try:
        yield
    finally:
        _current.cancel = before
