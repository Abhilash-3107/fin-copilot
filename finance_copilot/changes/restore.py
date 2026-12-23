"""Undo: put back what is still as the change left it, leave what was edited since.

The work is done in units. Everything a change did to one transaction is a unit, two linked
transactions are one, and any other row is its own. A unit goes back whole or is left
whole, in its own savepoint. Units are tried until none more goes back, so a row that others
depend on follows them whatever the order. Counters are subtracted, never compared.

A label a change left, which the machine then decided again in a later change, is handed
on: that later change takes over this one's `before`, so undoing it puts the first label back.
"""
from __future__ import annotations

import json
import logging
import sqlite3
from dataclasses import dataclass, field

from finance_copilot.actions import ActionError, get_action
from finance_copilot.actions.registry import Action
from finance_copilot.changes import store
from finance_copilot.changes.recorder import held, key_json, read_row, same, shape
from finance_copilot.changes.rules import CLOCK_COLUMNS, COUNTERS
from finance_copilot.changes.store import Entry
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.common import parse_string_list
from finance_copilot.db.queries.groups import find_group_by_name
from finance_copilot.db.queries.months import month_label
from finance_copilot.db.queries.people import find_duplicate_person
from finance_copilot.pipeline.sources import MACHINE_SOURCES

logger = logging.getLogger(__name__)


@dataclass
class Undone:
    """What an undo did. `restored` counts rows put back and `handed_on` labels a later
    change took over; `left` is what stayed, each {transaction_id, name, why}.
    `taught` is [(transaction, category)]: the person's own labels the undo took away, given
    at `since`. `extra` is for an action with its own undo."""

    change_id: str
    restored: int = 0
    handed_on: int = 0
    transactions: list[str] = field(default_factory=list)
    left: list[dict] = field(default_factory=list)
    since: str | None = None
    taught: list[tuple[str, str]] = field(default_factory=list)
    extra: dict = field(default_factory=dict)


@dataclass(frozen=True)
class Record:
    """A stored change, as an action's own hooks see it."""

    id: str
    action: str
    input: dict
    summary: str
    actor: str
    status: str
    transactions: int
    created_at: str
    decided_at: str | None

    @property
    def at(self) -> str:
        """When it was made."""
        return self.decided_at or self.created_at


_USED = "used since"


class _Blocked(Exception):
    """A unit cannot go back."""

    def __init__(self, why: str, month_closed: bool = False):
        super().__init__(why)
        self.why = why
        self.month_closed = month_closed


def record_of(row: sqlite3.Row) -> Record:
    return Record(
        row["id"], row["action"], json.loads(row["input_json"]), row["summary"], row["actor"], row["status"],
        row["transactions"], row["created_at"], row["decided_at"])


def action_of(record: Record) -> Action | None:
    try:
        found = get_action(record.action)
    except ActionError:
        return None
    return found if found.effect == "write" else None


def undo_until(conn: sqlite3.Connection, record: Record) -> str | None:
    """Until when the change can be undone (UTC), None when it cannot be."""
    found = action_of(record)
    if found is None:
        return None
    own = getattr(found.handler, "undo_until", None)
    if own is not None:
        return own(conn, record)
    return conn.execute("SELECT datetime(?, ?)", (record.at, f"+{store.KEEP_MONTHS} months")).fetchone()[0]


def can_undo(conn: sqlite3.Connection, record: Record) -> bool:
    if record.status != "applied":
        return False
    until = undo_until(conn, record)
    return until is not None and until > conn.execute("SELECT datetime('now')").fetchone()[0]


