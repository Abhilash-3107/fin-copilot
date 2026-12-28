"""Run a write action under the recorder: at once, or proposed now and decided later.

The interface applies at once (`apply_now`). Anyone else proposes, and the change is made
by `decide`, after the person approved it or because a standing permission covers it
(`propose_or_apply`). There is no other way for them to write.

What is approved is what was shown: `decide` runs the action again and every row it would
write must be the row the proposal recorded, the same before and the same after (new ids and
times aside), or nothing is written. Work that follows the commit (`follow_up`) is not part
of a proposal.

An action `outside` the ledger (registry.py) is only described when proposed. Approving it
first claims the change in a transaction of its own, so that it runs once, and its record
says it did not finish until it has.
"""
from __future__ import annotations

import json
import logging
import sqlite3
from collections import Counter
from collections.abc import Collection, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone

import ulid
from fastapi import HTTPException
from pydantic import BaseModel

from finance_copilot.actions import ActionError, get_action, parse_input
from finance_copilot.actions.registry import SUMMARY_LENGTH, Action, clean_text, in_summary
from finance_copilot.actions.write_common import payee_of
from finance_copilot.changes import permissions, store
from finance_copilot.changes.recorder import Row, held, key_json, read_row, recording, same
from finance_copilot.changes.replacing import ledger_write
from finance_copilot.changes.rules import CLOCK_COLUMNS, COUNTERS
from finance_copilot.config import settings
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.embeddings import stored_embedding
from finance_copilot.db.queries.months import MonthConflict
from finance_copilot.db.restore_points import (
    RestorePointError,
    create_restore_point,
    list_restore_points,
)
from finance_copilot.pipeline.annotate import reevaluation_candidates
from finance_copilot.pipeline.sources import GUESS_SOURCES

logger = logging.getLogger(__name__)

_NOT_PENDING = {
    "applied": "That change was already applied.",
    "reverted": "That change was already applied and undone.",
    "cancelled": "That change was declined.",
    "expired": "That request has lapsed. Ask for it again.",
    "stale": "The transactions have changed since this was asked for. Ask for it again.",
}

_REPLACED = "Replaced by a later request. Nothing was changed."

# How many proposals may wait for one origin, and how many transactions one of them may
# change: more than a person can look through is not an approval.
MAX_WAITING = 20
MAX_TRANSACTIONS = 500

_INTERRUPTED = "It was interrupted before it finished, so it may be only partly done. Check the app before asking again."
_HALF_DONE = "It didn't finish, and may be only partly done. Check the app before asking again."
# The changes whose outside action is running in this process now. One process serves a
# data folder, so after a crash nothing is here and the record's own words stand.
_RUNNING: set[str] = set()

# Columns stamped with "now" that are not clock columns (rules.CLOCK_COLUMNS), because an
# undo compares them: a new time in one is the same decision.
_STAMPED = {"transactions": ("review_snoozed_at",)}


class Change:
    """What an action is handed. It sets `summary` (one sentence for the list of changes)
    and may set `transactions` when the change's rows do not say how many it touched, and
    put in `remember` (plain JSON) what its check_undo needs to know about how it left
    things: stored with the change, in its transaction, and dropped for a proposal.
    `proposing` is true while the change is only being tried out, to be rolled back: do
    nothing outside the database then. An outside action also sets `consequence`, what
    approving it means, in words. `quiet` means the change teaches nothing
    (write_common.bulk_guard) and `left_out` holds the transactions a person unticked."""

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
        self.consequence = ""
        self.verbatim = False  # the words are shown as written, long numbers and all
        self.quiet = False
        self.left_out: frozenset[str] = frozenset()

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


def _recorded(found: Action) -> bool:
    return getattr(found.handler, "recorded", True)


def _try(
    conn: sqlite3.Connection, found: Action, inp: BaseModel, change: Change, *, watch: bool = False
) -> tuple[BaseModel, list[Row] | None]:
    """Run the action's apply. The rows it changed; None for an action that records none
    and undoes itself, unless they are to be `watch`ed, to say what a proposal would do."""
    if not watch and not _recorded(found):
        with held(conn):
            return found.handler.apply(conn, inp, change), None
    with recording(conn) as record:
        out = found.handler.apply(conn, inp, change)
    return out, record.rows


