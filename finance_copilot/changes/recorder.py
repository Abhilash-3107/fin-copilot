"""Record the rows a block of code changes, whoever changes them.

TEMP triggers on the tracked tables call a Python function on this connection with the
exact old values, so a float comes back bit for bit (JSON made by SQLite can round one).
The new values are read from the table when the block ends: a write that a savepoint took
back inside the block then counts for nothing, since the function calls it made cannot be
taken back. TEMP triggers belong to this connection, so another connection's writes are
never recorded, and cascades and SET NULL fire them like any other write.
"""
from __future__ import annotations

import json
import sqlite3
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass

from finance_copilot.changes.rules import CLOCK_COLUMNS, KEYS, ROWID_KEPT, TRACKED
from finance_copilot.db.connection import IN_CHANGE, RECORDING

_FUNCTION = "fc_record"
_OPS = ("insert", "update", "delete")
_ENDED = "a change cannot begin, commit or roll back the transaction it is made in"


class RecorderError(RuntimeError):
    """A programming error in how a change is made."""


@dataclass(frozen=True)
class Row:
    """One row a change touched: the whole row before and after (None: not there)."""

    table: str
    key: dict
    before: dict | None
    after: dict | None

    @property
    def changed(self) -> set[str]:
        before, after = self.before or {}, self.after or {}
        # The rowid is only kept from before, to put a removed row back in its place.
        return {c for c in before.keys() | after.keys() if c != "rowid" and not same(before.get(c), after.get(c))}


def same(a, b) -> bool:
    """Equal and of the same type: 1 is not 1.0 in a stored row."""
    return type(a) is type(b) and a == b


def shape(conn: sqlite3.Connection, table: str) -> tuple[list[str], list[str]]:
    """(columns, key columns) of a table."""
    info = list(conn.execute(f'PRAGMA main.table_info("{table}")'))
    columns = [r[1] for r in info]
    key = list(KEYS.get(table) or [r[1] for r in sorted(info, key=lambda r: r[5]) if r[5]])
    if not key:
        raise RecorderError(f"{table} has no primary key, so its rows cannot be told apart")
    return columns, key


def read_row(conn: sqlite3.Connection, table: str, key: dict) -> dict | None:
    where = " AND ".join(f'"{c}" IS ?' for c in key)
    cursor = conn.execute(f'SELECT * FROM "{table}" WHERE {where}', list(key.values()))
    found = cursor.fetchone()
    return None if found is None else dict(zip([d[0] for d in cursor.description], found, strict=True))


def key_json(key: dict) -> str:
    return json.dumps(key, ensure_ascii=False, sort_keys=True)


class Recording:
    """What one recorded block changed: `rows` once the block has ended."""

    def __init__(self, conn: sqlite3.Connection):
        self._shapes = {table: shape(conn, table) for table in TRACKED}
        # (table, key) -> the row as it was when the block first touched it
        self._before: dict[tuple[str, str], tuple[dict, dict | None]] = {}
        self.rows: list[Row] = []

    def note(self, table: str, op: str, *values) -> None:
        """Called by the triggers: the old row, then the new key."""
        columns, key = self._shapes[table]
        if table in ROWID_KEPT:
            columns = [*columns, "rowid"]
        if op != "insert":
            old = dict(zip(columns, values[: len(columns)], strict=True))
            self._touch(table, {c: old[c] for c in key}, old)
            values = values[len(columns):]
        if op != "delete":
            self._touch(table, dict(zip(key, values, strict=True)), None)

    def _touch(self, table: str, key: dict, before: dict | None) -> None:
        self._before.setdefault((table, key_json(key)), (key, before))

    def triggers(self) -> Iterator[tuple[str, str]]:
        """(name, CREATE statement) of every trigger the recording needs."""
        for table, (columns, key) in self._shapes.items():
            old = [f'OLD."{c}"' for c in columns] + (["OLD.rowid"] if table in ROWID_KEPT else [])
            new = [f'NEW."{c}"' for c in key]
            for op in _OPS:
                values = (old if op != "insert" else []) + (new if op != "delete" else [])
                name = f"fc_record_{op}_{table}"
                yield name, (
                    f'CREATE TEMP TRIGGER {name} AFTER {op.upper()} ON main."{table}" BEGIN '
                    f"SELECT {_FUNCTION}('{table}', '{op}', {', '.join(values)}); END"
                )

    def resolve(self, conn: sqlite3.Connection) -> None:
        """Read what each touched row is now; drop the ones with no difference."""
        for (table, _), (key, before) in self._before.items():
            row = Row(table, key, before, read_row(conn, table, key))
            if (row.before is None) != (row.after is None) or (row.changed - CLOCK_COLUMNS):
                self.rows.append(row)


@contextmanager
def recording(conn: sqlite3.Connection) -> Iterator[Recording]:
    """Record what the block writes to the tracked tables. The caller holds a write
    transaction and commits it; the block must not. Nothing of the recorder outlives the
    block, however it ends."""
    if not conn.in_transaction:
        raise RecorderError("a change is recorded inside a write transaction")
    if id(conn) in IN_CHANGE:
        raise RecorderError("a change is already being recorded on this connection")
    record = Recording(conn)
    triggers = list(record.triggers())
    RECORDING[id(conn)] = record.note
    # Without it, the rows INSERT OR REPLACE removes fire no delete trigger.
    recursive = conn.execute("PRAGMA recursive_triggers").fetchone()[0]
    conn.execute("PRAGMA recursive_triggers=ON")
    try:
        with held(conn):
            for _, create in triggers:
                conn.execute(create)
            yield record
            record.resolve(conn)
    finally:
        for name, _ in triggers:
            conn.execute(f"DROP TRIGGER IF EXISTS temp.{name}")
        RECORDING.pop(id(conn), None)
        conn.execute(f"PRAGMA recursive_triggers={int(recursive)}")


@contextmanager
def held(conn: sqlite3.Connection) -> Iterator[None]:
    """A savepoint inside which write_transaction joins the transaction instead of
    committing it. Anything else that would begin or end a transaction is refused before
    it happens, so a change is never half saved."""
    if id(conn) in IN_CHANGE:
        raise RecorderError("a change is already being made on this connection")
    refused: list[str] = []

    def authorize(action: int, operation: str | None, *_) -> int:
        if action == sqlite3.SQLITE_TRANSACTION:
            refused.append(operation or "")
            return sqlite3.SQLITE_DENY
        return sqlite3.SQLITE_OK

    conn.execute("SAVEPOINT fc_change")
    IN_CHANGE.add(id(conn))
    conn.set_authorizer(authorize)
    try:
        try:
            yield
        except BaseException as error:
            if refused:
                raise RecorderError(_ENDED) from error
            raise
        # The refusal is an ordinary database error, which the block may have swallowed.
        if refused or not conn.in_transaction:
            raise RecorderError(_ENDED)
        conn.execute("RELEASE fc_change")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK TO fc_change")
            conn.execute("RELEASE fc_change")
        raise
    finally:
        _allow_everything(conn)
        IN_CHANGE.discard(id(conn))


def _allow_everything(conn: sqlite3.Connection) -> None:
    if sys.version_info >= (3, 11):
        conn.set_authorizer(None)
    else:  # 3.10 cannot clear one: None would deny everything
        conn.set_authorizer(lambda *_: sqlite3.SQLITE_OK)
