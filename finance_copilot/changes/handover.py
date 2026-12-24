"""A partial undo leaves a row because a later change edited it. That change takes over
this one's `before` for the columns both hold, so that undoing it too does not bring back
a value of an undone change. Columns that count as one (rules.TOGETHER) go over as one,
each to the first later change still applied that holds it. What no later change holds
stays: the person was told it was left.

A transfer's labels, its link and its kept-apart record move together, and only when one
later change takes them all.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Iterable

from finance_copilot.changes import store
from finance_copilot.changes.recorder import key_json, read_row, same
from finance_copilot.changes.rules import CLOCK_COLUMNS, TOGETHER
from finance_copilot.changes.store import PAIRED, Entry

# A set of columns that goes over as one; None is the whole row, which the change added or removed.
Columns = frozenset[str] | None


def hand_over(conn: sqlite3.Connection, change_id: str, units: Iterable[list[Entry]]) -> dict[int, str]:
    """Pass on what the left units hold. {entry id: the change that took its label}."""
    heirs: dict[int, str] = {}
    for members in units:
        steps = {entry.id: _later(conn, change_id, entry) for entry in members}
        transfer = any(entry.table in PAIRED for entry in members)
        together = []
        for entry in members:
            for columns in _groups(entry):
                if transfer and (entry.table in PAIRED or _is_label(entry, columns)):
                    together.append((entry, columns))
                    continue
                step = _holder(steps[entry.id], columns)
                if step is not None and _found(entry, step.before, columns):
                    _give(conn, step, entry, columns)
                    if _is_label(entry, columns):
                        heirs[entry.id] = step.change_set_id
        heirs.update(_give_transfer(conn, together, steps))
    return heirs


def _give_transfer(conn, items: list[tuple[Entry, Columns]], steps: dict) -> dict[int, str]:
    holders = [_holder(steps[entry.id], columns) for entry, columns in items]
    changes = {step.change_set_id for step in holders if step is not None}
    if len(changes) != 1:
        return {}
    heir = changes.pop()
    given = []
    for (entry, columns), step in zip(items, holders, strict=True):
        # The heir may hold other columns of the row; then those move into that entry.
        step = step or next((s for s in steps[entry.id] if s.change_set_id == heir), None)
        state = step.before if step else read_row(conn, entry.table, entry.key)
        if not _found(entry, state, columns):
            return {}
        given.append((entry, columns, step))
    for entry, columns, step in given:
        if step is None and (columns is None or set(entry.after) <= columns):
            conn.execute("UPDATE change_log SET change_set_id = ? WHERE id = ?", (heir, entry.id))
            continue
        _give(conn, step or store.add_entry(conn, heir, Entry(
            entry.table, entry.key, entry.full_after, {}, entry.followed)), entry, columns)
    return {entry.id: heir for entry, columns, _ in given if _is_label(entry, columns)}


def _groups(entry: Entry) -> list[Columns]:
    if entry.before is None or entry.after is None:
        return [None]
    rest = set(entry.watched)
    groups = []
    for together in TOGETHER.get(entry.table, ()):
        if rest & together:
            groups.append(frozenset(rest & together))
            rest -= together
    return groups + [frozenset({column}) for column in sorted(rest)]


def _is_label(entry: Entry, columns: Columns) -> bool:
    return entry.table == "annotations" and (columns is None or "category" in columns)


def _later(conn: sqlite3.Connection, change_id: str, entry: Entry) -> list[Entry]:
    """What later changes still applied hold of the row, the first first."""
    return [
        step for step in store.entries(
            conn, "s.status = 'applied' AND l.change_set_id != ? AND l.table_name = ? AND l.row_id = ? "
            "AND l.id > ?", (change_id, entry.table, key_json(entry.key), entry.id))
        if not step.name_only
    ]


def _holder(steps: list[Entry], columns: Columns) -> Entry | None:
    return next(
        (s for s in steps if columns is None or s.before is None or s.after is None or s.watched & columns), None)


def _found(entry: Entry, state: dict | None, columns: Columns) -> bool:
    """Is `state` (None: no row) what `entry` left, so that nothing has come between?"""
    full = entry.full_after
    if columns is None:
        return entry.as_left(state)
    if state is None:
        return False
    if state.get("subcategory_id") is not None and state.get("subcategory_id") == full.get("subcategory_id"):
        columns = columns - {"subcategory"}
    return all(same(state[c], full[c]) for c in columns if c in state and c in full)


def _give(conn: sqlite3.Connection, step: Entry, entry: Entry, columns: Columns) -> None:
    """Make `step` start where `entry` did, in these columns."""
    full_after = step.full_after
    if columns is None:
        before = entry.before
    else:
        if _is_label(entry, columns):
            columns = columns | CLOCK_COLUMNS  # when it was given goes with the label
        before = {**step.before, **{c: entry.before[c] for c in columns if c in entry.before}}
    store.save_entry(conn, step, before, full_after)
    step.before, step.after = before, full_after  # for the next group given to it
