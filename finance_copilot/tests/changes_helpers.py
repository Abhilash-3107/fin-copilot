"""A small ledger and a way to make any edit as a change, for the change set tests."""
from __future__ import annotations

from collections.abc import Callable

import pytest
from pydantic import BaseModel

from finance_copilot import changes
from finance_copilot.actions import registry
from finance_copilot.changes.rules import CLOCK_COLUMNS, COUNTERS, TRACKED
from finance_copilot.db.connection import get_migrated_db

STEPS: dict[str, Callable] = {}


class _Edit:
    """Runs the step a test registered by name, so its input stays plain JSON."""

    class Input(registry.ActionInput):
        step: str

    class Output(BaseModel):
        step: str

    @staticmethod
    def apply(conn, inp, change):
        STEPS[inp.step](conn)
        change.summary = f"Test edit {inp.step}"
        return _Edit.Output(step=inp.step)


@pytest.fixture
def test_actions():
    """Registers `test_edit` (partial) and `test_whole` (all or nothing) for one test."""
    class Whole(_Edit):
        whole = True

    registry.action(name="test_edit", effect="write", summary="Test edit")(_Edit)
    registry.action(name="test_whole", effect="write", summary="Test edit")(Whole)
    yield
    del registry._registry["test_edit"], registry._registry["test_whole"]
    STEPS.clear()


def edit(conn, step: Callable, *, action: str = "test_edit") -> str | None:
    """Make `step(conn)` as a change; the change's id."""
    name = f"s{len(STEPS)}"
    STEPS[name] = step
    return changes.apply_now(conn, action, {"step": name})[1]


def sql(*statements) -> Callable:
    """A step that runs statements, each a string or (string, parameters)."""
    def step(conn):
        for one in statements:
            conn.execute(*((one,) if isinstance(one, str) else one))
    return step


def followed(conn, change_id: str) -> str:
    """Mark a change's rows as follow-up work: decisions made because of an edit."""
    conn.execute("UPDATE change_log SET followed = 1 WHERE change_set_id = ?", (change_id,))
    conn.commit()
    return change_id


def ledger(path: str = ":memory:"):
    """Two accounts, five payments, no labels."""
    conn = get_migrated_db(path)
    conn.execute("INSERT INTO accounts (id, bank_name, account_ref) VALUES ('a1', 'kotak', '1111222233')")
    conn.execute("INSERT INTO accounts (id, bank_name, account_ref) VALUES ('a2', 'hdfc', '9999888877')")
    for sid, account in (("s1", "a1"), ("s2", "a2")):
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
            "VALUES (?, 'kotak', '1', '2026-10', ?)", (sid, account))
    for tid, sid, day, amount, direction, text in (
        ("t1", "s1", "2026-10-05", 100.1, "debit", "SHOP ONE"),
        ("t2", "s1", "2026-10-06", 5000.0, "debit", "TO OWN ACCOUNT"),
        ("t3", "s1", "2026-11-03", 600.33, "debit", "DINNER"),
        ("u1", "s2", "2026-10-07", 5000.0, "credit", "FROM OWN ACCOUNT"),
        ("u2", "s2", "2026-10-08", 0.1 + 0.2, "credit", "PAID BACK"),
    ):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
            "VALUES (?, ?, ?, ?, ?, ?)", (tid, sid, day, amount, direction, text))
    conn.commit()
    return conn


def category_id(conn, name: str) -> str:
    return conn.execute("SELECT id FROM categories WHERE name = ? AND parent_id IS NULL", (name,)).fetchone()[0]


def label(tid: str, category: str, source: str = "llm", confidence: float = 0.6, **more) -> tuple:
    """(statement, parameters) that labels a payment."""
    row = {"id": f"ann-{tid}", "transaction_id": tid, "category": category, "source": source,
           "confidence": confidence, "tags": "[]", **more}
    return (
        f"INSERT INTO annotations ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
        list(row.values()),
    )


def dump(conn) -> dict:
    """Every tracked table, row for row, clock columns aside."""
    out = {}
    for table in TRACKED:
        rows = [
            {k: v for k, v in dict(r).items() if k not in CLOCK_COLUMNS}
            for r in conn.execute(f"SELECT * FROM {table}")
        ]
        if table in COUNTERS:
            rows = [r for r in rows if any(r[c] for c in COUNTERS[table])]
        out[table] = sorted(rows, key=repr)
    return out


def one(conn, query: str, *params):
    return conn.execute(query, params).fetchone()[0]
