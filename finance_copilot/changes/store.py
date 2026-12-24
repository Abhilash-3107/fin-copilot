"""The two tables, change_sets and change_log, and how long what is in them is kept.

This module reads and writes rows only. It imports nothing of the actions, so the database
layer can use it (the statement bin does, when a statement is gone for good).
"""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterable
from dataclasses import dataclass

from finance_copilot.changes.recorder import Row, key_json, same
from finance_copilot.changes.rules import CLOCK_COLUMNS, COUNTERS, watched
from finance_copilot.db.queries.transfers import PAIR_SOURCE
from finance_copilot.pipeline.sources import VERIFIED_SOURCES

KEEP_MONTHS = 12
PENDING_HOURS = 24
_ENDED_HOURS = 24  # how long a proposal that came to nothing is kept
_KEPT_SINCE = f"datetime('now', '-{KEEP_MONTHS} months')"
# The tables whose rows are about two transactions.
PAIRED = ("transaction_links", "transfer_unpaired")


@dataclass
class Entry:
    """One changed row as the log holds it. `after` is what changed: the whole row when the
    change added it, None when it removed it."""

    table: str
    key: dict
    before: dict | None
    after: dict | None
    followed: bool = False
    id: int | None = None
    change_set_id: str | None = None

    @classmethod
    def of(cls, row: Row, **more) -> Entry:
        after = row.after
        if row.before is not None and after is not None:
            after = {c: after.get(c) for c in sorted(row.changed)}
        return cls(row.table, row.key, row.before, after, **more)

    @property
    def full_after(self) -> dict | None:
        """The whole row as the change left it."""
        return None if self.after is None else {**(self.before or {}), **self.after}

    @property
    def watched(self) -> set[str]:
        """The columns that must be as the change left them for it to be undone."""
        if self.before is None or self.after is None:
            return set(self.after or self.before or {}) - CLOCK_COLUMNS
        # A column newer than the entry was not part of the change.
        return watched(self.table, set(self.after)) & set(self.before)

    @property
    def name_only(self) -> bool:
        """A label whose subcategory kept its id and was given the name it has now: what a
        rename writes. There is nothing to put back, since the text follows the id."""
        if self.table != "annotations" or self.before is None or self.after is None:
            return False
        return set(self.after) - CLOCK_COLUMNS == {"subcategory"} and self.before["subcategory_id"] is not None

    def as_left(self, row: dict | None) -> bool:
        """Is `row` (None: not there) still as this change left it?"""
        full = self.full_after
        if full is None or row is None:
            return full is None and row is None
        columns = self.watched
        if self.table == "annotations" and row["subcategory_id"] is not None \
                and row["subcategory_id"] == full["subcategory_id"]:
            columns = columns - {"subcategory"}  # the name of that id, whatever it is now
        return all(same(row[c], full[c]) for c in columns if c in row and c in full)

    def transaction_ids(self) -> list[str]:
        data = self.before if self.before is not None else self.after
        if self.table == "transactions":
            return [self.key["id"]]
        if self.table in PAIRED:
            return [data["txn_a"], data["txn_b"]]
        if self.table in ("annotations", "transaction_group_members"):
            return [data["transaction_id"]]
        return []


def tied(proposed: list[Entry]) -> list[set[str]]:
    """Groups of transactions whose writes go together: the two sides of a pair that is
    made, broken or kept apart. One of them cannot be left out without the others."""
    groups: list[set[str]] = []
    for entry in proposed:
        if entry.table in PAIRED:
            joined = set(entry.transaction_ids())
            for group in [g for g in groups if g & joined]:
                joined |= group
                groups.remove(group)
            groups.append(joined)
    return groups


def _dump(row: dict | None) -> str | None:
    return None if row is None else json.dumps(row, ensure_ascii=False)


def _load(text: str | None) -> dict | None:
    return None if text is None else json.loads(text)


def add_rows(conn: sqlite3.Connection, change_id: str, rows: Iterable[Row], *, followed: bool = False) -> None:
    for row in rows:
        add_entry(conn, change_id, Entry.of(row, followed=followed))


def add_entry(conn: sqlite3.Connection, change_id: str, entry: Entry) -> Entry:
    """Store one entry in a change; the entry as stored."""
    ids = entry.transaction_ids()
    entry.id = conn.execute(
        "INSERT INTO change_log (change_set_id, table_name, row_id, transaction_id, before_json, after_json, "
        "followed) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (change_id, entry.table, key_json(entry.key), ids[0] if ids else None,
         _dump(entry.before), _dump(entry.after), int(entry.followed)),
    ).lastrowid
    entry.change_set_id = change_id
    return entry