def _store(
    conn, found: Action, inp: BaseModel, change: Change, rows: list[Row] | None, status: str,
    conversation_id: str | None = None,
) -> str:
    change_id = change.record_id
    pending = status == "pending"
    conn.execute(
        "INSERT INTO change_sets (id, action, input_json, summary, actor, status, decided_at, expires_at, "
        "remember_json, conversation_id, consequence) VALUES (?, ?, ?, ?, ?, ?, "
        "CASE WHEN ? THEN NULL ELSE datetime('now') END, "
        f"CASE WHEN ? THEN datetime('now', '+{store.PENDING_HOURS} hours') END, ?, ?, ?)",
        (change_id, found.name, _dumped(inp), change.summary or found.summary, change.actor, status, pending,
         pending, None if pending else _remembered(change), conversation_id, change.consequence or None),
    )
    store.add_rows(conn, change_id, rows or [])
    _count(conn, change_id, change)
    return change_id


def _dumped(inp: BaseModel) -> str:
    return json.dumps(inp.model_dump(mode="json", by_alias=True), ensure_ascii=False)


def _result(out: BaseModel) -> str:
    """The action's answer as it is kept. What was decided again names payees, and the
    change's own rows already say it."""
    return out.model_dump_json(by_alias=True, exclude={"reevaluated"})


def _count(conn, change_id: str, change: Change) -> None:
    count = change.transactions if change.transactions is not None else store.count_transactions(conn, change_id)
    conn.execute("UPDATE change_sets SET transactions = ? WHERE id = ?", (count, change_id))


# --- is this what was proposed? --------------------------------------------------------


def _shape(entries: list[store.Entry]) -> tuple[Counter, dict]:
    """What a run does, in a form two runs can be compared by: the rows, with ids made anew
    on each run and times of "now" blanked, and apart from them the counters, as what was
    added to each."""
    new_ids = set()
    for entry in entries:
        after = entry.full_after
        if after and "id" in after and (entry.before is None or entry.before.get("id") != after["id"]):
            new_ids.add(after["id"])

    def plain(table: str, row: dict | None, changed: dict | None = None) -> dict | None:
        if row is None:
            return None
        out = {c: v for c, v in row.items() if c not in CLOCK_COLUMNS and c != "rowid"}
        for column in _STAMPED.get(table, ()):
            if changed and column in changed and out.get(column) is not None:
                out[column] = "now"
        return {c: "new" if isinstance(v, str) and v in new_ids else v for c, v in out.items()}

    rows: Counter = Counter()
    counters: dict = {}
    for entry in entries:
        if entry.table in COUNTERS:
            before, after = entry.before or {}, entry.full_after or {}
            for column in COUNTERS[entry.table]:
                counters[entry.table, key_json(entry.key), column] = after.get(column, 0) - before.get(column, 0)
            continue
        rows[json.dumps(
            [entry.table, plain(entry.table, entry.key), plain(entry.table, entry.before),
             plain(entry.table, entry.full_after, entry.after)],
            sort_keys=True, default=repr)] += 1
    return rows, counters


def _as_proposed(proposed: list[store.Entry], rows: list[Row], left_out: frozenset[str]) -> bool:
    """Would these writes be the proposed ones, less the transactions left out?"""
    kept = [e for e in proposed if not left_out.intersection(e.transaction_ids())]
    want, counted = _shape(kept)
    got, counts = _shape([store.Entry.of(r) for r in rows])
    if want != got:
        return False
    if not left_out:
        return counts == counted
    return all(0 <= n <= counted.get(key, 0) for key, n in counts.items())


def _proposed_ids(entries: list[store.Entry]) -> set[str]:
    return {tid for e in entries if e.table not in COUNTERS for tid in e.transaction_ids()}


