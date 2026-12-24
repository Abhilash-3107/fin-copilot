"""What the write actions share."""
from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar

from pydantic import model_serializer

from finance_copilot.actions.errors import ActionError
from finance_copilot.actions.registry import ActionInput
from finance_copilot.db.queries.categories import CategoryError
from finance_copilot.db.queries.common import dump_string_list
from finance_copilot.db.queries.payee import with_payee
from finance_copilot.pipeline.sources import VERIFIED_SOURCES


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


# --- an agent's answer over several payees ------------------------------------------------

_LABELS = (
    "SELECT transaction_id, category, subcategory, source, no_teach FROM annotations "
    "WHERE transaction_id IN (SELECT value FROM json_each(?))")


def _taught_as(row) -> tuple | None:
    """What a label teaches about its payee; None when it teaches nothing."""
    if row is None or row["no_teach"] or row["source"] not in VERIFIED_SOURCES:
        return None
    return row["category"], row["subcategory"]


@contextmanager
def bulk_guard(conn, change, transaction_ids: list[str]) -> Iterator[None]:
    """Wrap the writes of an answer over `transaction_ids`. One approval of many payees is
    weak evidence about each, so when someone other than the interface answers several
    payees at once, the labels it writes are marked to teach nothing: no remembered payee
    and no payee prior, and `change.quiet` tells the follow-up to decide nothing again.
    What the person had already taught stays taught. A later answer clears the mark
    (update_annotation)."""
    if change.actor == "ui":
        yield
        return
    ids = dump_string_list(list(dict.fromkeys(transaction_ids)))
    before = {r["transaction_id"]: _taught_as(r) for r in conn.execute(_LABELS, (ids,))}
    yield
    if not change.quiet:
        payees = conn.execute(
            "SELECT COUNT(DISTINCT COALESCE(counterparty_key, id)) FROM transactions "
            "WHERE id IN (SELECT value FROM json_each(?))", (ids,)).fetchone()[0]
        change.quiet = payees > 1
    if not change.quiet:
        return
    marked = [
        r["transaction_id"] for r in conn.execute(_LABELS, (ids,))
        if r["source"] in VERIFIED_SOURCES
        and (before.get(r["transaction_id"]) is None or before[r["transaction_id"]] != (r["category"], r["subcategory"]))
    ]
    conn.execute(
        "UPDATE annotations SET no_teach = 1 WHERE transaction_id IN (SELECT value FROM json_each(?))",
        (dump_string_list(marked),))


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
        from finance_copilot.api.routes.annotations import _embed_in_background

        _embed_in_background(job)

    add_task(run)