def undo(conn: sqlite3.Connection, change_id: str) -> Undone:
    """Undo a change. Raises ActionError: `not_found`, or `conflict` when nothing is written
    (already undone, too old, a closed month, nothing left to put back). The check and the
    restore are one transaction under the write lock."""
    with write_transaction(conn):
        row = conn.execute("SELECT * FROM change_sets WHERE id = ?", (change_id,)).fetchone()
        if row is None:
            raise ActionError("not_found", "There is no such change.")
        record = record_of(row)
        if record.status == "reverted":
            raise ActionError("conflict", "That change was already undone.")
        if record.status != "applied":
            raise ActionError("conflict", "That change was never made, so there is nothing to undo.")
        found = action_of(record)
        if not can_undo(conn, record):
            raise ActionError("conflict", "That change can't be undone any more.")
        check = getattr(found.handler, "check_undo", None)
        if check is not None:
            check(conn, record)
        own = getattr(found.handler, "undo", None)
        if own is not None:
            with held(conn):
                done = own(conn, record)
        else:
            done = _restore(conn, record, whole=getattr(found.handler, "whole", False))
        conn.execute(
            "UPDATE change_sets SET status = 'reverted', reverted_at = datetime('now') WHERE id = ?", (change_id,))
    _after_undo(conn, found, done)
    return done


def _after_undo(conn: sqlite3.Connection, found: Action, done: Undone) -> None:
    after = getattr(found.handler, "after_undo", None)
    if after is None:
        return
    try:
        after(conn, done)
    except Exception:
        logger.exception("work after undoing change %s (%s) failed", done.change_id, found.name)
    finally:
        if conn.in_transaction:
            conn.rollback()


# --- the generic undo --------------------------------------------------------------------


def _restore(conn: sqlite3.Connection, record: Record, *, whole: bool) -> Undone:
    entries = store.entries_of(conn, record.id)
    counters = [e for e in entries if e.table in COUNTERS]
    units = _units(conn, [e for e in entries if e.table not in COUNTERS])
    references = _references(conn)
    depth = _depths(conn, references)

    done = Undone(record.id, since=record.at)
    restored: list[Entry] = []
    handed: list[Entry] = []
    pending, why = dict(units), {}
    progress = True
    while pending and progress:
        progress = False
        for unit, members in list(pending.items()):
            try:
                put, passed = _restore_unit(conn, record, members, depth, references)
            except _Blocked as blocked:
                why[unit] = blocked
                continue
            restored += put
            handed += passed
            del pending[unit]
            progress = True

    closed = [e for unit, members in pending.items() if why[unit].month_closed for e in members]
    if closed:
        raise _closed_refusal(conn, closed)
    done.left = [item for unit, members in pending.items() for item in _left(conn, members, why[unit].why)]
    if pending and whole:
        raise ActionError(
            "conflict", "Some of this has changed since, so it can't be undone.", left=done.left)
    if units and len(pending) == len(units):
        used = all(blocked.why == _USED for blocked in why.values())
        raise ActionError(
            "conflict",
            "What this added is used now, so it can't be undone." if used
            else "What this changed has been edited since, so there is nothing to undo.",
            left=done.left)

    for entry in counters:
        _subtract(conn, entry)
    for entry in restored:
        if entry.table == "month_closes":
            conn.execute(
                "INSERT INTO month_events (month, event) VALUES (?, ?)",
                (entry.key["month"], "reopen" if entry.before is None else "close"))

    done.restored = len(restored) + len(counters)
    done.handed_on = len(handed)
    done.transactions = sorted({tid for e in restored for tid in e.transaction_ids()})
    done.taught = _taught(restored + handed)
    return done


def _units(conn: sqlite3.Connection, entries: list[Entry]) -> dict:
    root: dict[str, str] = {}

    def find(tid: str) -> str:
        while root.setdefault(tid, tid) != tid:
            root[tid] = tid = root[root[tid]]
        return tid

    for entry in entries:
        ids = entry.transaction_ids()
        for other in ids[1:]:
            root[find(other)] = find(ids[0])
    # A pair the change did not touch still joins the two payments it changed.
    for tid in list(root):
        for a, b in conn.execute(
            "SELECT txn_a, txn_b FROM transaction_links WHERE link_type = 'transfer' AND txn_a = ?", (tid,)
        ):
            if b in root:
                root[find(b)] = find(a)
    units: dict = {}
    for entry in entries:
        ids = entry.transaction_ids()
        unit = ("transaction", find(ids[0])) if ids else (entry.table, key_json(entry.key))
        units.setdefault(unit, []).append(entry)
    return units


