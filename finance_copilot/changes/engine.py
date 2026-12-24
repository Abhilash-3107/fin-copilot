"""Run a write action under the recorder: at once, or proposed now and decided later."""
from __future__ import annotations

import hashlib
import json
import logging
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass

import ulid
from pydantic import BaseModel

from finance_copilot.actions import ActionError, get_action, parse_input
from finance_copilot.actions.registry import Action
from finance_copilot.changes import store
from finance_copilot.changes.recorder import Row, held, key_json, recording
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.months import MonthConflict

logger = logging.getLogger(__name__)

_NOT_PENDING = {
    "applied": "That change was already applied.",
    "reverted": "That change was already applied and undone.",
    "cancelled": "That change was declined.",
    "expired": "That proposal has lapsed. Ask for it again.",
    "stale": "The transactions have changed since this was proposed. Ask for it again.",
}


class Change:
    """What an action is handed. It sets `summary` (one sentence for the list of changes)
    and may set `transactions` when the change's rows do not say how many it touched, and
    put in `remember` (plain JSON) what its check_undo needs to know about how it left
    things: stored with the change, in its transaction, and dropped for a proposal.
    `proposing` is true while the change is only being tried out, to be rolled back: do
    nothing outside the database then."""

    def __init__(self, actor: str, *, proposing: bool = False):
        self.actor = actor
        self.proposing = proposing
        self.id: str | None = None
        # The id the change is stored under if it changes anything: an action that saves a
        # restore point writes it on the copy.
        self.record_id = str(ulid.ULID())
        self.summary = ""
        self.transactions: int | None = None
        self.remember: dict = {}

    @contextmanager
    def extend(self, conn: sqlite3.Connection) -> Iterator[None]:
        """Record follow-up writes into this change. Call it inside the write transaction
        that makes them. Raises ActionError, so nothing is written, when the change has
        been undone meanwhile: the follow-up rested on it."""
        found = conn.execute("SELECT status FROM change_sets WHERE id = ?", (self.id,)).fetchone()
        if found is None or found[0] != "applied":
            raise ActionError("conflict", "That change has been undone since.")
        with recording(conn) as record:
            yield
        store.merge_rows(conn, self.id, record.rows)
        conn.execute(
            "UPDATE change_sets SET summary = ?, transactions = ?, remember_json = ? WHERE id = ?",
            (self.summary,
             self.transactions if self.transactions is not None else store.count_transactions(conn, self.id),
             _remembered(self), self.id),
        )


def _remembered(change: Change) -> str | None:
    return json.dumps(change.remember, ensure_ascii=False) if change.remember else None


@contextmanager
def carrying(conn: sqlite3.Connection) -> Iterator[None]:
    """For machine decisions no change owns, those made after an undo: the applied changes
    that hold a rewritten row are brought up to what it is now. Call it inside the write
    transaction that makes them."""
    with recording(conn) as record:
        yield
    store.carry(conn, record.rows)


@dataclass(frozen=True)
class Decided:
    change_id: str
    status: str
    output: BaseModel | None = None


def _writer(name: str) -> Action:
    found = get_action(name)
    if found.effect != "write":
        raise TypeError(f"{name} is a read, so it cannot be applied as a change")
    return found


def _try(conn: sqlite3.Connection, found: Action, inp: BaseModel, change: Change) -> tuple[BaseModel, list[Row] | None]:
    """Run the action's apply. The rows it changed; None for an action that records none
    and undoes itself."""
    if not getattr(found.handler, "recorded", True):
        with held(conn):
            return found.handler.apply(conn, inp, change), None
    with recording(conn) as record:
        out = found.handler.apply(conn, inp, change)
    return out, record.rows


def _store(conn, found: Action, inp: BaseModel, change: Change, rows: list[Row] | None, status: str) -> str:
    change_id = change.record_id
    pending = status == "pending"
    conn.execute(
        "INSERT INTO change_sets (id, action, input_json, summary, actor, status, decided_at, expires_at, "
        "fingerprint, remember_json) VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? THEN NULL ELSE datetime('now') END, "
        f"CASE WHEN ? THEN datetime('now', '+{store.PENDING_HOURS} hours') END, ?, ?)",
        (change_id, found.name, json.dumps(inp.model_dump(mode="json", by_alias=True), ensure_ascii=False),
         change.summary or found.summary, change.actor, status, pending, pending,
         _fingerprint(rows) if pending else None, None if pending else _remembered(change)),
    )
    store.add_rows(conn, change_id, rows or [])
    _count(conn, change_id, change)
    return change_id


def _count(conn, change_id: str, change: Change) -> None:
    count = change.transactions if change.transactions is not None else store.count_transactions(conn, change_id)
    conn.execute("UPDATE change_sets SET transactions = ? WHERE id = ?", (count, change_id))