def apply_now(conn: sqlite3.Connection, name: str, data=None, actor: str = "ui") -> tuple[BaseModel, str | None]:
    """Make a change in one transaction: (the action's Output, the change's id). The id is
    None when nothing changed, and then nothing is stored. Raises ActionError."""
    _check_actor(actor)
    found = _writer(name)
    if found.outside:
        raise TypeError(f"{name} can only be proposed and approved")
    inp = parse_input(found, data)
    change = Change(actor)
    with write_transaction(conn):
        out, rows = _try(conn, found, inp, change)
        if rows is None or rows:
            change.id = _store(conn, found, inp, change, rows, "applied")
            store.prune(conn)
            _withdraw_overtaken(conn, change.id)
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
        if change.id is not None:
            with write_transaction(conn):
                _withdraw_overtaken(conn, change.id)
    except Exception:
        logger.exception("follow-up of change %s (%s) failed", change.id, found.name)
    finally:
        if conn.in_transaction:
            conn.rollback()


def _check_actor(actor: str) -> None:
    """Who asks decides what permissions, limits and records apply, so it is never guessed."""
    if actor not in ("ui", "chat") and not (actor.startswith("mcp:") and actor[len("mcp:"):].strip()):
        raise ActionError("invalid_input", "A change is asked for by the app, the chat or a named assistant.")


# --- propose ---------------------------------------------------------------------------


def propose(
    conn: sqlite3.Connection, name: str, data=None, actor: str = "ui", conversation_id: str | None = None,
) -> tuple[BaseModel | None, str | None]:
    """Try a change out, roll it back and keep it as pending: (Output, id). The id is None
    when it would change nothing. An outside action is only described, and has no Output.
    Raises ActionError."""
    out, change_id, _ = _propose(conn, _writer(name), data, actor, conversation_id, use_permission=False)
    return out, change_id


def _propose(conn, found: Action, data, actor: str, conversation_id: str | None, *, use_permission: bool):
    """(Output, id, covered): `covered` when a permission will approve it."""
    _check_actor(actor)
    inp = parse_input(found, data)
    change = Change(actor, proposing=True)
    origin = permissions.origin_of(actor)
    with ledger_write(), write_transaction(conn):
        store.prune(conn)
        conn.execute("SAVEPOINT fc_propose")
        out = rows = None
        relabels = False
        try:
            if found.outside:
                with held(conn):
                    found.handler.describe(conn, inp, change)
            else:
                out, rows = _try(conn, found, inp, change, watch=True)
                relabels = _may_relabel(conn, found, inp, change, rows)
        except MonthConflict as error:
            raise ActionError("conflict", error.detail) from error
        conn.execute("ROLLBACK TO fc_propose")
        conn.execute("RELEASE fc_propose")
        if rows is not None and not rows and _recorded(found):
            return out, None, False
        covered = False
        if origin != "ui":
            entries = [store.Entry.of(row) for row in rows or []]
            # A subcategory's new name showing on its labels is one change, not hundreds.
            _refuse_too_large(change, [e for e in entries if not e.name_only])
            covered = use_permission and not found.outside \
                and permissions.covers(conn, found.name, origin, conversation_id, entries)
            if not covered:
                _refuse_too_many(conn, origin)
        change.id = _store(conn, found, inp, change, rows, "pending", conversation_id)
        if relabels:  # kept where an applied change keeps what its undo needs, which replaces it
            conn.execute(
                "UPDATE change_sets SET remember_json = ? WHERE id = ?",
                (json.dumps({"relabels": True}), change.id))
    return out, change.id, covered


def _may_relabel(conn, found: Action, inp: BaseModel, change: Change, rows: list[Row]) -> bool:
    """Could approving this lead the app to decide other transactions again? Asked while
    the change is tried out, so what it teaches is in place."""
    if change.quiet or getattr(found.handler, "follow_up", None) is None:
        return False
    if found.name.endswith("_policy"):
        return True  # its follow-up decides again what the rule covers or covered
    # Any other delete only gives labels back to be checked: nothing similar is decided from it.
    if found.name.startswith("delete_"):
        return False
    if getattr(inp, "how", None) == "new" and inp.source != "manual":
        return False
    taught = sorted({
        tid for e in map(store.Entry.of, rows) if e.table == "annotations" and e.after is not None
        for tid in e.transaction_ids()})
    if not taught:
        return False
    # As the follow-ups search: a confirm looks around each payment, the rest around one or
    # by payee.
    groups = [[t] for t in taught] if found.name == "confirm_guess" else [taught]
    if any(set(reevaluation_candidates(conn, group)) - set(taught) for group in groups):
        return True
    # A payment with no vector yet gets one after the approval, and may then be found to be
    # near a guess that has one.
    if len(taught) > 1 or settings.embedding_provider == "none" or stored_embedding(conn, taught[0]) is not None:
        return False
    return conn.execute(
        "SELECT 1 FROM annotations a JOIN embedding_meta e ON e.transaction_id = a.transaction_id "
        f"WHERE a.source IN ({','.join('?' * len(GUESS_SOURCES))}) AND a.confidence < ? AND a.transaction_id != ? LIMIT 1",
        (*GUESS_SOURCES, get_confidence_threshold(conn), taught[0])).fetchone() is not None


