"""Replacing the ledger, or who may reach it, and the short writes that must not cross that.

A restore or a delete-all swaps or empties what an approval, a proposal or a revoked
permission is written into, and a restore puts back the access and permissions it read
before. So there are two holds. The turn (`one_replacement_at_a_time`) is for one at a
time. A short write (`ledger_write`) may be held by several at once, is refused while the
turn is taken, and the turn waits for those already held. What is refused is told to
whoever asked, so nothing is lost without a word.

One process serves a data folder (db/folder_lock.py), so holds in memory are enough.
"""
from __future__ import annotations

import threading
from collections.abc import Iterator
from contextlib import contextmanager

from finance_copilot.actions.errors import ActionError

BUSY_REPLACING = "Finance Copilot is busy restoring or deleting your data. Try again when it finishes."
# How long the turn waits for short writes under way. The database waits as long for a lock.
WAIT_SECONDS = 5.0

_state = threading.Condition()
_replacer: int | None = None  # the thread that has the turn
_writers = 0
_mine = threading.local()  # .depth: short writes this thread holds


def _busy() -> ActionError:
    return ActionError("conflict", BUSY_REPLACING)


@contextmanager
def one_replacement_at_a_time() -> Iterator[None]:
    """Restore, delete-all and changes of access take turns: a delete can remove the very
    file a restore is about to read, and SQLite would open an empty database in its place.
    Refused while another has the turn, or when a short write does not end in time."""
    global _replacer
    with _state:
        if _replacer is not None:
            raise _busy()
        _replacer = threading.get_ident()  # no new short write from here on
        if not _state.wait_for(lambda: not _writers, WAIT_SECONDS):
            _replacer = None
            raise _busy()
    try:
        yield
    finally:
        with _state:
            _replacer = None


@contextmanager
def ledger_write() -> Iterator[None]:
    """Around one short write to the ledger, its commit included. Never around work that
    takes the turn itself. Not refused to the thread that has the turn, or that holds one
    already: the turn is waiting for that one."""
    global _writers
    depth = getattr(_mine, "depth", 0)
    with _state:
        if not depth and _replacer not in (None, threading.get_ident()):
            raise _busy()
        _writers += 1
    _mine.depth = depth + 1
    try:
        yield
    finally:
        _mine.depth = depth
        with _state:
            _writers -= 1
            _state.notify_all()