def _restore_unit(
    conn, record: Record, members: list[Entry], depth: dict, references: list
) -> tuple[list[Entry], list[Entry]]:
    """Put one unit back: (entries restored, entries handed on). Raises _Blocked, and then
    nothing of the unit has been written."""
    conn.execute("SAVEPOINT fc_unit")
    try:
        plan, passed = [], []
        for entry in members:
            current = read_row(conn, entry.table, entry.key)
            if entry.as_left(current):
                plan.append(entry)
            elif entry.table == "annotations" and _hand_on(conn, record.id, entry, current):
                passed.append(entry)
            else:
                raise _Blocked("edited since")
        # Removals first, referring tables before the ones referred to; then changes; then
        # rows coming back, the other way round.
        plan.sort(key=lambda e: (0, -depth[e.table]) if e.before is None
                  else (2, depth[e.table]) if e.after is None else (1, depth[e.table]))
        try:
            for entry in plan:
                if entry.before is None:
                    _refuse_if_used(conn, entry, references)
                _write(conn, entry)
        except sqlite3.IntegrityError as error:
            if str(error) == "month_closed":
                raise _Blocked("in a closed month", month_closed=True) from error
            raise _Blocked("conflicts with a later change") from error
        for entry in plan:
            if entry.before is not None:
                _refuse_state(conn, entry)
    except BaseException:
        conn.execute("ROLLBACK TO fc_unit")
        conn.execute("RELEASE fc_unit")
        raise
    conn.execute("RELEASE fc_unit")
    return plan, passed


def _write(conn: sqlite3.Connection, entry: Entry) -> None:
    """Take one row back to its `before`."""
    columns, _ = shape(conn, entry.table)
    where = " AND ".join(f'"{c}" IS ?' for c in entry.key)
    if entry.before is None:
        conn.execute(f'DELETE FROM "{entry.table}" WHERE {where}', list(entry.key.values()))
    elif entry.after is None:
        names = [c for c in columns if c in entry.before]
        quoted = ", ".join(f'"{c}"' for c in names)
        conn.execute(
            f'INSERT INTO "{entry.table}" ({quoted}) VALUES ({", ".join("?" * len(names))})',
            [entry.before[c] for c in names])
    else:
        names = [c for c in columns if c in entry.after and c in entry.before]
        assignments = ", ".join(f'"{c}" = ?' for c in names)
        conn.execute(
            f'UPDATE "{entry.table}" SET {assignments} WHERE {where}',
            [entry.before[c] for c in names] + list(entry.key.values()))