def replace_earlier(conn: sqlite3.Connection, change_id: str, earlier: Collection[str]) -> None:
    """End those of the `earlier` requests that the waiting `change_id` decides all of again:
    the person corrected them, and only the new one is meant."""
    with ledger_write(), write_transaction(conn):
        decides = {
            (e.table, key_json(e.key)): e.watched
            for e in store.entries_of(conn, change_id) if e.table not in COUNTERS}
        for (old,) in conn.execute(
            "SELECT id FROM change_sets WHERE status = 'pending' AND id != ? "
            "AND id IN (SELECT value FROM json_each(?))", (change_id, json.dumps(list(earlier))),
        ).fetchall():
            entries = [e for e in store.entries_of(conn, old) if e.table not in COUNTERS]
            if entries and all(e.watched <= decides.get((e.table, key_json(e.key)), set()) for e in entries):
                _withdraw(conn, old, _REPLACED, {"replaced": True})


def _withdraw_overtaken(conn: sqlite3.Connection, change_id: str) -> None:
    """End each waiting request about a row that this change has just made different: what it
    showed is no longer so, and approving it would be refused."""
    touched = store.entries(
        conn, "s.status = 'pending' AND EXISTS (SELECT 1 FROM change_log mine WHERE mine.change_set_id = ? "
        "AND mine.table_name = l.table_name AND mine.row_id = l.row_id)", (change_id,))
    for waiting in {e.change_set_id for e in touched if e.table not in COUNTERS and _moved(conn, e)}:
        _withdraw(conn, waiting, _NOT_PENDING["stale"])


def _moved(conn: sqlite3.Connection, entry: store.Entry) -> bool:
    """Is the row no longer as the proposal found it?"""
    now, then = read_row(conn, entry.table, entry.key), entry.before
    if now is None or then is None:
        return now is not then
    return any(not same(now[c], then[c]) for c in then if c in now and c not in CLOCK_COLUMNS)


def _withdraw(conn: sqlite3.Connection, change_id: str, why: str, remember: dict | None = None) -> None:
    store.drop_rows(conn, change_id)
    conn.execute(
        "UPDATE change_sets SET status = 'stale', decided_at = datetime('now'), error = ?, remember_json = ? "
        "WHERE id = ?", (why, json.dumps(remember) if remember else None, change_id))


def _refuse_too_large(change: Change, entries: list[store.Entry]) -> None:
    count = change.transactions if change.transactions is not None else len(_proposed_ids(entries))
    if count > MAX_TRANSACTIONS:
        raise ActionError(
            "invalid_input",
            f"That would change {count} transactions, and one request can change at most {MAX_TRANSACTIONS}. "
            "Narrow it down (one payee, one month) and ask in parts, or make this change in the app.")


def _refuse_too_many(conn: sqlite3.Connection, origin: str) -> None:
    actors = "mcp:%" if origin == "mcp" else origin
    waiting = conn.execute(
        "SELECT COUNT(*) FROM change_sets WHERE status = 'pending' AND actor LIKE ?", (actors,)).fetchone()[0]
    if waiting >= MAX_WAITING:
        raise ActionError(
            "conflict",
            f"{waiting} changes are already waiting for approval in Unomic. "
            "Approve or decline some there before asking for more.")


@dataclass(frozen=True)
class Submitted:
    status: str  # "waiting", "applied" or "unchanged"
    change_id: str | None
    summary: str
    output: BaseModel | None = None
    request: str | None = None  # the summary as an instruction, while it waits


