"""What the write actions share."""
from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar

from pydantic import model_serializer

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput
from finance_copilot.db.queries.categories import CategoryError
from finance_copilot.db.queries.payee import with_payee


class PatchInput(ActionInput):
    """An edit where a field left out stays as it is and an explicit null clears it. Only
    what was sent is stored, so an input run again later still knows the difference."""

    @model_serializer(mode="wrap")
    def _only_sent(self, handler):
        return {name: value for name, value in handler(self).items() if name in self.model_fields_set}


def sent(inp: PatchInput, *ids: str) -> dict:
    """The fields the caller sent, without the ones that say which thing is edited."""
    return {name: getattr(inp, name) for name in inp.model_fields_set if name not in ids}


@contextmanager
def category_refusals() -> Iterator[None]:
    """A category name or move the taxonomy can't accept is bad input."""
    try:
        yield
    except CategoryError as e:
        raise ActionError("invalid_input", str(e)) from None


def payee_of(conn, transaction_id: str) -> str:
    """What a transaction is called, for a change's summary."""
    row = conn.execute("SELECT * FROM transactions WHERE id = ?", (transaction_id,)).fetchone()
    if row is None:
        raise ActionError("not_found", "Transaction not found")
    return with_payee(conn, [dict(row)])[0]["payee"]


def still_there(found: dict | None, what: str) -> dict:
    """What a route reads back after its change: it may have been deleted meanwhile."""
    if found is None:
        raise ActionError("not_found", f"{what} not found")
    return found


def count(n: int, word: str) -> str:
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


# --- slow work after a change ------------------------------------------------------------

_queue: ContextVar[Callable[[Callable[[], None]], None] | None] = ContextVar("fc_later", default=None)


@contextmanager
def after_response(add_task: Callable) -> Iterator[None]:
    """Work handed to `later` inside this block is given to `add_task` (a route's
    BackgroundTasks.add_task), so the answer does not wait for an embedding model."""
    token = _queue.set(add_task)
    try:
        yield
    finally:
        _queue.reset(token)


def deferring() -> bool:
    """Is the caller waiting to answer, so that `later` work runs after it?"""
    return _queue.get() is not None


def later(conn, job: Callable) -> None:
    """Run `job(connection)` after the response when a route asked for that, on a
    connection of its own; otherwise at once, on `conn`."""
    add_task = _queue.get()
    if add_task is None:
        job(conn)
        return

    def run() -> None:
        from finance_copilot.api.routes.annotations import _open_job_connection

        own = _open_job_connection()
        try:
            job(own)
        finally:
            own.close()

    add_task(run)