def _references(conn: sqlite3.Connection) -> list[tuple[str, str, str, str | None]]:
    """(child table, its column, parent table, parent column) of every foreign key."""
    tables = [r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'")]
    return [
        (table, r["from"], r["table"], r["to"])
        for table in tables for r in conn.execute(f'PRAGMA foreign_key_list("{table}")')
    ]


def _depths(conn: sqlite3.Connection, references: list) -> dict[str, int]:
    """How far down the foreign keys each table sits: a parent is lower than its children."""
    parents: dict[str, set[str]] = {}
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    for child, _, parent, _ in references:
        if child != parent:
            parents.setdefault(child, set()).add(parent)
    found: dict[str, int] = {}

    def depth(table: str, seen: frozenset) -> int:
        if table not in found:
            above = [depth(p, seen | {table}) for p in parents.get(table, ()) if p not in seen]
            found[table] = 1 + max(above, default=-1)
        return found[table]

    return {table: depth(table, frozenset()) for table in tables}


def _refuse_if_used(conn: sqlite3.Connection, entry: Entry, references: list) -> None:
    """A row the change added stays when something refers to it now: deleting it would take
    that along (a cascade) or leave it pointing at nothing."""
    row = read_row(conn, entry.table, entry.key)
    for child, column, parent, to in references:
        if parent != entry.table:
            continue
        value = row[to or shape(conn, parent)[1][0]]
        if conn.execute(f'SELECT 1 FROM "{child}" WHERE "{column}" = ? LIMIT 1', (value,)).fetchone():
            raise _Blocked(_USED)
    # People are tagged on group members by id, in a list: no foreign key says so.
    if entry.table == "people" and any(
        row["id"] in parse_string_list(r[0])
        for r in conn.execute("SELECT people FROM transaction_group_members WHERE people IS NOT NULL")
    ):
        raise _Blocked(_USED)


def _one_account(conn: sqlite3.Connection, a: str, b: str) -> bool:
    return conn.execute(
        "SELECT COUNT(DISTINCT s.account_id) = 1 AND COUNT(s.account_id) = 2 FROM transactions t "
        "JOIN statements s ON s.id = t.statement_id WHERE t.id IN (?, ?)", (a, b)
    ).fetchone()[0] == 1


def _refuse_state(conn: sqlite3.Connection, entry: Entry) -> None:
    """Refuse a restored row that makes something the app itself refuses to make. The
    database does not check any of these."""
    row = read_row(conn, entry.table, entry.key)
    if row is None:
        return
    if entry.table == "transaction_group_members":
        if conn.execute(
            "SELECT COUNT(*) FROM transaction_group_members WHERE transaction_id = ?", (row["transaction_id"],)
        ).fetchone()[0] > 1:
            raise _Blocked("in another group now")
        for tag in parse_string_list(row["people"]):
            if conn.execute("SELECT 1 FROM people WHERE id = ?", (tag,)).fetchone() is None and conn.execute(
                "SELECT 1 FROM change_log WHERE table_name = 'people' AND row_id = ?", (key_json({"id": tag}),)
            ).fetchone():
                raise _Blocked("a person on it has been removed since")
    elif entry.table == "transaction_links" and row["link_type"] == "transfer":
        for end in (row["txn_a"], row["txn_b"]):
            if conn.execute(
                "SELECT COUNT(*) FROM transaction_links WHERE link_type = 'transfer' AND (txn_a = ? OR txn_b = ?)",
                (end, end),
            ).fetchone()[0] > 1:
                raise _Blocked("paired with another transaction now")
        if _one_account(conn, row["txn_a"], row["txn_b"]):
            raise _Blocked("both sides are in one account now")
    elif entry.table == "statements":
        for link in conn.execute(
            "SELECT l.txn_a, l.txn_b FROM transaction_links l JOIN transactions t ON t.id IN (l.txn_a, l.txn_b) "
            "WHERE l.link_type = 'transfer' AND t.statement_id = ?", (row["id"],)
        ).fetchall():
            if _one_account(conn, link[0], link[1]):
                raise _Blocked("both sides of a transfer would be in one account")
    elif entry.table == "people" and find_duplicate_person(conn, row["name"], row["upi"], row["id"]):
        raise _Blocked("another person has that name now")
    elif entry.table == "transaction_groups" and find_group_by_name(conn, row["name"], row["id"]):
        raise _Blocked("another group has that name now")
    elif entry.table == "categories" and conn.execute(
        "SELECT 1 FROM categories WHERE id != ? AND parent_id IS ? AND fold(name) = fold(?)",
        (row["id"], row["parent_id"], row["name"]),
    ).fetchone():
        raise _Blocked("another category has that name now")


def _hand_on(conn: sqlite3.Connection, change_id: str, entry: Entry, current: dict | None) -> bool:
    """When later changes' machine decisions lead from what this change left to what is
    there now, give the first of them this change's `before`. Only for a label the machine
    decided, or removed: the person's own is never decided again."""
    if entry.full_after is not None and entry.full_after["source"] not in MACHINE_SOURCES:
        return False
    others = store.entries(
        conn, "s.status = 'applied' AND s.id != ? AND l.table_name = 'annotations' AND l.row_id = ?",
        (change_id, key_json(entry.key)))
    first, state = None, entry
    while others:
        step = next(
            (o for o in others if (o.full_after or {}).get("source") in MACHINE_SOURCES and state.as_left(o.before)),
            None,
        )
        if step is None:
            return False
        others.remove(step)
        first, state = first or step, step
        if step.as_left(current):
            break
    else:
        return False

    before = entry.before
    if before is None:
        # The later change will remove the row, so nothing else may have gone into it.
        left = entry.full_after
        if first.before is None or any(
            not same(first.before.get(c), v) for c, v in left.items() if c not in CLOCK_COLUMNS
        ):
            return False
    elif first.before is not None:
        before = {**first.before, **{c: before[c] for c in entry.watched | (CLOCK_COLUMNS & set(before))
                                     if c in before}}
    store.save_entry(conn, first, before, first.full_after)
    return True


def _subtract(conn: sqlite3.Connection, entry: Entry) -> None:
    """Take a change's share back out of one counter row, leaving what others added. The
    row goes when nothing is left on it."""
    columns = COUNTERS[entry.table]
    before, after = entry.before or {}, entry.full_after or {}
    added = {c: after.get(c, 0) - before.get(c, 0) for c in columns}
    current = read_row(conn, entry.table, entry.key)
    where = " AND ".join(f'"{c}" IS ?' for c in entry.key)
    if current is None:
        if any(v < 0 for v in added.values()):
            _write(conn, Entry(entry.table, entry.key, entry.before, None))
        return
    left = {c: max(current[c] - added[c], 0) for c in columns}
    if not any(left.values()):
        conn.execute(f'DELETE FROM "{entry.table}" WHERE {where}', list(entry.key.values()))
        return
    if before and current["updated_at"] == after.get("updated_at"):
        left["updated_at"] = before["updated_at"]
    assignments = ", ".join(f'"{c}" = ?' for c in left)
    conn.execute(
        f'UPDATE "{entry.table}" SET {assignments} WHERE {where}', list(left.values()) + list(entry.key.values()))


def _taught(entries: list[Entry]) -> list[tuple[str, str]]:
    """The labels a change gave as the person's own, which undoing it takes away."""
    taught = []
    for entry in entries:
        after = entry.full_after
        if entry.table == "annotations" and after and after["source"] == "manual" and (
            not entry.before or (entry.before["source"], entry.before["category"]) != ("manual", after["category"])
        ):
            taught.append((after["transaction_id"], after["category"]))
    return taught


def _left(conn: sqlite3.Connection, members: list[Entry], why: str) -> list[dict]:
    from finance_copilot.changes.view import names_of

    return [{**item, "why": why} for item in names_of(conn, members)]


def _closed_refusal(conn: sqlite3.Connection, entries: list[Entry]) -> ActionError:
    ids = sorted({tid for e in entries for tid in e.transaction_ids()})
    marks = ",".join("?" * len(ids))
    found = conn.execute(
        "SELECT MIN(m.month) FROM month_closes m JOIN transactions t ON substr(t.txn_date, 1, 7) = m.month "
        f"WHERE t.id IN ({marks}) OR t.id IN (SELECT o.id FROM transaction_links l JOIN transactions o "
        f"ON o.id IN (l.txn_a, l.txn_b) WHERE l.txn_a IN ({marks}) OR l.txn_b IN ({marks}))", ids * 3
    ).fetchone()[0]
    if found is None:  # a link coming back into a closed month, not there now
        found = conn.execute(
            "SELECT MIN(month) FROM month_closes WHERE month IN "
            f"(SELECT substr(txn_date, 1, 7) FROM transactions WHERE id IN ({marks}))", ids
        ).fetchone()[0]
    named = month_label(found) if found else "A month"
    return ActionError("conflict", f"{named} is closed. Reopen it to undo this.", month=found)
