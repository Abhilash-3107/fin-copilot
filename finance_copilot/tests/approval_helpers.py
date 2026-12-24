"""A file ledger with payees, for the approval, permission and bulk guard tests."""
from __future__ import annotations

from changes_helpers import ledger

# transaction id -> (payee key, direction)
PAYEES = {"t1": "SHOP ONE", "t2": "OWN", "t3": "DINNER", "u1": "OWN", "u2": "FRIEND"}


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
