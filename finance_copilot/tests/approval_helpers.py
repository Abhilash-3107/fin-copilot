"""A file ledger with payees, for the approval, permission and bulk guard tests."""
from __future__ import annotations

from changes_helpers import ledger

from finance_copilot.changes import permissions, store
from finance_copilot.changes.store import Entry

# transaction id -> (payee key, direction)
PAYEES = {"t1": "SHOP ONE", "t2": "OWN", "t3": "DINNER", "u1": "OWN", "u2": "FRIEND"}


def allowed(conn, name="add_note", origin="mcp", transaction_id="t1") -> None:
    """A standing permission for `name`, for the payee of one transaction."""
    key = {"id": transaction_id}
    entry = Entry("transactions", key, {**key, "user_note": None}, {"user_note": "x"})
    assert permissions.grant(conn, name, origin, [entry])
    conn.commit()


def allowed_before(conn, change_id: str, conversation_id: str | None = None) -> None:
    """What an Ask Solon change asks for, always allowed as an earlier version let the person do,
    in one conversation or all. Ask Solon is given no new permission, and keeps the ones it has."""
    row = conn.execute("SELECT action, actor FROM change_sets WHERE id = ?", (change_id,)).fetchone()
    held = {p["id"] for p in permissions.listed(conn)}
    assert permissions.grant(conn, row["action"], permissions.origin_of(row["actor"]), store.entries_of(conn, change_id))
    for permission in permissions.listed(conn):
        if permission["id"] not in held:
            conn.execute("UPDATE assistant_permissions SET conversation_id = ? WHERE id = ?",
                         (conversation_id, permission["id"]))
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