def _fingerprint(rows: list[Row] | None) -> str:
    """The values a proposal started from. A row it adds counts as its transaction only:
    its id is made anew on every run. Counters move with any answer, so they are left out."""
    seen = []
    for row in rows or []:
        if row.table == "feedback_stats":
            continue
        entry = store.Entry.of(row)
        which = key_json(row.key) if row.before is not None else entry.transaction_ids()
        seen.append(json.dumps([row.table, which, row.before], sort_keys=True))
    return hashlib.sha256("\n".join(sorted(seen)).encode()).hexdigest()


def apply_now(conn: sqlite3.Connection, name: str, data=None, actor: str = "ui") -> tuple[BaseModel, str | None]:
    """Make a change in one transaction: (the action's Output, the change's id). The id is
    None when nothing changed, and then nothing is stored. Raises ActionError."""
    found = _writer(name)
    inp = parse_input(found, data)
    change = Change(actor)
    with write_transaction(conn):
        out, rows = _try(conn, found, inp, change)
        if rows is None or rows:
            change.id = _store(conn, found, inp, change, rows, "applied")
            store.prune(conn)
    if change.id is not None:
        _follow_up(conn, found, inp, out, change)
    return out, change.id


def _follow_up(conn, found: Action, inp: BaseModel, out: BaseModel, change: Change) -> None:
    """The work after the commit. Its failure is logged: the change is made and can be
    undone, and the caller gets its id."""
    follow_up = getattr(found.handler, "follow_up", None)
    if follow_up is None:
        return
    try:
        follow_up(conn, inp, out, change)
    except Exception:
        logger.exception("follow-up of change %s (%s) failed", change.id, found.name)
    finally:
        if conn.in_transaction:
            conn.rollback()


def propose(conn: sqlite3.Connection, name: str, data=None, actor: str = "ui") -> tuple[BaseModel, str | None]:
    """Try a change out, roll it back and keep it as pending: (Output, id). The id is None
    when it would change nothing."""
    found = _writer(name)
    inp = parse_input(found, data)
    change = Change(actor, proposing=True)
    with write_transaction(conn):
        conn.execute("SAVEPOINT fc_propose")
        out, rows = _try(conn, found, inp, change)
        conn.execute("ROLLBACK TO fc_propose")
        conn.execute("RELEASE fc_propose")
        if rows is not None and not rows:
            return out, None
        change.id = _store(conn, found, inp, change, rows, "pending")
    return out, change.id


def decide(conn: sqlite3.Connection, change_id: str, approve: bool) -> Decided:
    """Apply or decline a pending change. Applying runs the action again; if the ledger it
    would start from differs from the proposal's, nothing is written and it is stale.
    Raises ActionError (`not_found`, or `conflict` when it cannot be decided)."""
    out = found = inp = change = None
    with write_transaction(conn):
        store.prune(conn)
        row = conn.execute("SELECT * FROM change_sets WHERE id = ?", (change_id,)).fetchone()
        if row is None:
            raise ActionError("not_found", "There is no such change.")
        status = row["status"]
        if status == "pending":
            if not approve:
                status = "cancelled"
                store.drop_rows(conn, change_id)
            else:
                found = _writer(row["action"])
                inp = parse_input(found, json.loads(row["input_json"]))
                change = Change(row["actor"])
                change.id = change_id
                status, out = _apply_pending(conn, found, inp, change, row["fingerprint"])
            conn.execute(
                "UPDATE change_sets SET status = ?, decided_at = datetime('now') WHERE id = ?", (status, change_id))
            conflict = _NOT_PENDING[status] if status == "stale" else None
        else:
            conflict = _NOT_PENDING[status]
    # Raised after the commit, which records that it lapsed or went stale.
    if conflict:
        raise ActionError("conflict", conflict)
    if status == "applied":
        _follow_up(conn, found, inp, out, change)
    return Decided(change_id, status, out)


def _apply_pending(conn, found: Action, inp: BaseModel, change: Change, fingerprint: str):
    conn.execute("SAVEPOINT fc_decide")
    try:
        out, rows = _try(conn, found, inp, change)
        fresh = _fingerprint(rows) == fingerprint
    except (ActionError, MonthConflict):
        fresh = False
    except sqlite3.IntegrityError as error:
        if str(error) != "month_closed":
            raise
        fresh = False
    if not fresh:
        conn.execute("ROLLBACK TO fc_decide")
        conn.execute("RELEASE fc_decide")
        store.drop_rows(conn, change.id)
        return "stale", None
    conn.execute("RELEASE fc_decide")
    store.drop_rows(conn, change.id)
    store.add_rows(conn, change.id, rows or [])
    conn.execute(
        "UPDATE change_sets SET summary = ?, remember_json = ? WHERE id = ?",
        (change.summary or found.summary, _remembered(change), change.id))
    _count(conn, change.id, change)
    return "applied", out
