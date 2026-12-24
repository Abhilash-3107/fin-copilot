"""One replacement of the ledger, or of who may reach it, at a time."""
from __future__ import annotations

import threading
from collections.abc import Iterator
from contextlib import contextmanager

from fastapi import HTTPException

BUSY_REPLACING = "Finance Copilot is busy restoring or deleting your data. Try again when it finishes."

# Restore and delete-all take turns: a delete can remove the very file a restore is about
# to read, and SQLite would open an empty database in its place. A change of access takes
# the same turn, so that it cannot land between a restore reading who may connect and
# putting it back. One process serves a data folder (db/folder_lock.py), so a lock in
# memory is enough.
_replacing = threading.Lock()


@contextmanager
def one_replacement_at_a_time() -> Iterator[None]:
    """409 while another holds the turn: nothing waits for it."""
    if not _replacing.acquire(blocking=False):
        raise HTTPException(status_code=409, detail=BUSY_REPLACING)
    try:
        yield
    finally:
        _replacing.release()