def give_to_removal(conn: sqlite3.Connection, table: str, row_id: str, entry: Entry) -> None:
    """Give `entry` to the applied change that removed row `row_id` of `table`, so that
    undoing it does what could not be done while the row was gone. Nothing happens when
    no listed change removed it, or it has been given this already."""
    removed = conn.execute(
        "SELECT l.change_set_id FROM change_log l JOIN change_sets s ON s.id = l.change_set_id "
        "WHERE l.table_name = ? AND l.row_id = ? AND l.after_json IS NULL AND s.status = 'applied' "
        "ORDER BY l.id DESC LIMIT 1", (table, key_json({"id": row_id}))).fetchone()
    if removed is not None and conn.execute(
        "SELECT 1 FROM change_log WHERE change_set_id = ? AND table_name = ? AND row_id = ? AND after_json IS ?",
        (removed[0], entry.table, key_json(entry.key), _dump(entry.after))
    ).fetchone() is None:
        add_entry(conn, removed[0], entry)


def link_later(conn: sqlite3.Connection, table: str, key: dict, row: dict, written: dict) -> None:
    """A row went back without its subcategory: undoing what removed it links it again."""
    old = row.get("subcategory_id")
    if old is not None and written.get("subcategory_id") is None:
        give_to_removal(conn, "categories", old, Entry(
            table, key, {**written, "subcategory_id": old}, {"subcategory_id": None}))


def entries(conn: sqlite3.Connection, where: str, params: Iterable = ()) -> list[Entry]:
    """Log entries matching `where` (alias `l`, joined to their set `s`), oldest first."""
    return [
        Entry(r["table_name"], json.loads(r["row_id"]), _load(r["before_json"]), _load(r["after_json"]),
              bool(r["followed"]), r["id"], r["change_set_id"])
        for r in conn.execute(
            "SELECT l.* FROM change_log l JOIN change_sets s ON s.id = l.change_set_id "
            f"WHERE {where} ORDER BY l.id", list(params))
    ]


def entries_of(conn: sqlite3.Connection, change_id: str) -> list[Entry]:
    return entries(conn, "l.change_set_id = ?", (change_id,))


def save_entry(conn: sqlite3.Connection, entry: Entry, before: dict | None, full_after: dict | None) -> None:
    """Rewrite a stored entry to go from `before` to `full_after`; gone when that is
    no difference."""
    if before is None and full_after is None:
        conn.execute("DELETE FROM change_log WHERE id = ?", (entry.id,))
        return
    after = full_after
    if before is not None and full_after is not None:
        after = {c: v for c, v in full_after.items() if c not in before or not same(before[c], v)}
        if not set(after) - CLOCK_COLUMNS:
            conn.execute("DELETE FROM change_log WHERE id = ?", (entry.id,))
            return
    conn.execute(
        "UPDATE change_log SET before_json = ?, after_json = ? WHERE id = ?",
        (_dump(before), _dump(after), entry.id),
    )


def merge_rows(conn: sqlite3.Connection, change_id: str, rows: Iterable[Row]) -> None:
    """Add follow-up work to a set: a row already in it keeps its `before`, and takes only
    what the follow-up itself changed. What someone else wrote to the row in between is
    not this set's."""
    have = {(e.table, key_json(e.key)): e for e in entries_of(conn, change_id)}
    new = []
    for row in rows:
        entry = have.get((row.table, key_json(row.key)))
        if entry is None:
            new.append(row)
        else:
            after = _merged(entry, row)
            if after is not _UNTOUCHED:
                save_entry(conn, entry, entry.before, after)
    add_rows(conn, change_id, new, followed=True)


_UNTOUCHED: dict = {}


def _merged(entry: Entry, row: Row) -> dict | None:
    """The row as the set leaves it once the follow-up's `row` is added to `entry`."""
    mine = entry.full_after
    if row.after is None:
        return None
    if row.before is None:
        return row.after  # the follow-up added it
    if mine is None:
        return _UNTOUCHED  # the set removed it; someone else put it back and it is theirs
    after = {**mine, **{c: row.after[c] for c in row.changed}}
    for column in COUNTERS.get(row.table, ()):
        after[column] = mine[column] + row.after[column] - row.before[column]
    return after


def count_transactions(conn: sqlite3.Connection, change_id: str) -> int:
    return len({tid for entry in entries_of(conn, change_id) for tid in entry.transaction_ids()})


def drop_rows(conn: sqlite3.Connection, change_id: str) -> None:
    conn.execute("DELETE FROM change_log WHERE change_set_id = ?", (change_id,))