def propose_or_apply(
    conn: sqlite3.Connection, name: str, data=None, *, actor: str, conversation_id: str | None = None,
) -> Submitted:
    """What an agent's write does: propose it, and approve it at once when a permission
    covers it. Raises ActionError."""
    found = _writer(name)
    out, change_id, covered = _propose(conn, found, data, actor, conversation_id, use_permission=True)
    if change_id is None:
        return Submitted("unchanged", None, "", out)
    status = "waiting"
    if covered:
        decided = _decide(conn, change_id, True, by="permission")
        if decided.status == "applied":
            status, out = "applied", decided.output
    summary = conn.execute("SELECT summary FROM change_sets WHERE id = ?", (change_id,)).fetchone()[0]
    if status != "waiting":
        return Submitted(status, change_id, summary, out)
    from finance_copilot.changes.view import as_request  # view imports this module

    return Submitted(status, change_id, summary, None, as_request(summary))


# --- decide ----------------------------------------------------------------------------


def decide(
    conn: sqlite3.Connection, change_id: str, approve: bool, *, without: Collection[str] = (),
    remember: str | None = None,
) -> Decided:
    """The person's answer to a pending change. `without` leaves those transactions as they
    are (actions with `leave_out`); `remember` ("always") also gives a
    permission. Raises ActionError: `not_found`; `invalid_input` when `without` or `remember`
    is not allowed, and then the change still waits; `conflict` when it cannot be decided,
    went stale, or (an outside action) did not finish."""
    return _decide(conn, change_id, approve, without=frozenset(without), remember=remember, by="person")


def _decide(
    conn, change_id: str, approve: bool, *, by: str, without: frozenset[str] = frozenset(),
    remember: str | None = None,
) -> Decided:
    if remember is not None and not approve:
        raise ActionError("invalid_input", "Only an approval can be remembered.")
    claimed: list[str] = []
    try:
        return _decide_and_run(
            conn, change_id, approve, by=by, without=without, remember=remember, claimed=claimed)
    finally:
        # Only the call that claimed it: a second click must not end the first one's claim.
        _RUNNING.difference_update(claimed)  # an outside action's record says how it ended


def _decide_and_run(
    conn, change_id: str, approve: bool, *, by: str, without: frozenset[str], remember: str | None,
    claimed: list[str],
) -> Decided:
    out = found = inp = change = None
    conflict = None
    # Not held over `perform`, which may take the whole turn, nor over the follow-up.
    with ledger_write(), write_transaction(conn):
        store.prune(conn)
        row = conn.execute("SELECT * FROM change_sets WHERE id = ?", (change_id,)).fetchone()
        if row is None:
            raise ActionError("not_found", "There is no such change.")
        status = row["status"]
        if status != "pending":
            conflict = _why_not(row)
        elif not approve:
            status = "cancelled"
            store.drop_rows(conn, change_id)
            _close(conn, change_id, status, by)
        else:
            found = _writer(row["action"])
            inp = parse_input(found, json.loads(row["input_json"]))
            change = Change(row["actor"])
            # A restore point saved on the way names this change.
            change.id = change.record_id = change_id
            origin = permissions.origin_of(row["actor"])
            if remember is not None:
                said = permissions.refusal(found.name, origin)
                if said:
                    raise ActionError("invalid_input", said)
            proposed = store.entries_of(conn, change_id)
            if without:
                inp = _narrowed(conn, found, inp, proposed, without)
                change.left_out = without
            if by == "permission" and not permissions.covers(
                    conn, found.name, origin, row["conversation_id"], proposed):
                return Decided(change_id, "pending")  # revoked meanwhile: it waits for the person
            if found.outside:
                # The claim: nobody else runs it, and if this process dies it reads as unfinished.
                _RUNNING.add(change_id)
                claimed.append(change_id)
                conn.execute("UPDATE change_sets SET error = ? WHERE id = ?", (_INTERRUPTED, change_id))
                _close(conn, change_id, "cancelled", by)
            else:
                status, out, conflict = _apply_pending(conn, found, inp, change, proposed, row, remember, without)
                _close(conn, change_id, status, by)
                if status == "applied":
                    _withdraw_overtaken(conn, change_id)
    # Raised after the commit, which records that it lapsed or went stale.
    if conflict:
        raise ActionError("conflict", conflict)
    if found is None:
        return Decided(change_id, status)  # declined
    if found.outside:
        return _perform(conn, found, inp, change, row, by)
    _follow_up(conn, found, inp, out, change)
    if getattr(found.handler, "follow_up", None) is not None:
        with write_transaction(conn):
            conn.execute(
                "UPDATE change_sets SET result_json = ? WHERE id = ? AND status = 'applied' AND NOT forgotten",
                (_result(out), change_id))
    return Decided(change_id, status, out)


