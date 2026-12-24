"""A file ledger with payees, for the approval, permission and bulk guard tests."""
from __future__ import annotations

from changes_helpers import ledger

from finance_copilot.changes import permissions
from finance_copilot.changes.store import Entry

# transaction id -> (payee key, direction)
PAYEES = {"t1": "SHOP ONE", "t2": "OWN", "t3": "DINNER", "u1": "OWN", "u2": "FRIEND"}


def allowed(conn, name="add_note", origin="mcp", transaction_id="t1") -> None:
    """A standing permission for `name`, for the payee of one transaction."""
    key = {"id": transaction_id}
    entry = Entry("transactions", key, {**key, "user_note": None}, {"user_note": "x"})
    assert permissions.grant(conn, name, origin, None, [entry])
    conn.commit()


def payee_ledger(path: str = ":memory:", extra: tuple = ()):
    """changes_helpers.ledger with a payee on every transaction. `extra` adds
    (id, payee key, note) debit rows of 10.0 in November."""
    conn = ledger(path)
    for tid, key in PAYEES.items():
        conn.execute("UPDATE transactions SET counterparty_key = ? WHERE id = ?", (key, tid))
    for tid, key, text in extra:
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, "
            "counterparty_key) VALUES (?, 's1', '2026-11-04', 10.0, 'debit', ?, ?)", (tid, text, key))
    conn.commit()
    return conn