def prune(conn: sqlite3.Connection) -> None:
    """Drop what is past its time: changes after twelve months, proposals that came to
    nothing a day after they ended. What was proposed and left undecided for a day lapses.
    The caller commits."""
    conn.execute(
        "DELETE FROM change_log WHERE change_set_id IN (SELECT id FROM change_sets "
        "WHERE status = 'pending' AND expires_at <= datetime('now'))")
    conn.execute(
        "UPDATE change_sets SET status = 'expired', decided_at = expires_at "
        "WHERE status = 'pending' AND expires_at <= datetime('now')")
    old = f"SELECT id FROM change_sets WHERE COALESCE(decided_at, created_at) < {_KEPT_SINCE}"
    conn.execute(f"DELETE FROM change_log WHERE change_set_id IN ({old})")
    conn.execute(f"DELETE FROM change_sets WHERE id IN ({old})")
    conn.execute(
        "DELETE FROM change_sets WHERE status IN ('cancelled', 'stale', 'expired') "
        f"AND decided_at <= datetime('now', '-{_ENDED_HOURS} hours')")


def forget_transactions(conn: sqlite3.Connection, transaction_ids: Iterable[str]) -> None:
    """Drop what the log says about transactions that are gone for good; ids still in the
    ledger are left alone. Of the other side of a pair whose link goes, only the pair's own
    label goes with it: undoing that would make half a pair. A change with no row of the
    ledger left is emptied and marked forgotten. The caller commits."""
    gone = {
        tid for tid in transaction_ids
        if conn.execute("SELECT 1 FROM transactions WHERE id = ?", (tid,)).fetchone() is None
    }
    if not gone:
        return
    paired = ", ".join(f"'{t}'" for t in PAIRED)
    found = [
        entry for entry in entries(conn, f"l.transaction_id IS NOT NULL OR l.table_name IN ({paired})")
        if gone.intersection(entry.transaction_ids())
    ]
    partners = {(e.change_set_id, tid) for e in found if e.table in PAIRED for tid in e.transaction_ids()}
    for change_id in {change_id for change_id, _ in partners}:
        theirs = {tid for owner, tid in partners if owner == change_id and tid not in gone}
        found += [
            e for e in entries_of(conn, change_id)
            if e.table == "annotations" and theirs.intersection(e.transaction_ids()) and _pair_made_it(e)]
    for entry in found:
        conn.execute("DELETE FROM change_log WHERE id = ?", (entry.id,))
    for change_id in {entry.change_set_id for entry in found}:
        left = conn.execute(
            "SELECT 1 FROM change_log WHERE change_set_id = ? AND table_name != 'feedback_stats'", (change_id,)
        ).fetchone()
        if left is None:
            drop_rows(conn, change_id)
            # One still waiting can no longer be approved.
            conn.execute(
                "UPDATE change_sets SET status = 'stale', decided_at = datetime('now') "
                "WHERE id = ? AND status = 'pending'", (change_id,))
            conn.execute(
                "UPDATE change_sets SET forgotten = 1, input_json = '{}', summary = '', remember_json = NULL, "
                "consequence = NULL, result_json = NULL, error = NULL, transactions = 0 WHERE id = ?", (change_id,))
        else:
            conn.execute(
                "UPDATE change_sets SET result_json = NULL, transactions = ? WHERE id = ?",
                (count_transactions(conn, change_id), change_id))


def _pair_made_it(entry: Entry) -> bool:
    """Is this a label the pairing wrote or took away, and not something the person chose?"""
    before, after = entry.before, entry.full_after
    if after is None:
        return before["source"] == PAIR_SOURCE
    return after["source"] == PAIR_SOURCE and (before is None or before["source"] not in VERIFIED_SOURCES)


def clear(conn: sqlite3.Connection) -> None:
    """Forget the list of changes, except the delete of each statement still in the bin:
    that entry is the only way to put the statement back."""
    kept = (
        "SELECT id FROM change_sets WHERE action = 'delete_statement' AND status = 'applied' "
        "AND json_extract(input_json, '$.statement_id') IN (SELECT statement_id FROM statement_bin)")
    conn.execute(f"DELETE FROM change_log WHERE change_set_id NOT IN ({kept})")
    conn.execute(f"DELETE FROM change_sets WHERE id NOT IN ({kept})")


def carry(conn: sqlite3.Connection, rows: Iterable[Row]) -> None:
    """Bring the applied changes that hold a row up to what machine decisions have since
    made of it, so they can still be undone."""
    for row in rows:
        if row.table == "feedback_stats":
            continue
        for entry in entries(
            conn, "s.status = 'applied' AND l.table_name = ? AND l.row_id = ?", (row.table, key_json(row.key))
        ):
            if not entry.as_left(row.before):
                continue
            after = row.after
            if after is not None and entry.after is not None:
                # Only what the change itself holds: another column of the row is not its.
                if not row.changed & entry.watched:
                    continue
                held = entry.watched | CLOCK_COLUMNS
                after = {**entry.full_after, **{c: after.get(c) for c in row.changed & held}}
            save_entry(conn, entry, entry.before, after)