def _close(conn, change_id: str, status: str, by: str) -> None:
    conn.execute(
        "UPDATE change_sets SET status = ?, decided_at = datetime('now'), decided_by = ? WHERE id = ?",
        (status, by, change_id))


def _why_not(row: sqlite3.Row) -> str:
    """Why a change that is not waiting cannot be decided."""
    if row["id"] in _RUNNING:
        return "That change is being made now."
    if row["status"] == "cancelled" and row["error"]:
        return f"That change was tried and didn't finish. {row['error']}"
    return _NOT_PENDING[row["status"]]


def _narrowed(conn, found: Action, inp: BaseModel, proposed: list[store.Entry], without: frozenset[str]) -> BaseModel:
    if not found.can_leave_out:
        raise ActionError("invalid_input", "This change is all or nothing: approve it or decline it.")
    ids = _proposed_ids(proposed)
    if without - ids:
        raise ActionError("invalid_input", "Only transactions this change would touch can be left out.")
    for group in store.tied(proposed):
        if group & without and group - without:
            names = [
                in_summary(payee_of(conn, tid)) if read_row(conn, "transactions", {"id": tid}) else "a deleted one"
                for tid in sorted(group)]
            raise ActionError(
                "invalid_input",
                f"{' and '.join(names)} are the two sides of one transfer: leave both in or both out.",
                transactions=sorted(group))
    if ids <= without:
        raise ActionError("invalid_input", "Leave at least one transaction in, or decline the change.")
    return found.handler.leave_out(inp, set(without))


def _apply_pending(
    conn, found: Action, inp: BaseModel, change: Change, proposed: list[store.Entry], row: sqlite3.Row,
    remember: str | None, without: frozenset[str],
):
    """(status, Output, what to say when it went stale)."""
    # A proposal that taught nothing still does, however few payees are left of it.
    change.quiet = any(e.table == "annotations" and (e.full_after or {}).get("no_teach") for e in proposed)
    conn.execute("SAVEPOINT fc_decide")
    why = None
    try:
        out, rows = _try(conn, found, inp, change, watch=True)
        fresh = _as_proposed(proposed, rows, change.left_out) \
            and (bool(without) or (change.summary or found.summary) == row["summary"])
    except (ActionError, MonthConflict) as error:
        fresh, why = False, getattr(error, "message", None) or getattr(error, "detail", None)
    except sqlite3.IntegrityError as error:
        if str(error) != "month_closed":
            raise
        fresh = False
    if not fresh:
        conn.execute("ROLLBACK TO fc_decide")
        conn.execute("RELEASE fc_decide")
        store.drop_rows(conn, change.id)
        said = clean_text(why, SUMMARY_LENGTH) if why else _NOT_PENDING["stale"]
        conn.execute("UPDATE change_sets SET error = ? WHERE id = ?", (said, change.id))
        return "stale", None, said
    if without:  # told to the assistant that asked, so it does not take them for forgotten
        change.remember["left_out"] = sorted(without)
    if remember is not None:
        origin = permissions.origin_of(change.actor)
        if not permissions.grant(conn, found.name, origin, proposed):
            raise ActionError("invalid_input", "This change is not to one payee or thing, so it asks every time.")
    _save_point(conn, found, change, row["summary"])
    conn.execute("RELEASE fc_decide")
    store.drop_rows(conn, change.id)
    if _recorded(found):
        store.add_rows(conn, change.id, rows)
    conn.execute(
        "UPDATE change_sets SET summary = ?, remember_json = ?, input_json = ?, result_json = ? WHERE id = ?",
        (change.summary or found.summary, _remembered(change), _dumped(inp), _result(out), change.id))
    _count(conn, change.id, change)
    return "applied", out, None


def _save_point(conn: sqlite3.Connection, found: Action, change: Change, summary: str) -> None:
    """A restore point before every heavy change, and before the day's first change that did
    not come from the interface. Called before the change is committed, so the copy is of
    the ledger without it. An action that saves its own is left to it."""
    if getattr(found.handler, "saves_point", False):
        return
    if found.tier == "heavy":
        create_restore_point(conn, reason="heavy", label=f"Before: {summary}", change_id=change.id)
    elif change.actor != "ui" and not _saved_today(conn, change.id):
        create_restore_point(
            conn, reason="assistant_day", label="Before the first change by an assistant that day")


def _saved_today(conn: sqlite3.Connection, change_id: str) -> bool:
    """Is there already a way back to before today's first assistant change? Another such
    change was made today, or the point was saved for one that then did not happen."""
    if conn.execute(
        "SELECT 1 FROM change_sets WHERE status IN ('applied', 'reverted') AND actor != 'ui' AND id != ? "
        "AND date(decided_at, 'localtime') = date('now', 'localtime') LIMIT 1", (change_id,)
    ).fetchone() is not None:
        return True
    today = datetime.now().astimezone().date()
    return any(
        point["reason"] == "assistant_day"
        and datetime.fromisoformat(point["created_at"]).replace(tzinfo=timezone.utc).astimezone().date() == today
        for point in list_restore_points())


def _perform(conn, found: Action, inp: BaseModel, change: Change, row: sqlite3.Row, by: str) -> Decided:
    """Run a claimed outside action and write down how it ended."""
    change_id = change.id
    out = failure = None
    try:
        with write_transaction(conn):
            _save_point(conn, found, change, row["summary"])
        out = found.handler.perform(conn, inp, change)
        if conn.in_transaction:
            conn.commit()
    except Exception as error:
        if isinstance(error, (ActionError, MonthConflict, HTTPException)):  # a refusal, in words
            said = getattr(error, "message", None) or getattr(error, "detail", None)
            logger.warning("change %s (%s) was not made: %s", change_id, found.name, said)
        else:
            logger.exception("change %s (%s) did not finish", change_id, found.name)
        moved = getattr(error, "code", None) == "stale"
        conn.rollback()
        said = getattr(error, "message", None) or getattr(error, "detail", None)
        if said is None and isinstance(error, RestorePointError):
            said = str(error)
        failure = said if isinstance(said, str) else _HALF_DONE
    ended = "stale" if failure and moved else "cancelled" if failure else "applied"
    _record_outcome(conn, found, change, row, by, out, failure, ended)
    if failure:
        raise ActionError("conflict", failure)
    return Decided(change_id, "applied", out)


def _record_outcome(
    conn, found: Action, change: Change, row: sqlite3.Row, by: str, out, failure, status: str,
) -> None:
    with write_transaction(conn):
        if conn.execute("SELECT 1 FROM change_sets WHERE id = ?", (change.id,)).fetchone() is None:
            # The action replaced or emptied the ledger. What happened is written again,
            # with nothing of what the ledger held. Of the answer, only the fields the action
            # names as safe to keep are.
            said = {name: getattr(out, name) for name in getattr(found.handler, "keeps", ()) if out is not None}
            conn.execute(
                "INSERT INTO change_sets (id, action, input_json, summary, actor, status, decided_at, "
                "conversation_id, decided_by, error, result_json) "
                "VALUES (?, ?, '{}', ?, ?, ?, datetime('now'), ?, ?, ?, ?)",
                (change.id, found.name, found.summary, change.actor, status, row["conversation_id"], by, failure,
                 json.dumps(said) if said else None))
            return
        conn.execute(
            "UPDATE change_sets SET status = ?, decided_at = datetime('now'), error = ?, result_json = ?, "
            "summary = ? WHERE id = ?",
            (status, failure, None if out is None else _result(out), change.summary or row["summary"], change.id))


def running(change_id: str) -> bool:
    return change_id in _RUNNING
