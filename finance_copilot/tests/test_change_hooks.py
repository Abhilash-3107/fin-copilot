"""The hooks an action has for what the generic undo cannot do."""
from __future__ import annotations

import pytest
from changes_helpers import dump, ledger, one
from pydantic import BaseModel

from finance_copilot import changes
from finance_copilot.actions import ActionError, registry
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries import statement_bin
from finance_copilot.pipeline.pairing import pair_transfers_locked

SEEN: list = []


class _Delete:
    """As delete_statement will be: the bin holds the rows, the log only the statement."""

    recorded = False

    class Input(registry.ActionInput):
        statement_id: str

    class Output(BaseModel):
        pass

    @staticmethod
    def apply(conn, inp, change):
        statement_bin.move_to_bin(conn, inp.statement_id, account_label="Kotak", span="Oct")
        change.summary, change.transactions = "Deleted a statement", 3
        return _Delete.Output()

    @staticmethod
    def undo(conn, record):
        result = statement_bin.put_back(conn, record.input["statement_id"])
        return changes.Undone(record.id, restored=result["payments"], extra=result)

    @staticmethod
    def undo_until(conn, record):
        found = [b for b in statement_bin.list_bin(conn) if b["statement_id"] == record.input["statement_id"]]
        return found[0]["kept_until"] if found else None

    @staticmethod
    def check_undo(conn, record):
        if SEEN == ["busy"]:
            raise ActionError("conflict", "Busy. Try again in a moment.")

    @staticmethod
    def after_undo(conn, undone):
        SEEN.append((undone.extra["payments"], conn.in_transaction))
        with write_transaction(conn), changes.carrying(conn):
            conn.execute("UPDATE transactions SET user_note = 'after' WHERE id = 't1'")
        raise RuntimeError("what comes after never undoes the undo")


@pytest.fixture(autouse=True)
def delete_action():
    registry.action(name="test_delete", effect="write", summary="Delete")(_Delete)
    yield
    del registry._registry["test_delete"]
    SEEN.clear()


def test_an_action_with_its_own_undo():
    conn = ledger()
    with write_transaction(conn):
        pair_transfers_locked(conn)  # as any ledger the app filled: put-back pairs too
    before = dump(conn)
    change = changes.apply_now(conn, "test_delete", {"statement_id": "s1"})[1]
    assert one(conn, "SELECT COUNT(*) FROM change_log") == 0
    listed = changes.list_changes(conn)[0]
    assert (listed["transactions"], listed["can_undo"]) == (3, True)
    assert listed["undo_until"] == statement_bin.list_bin(conn)[0]["kept_until"]

    done = changes.undo(conn, change)
    assert done.restored == 3 and SEEN == [(3, False)]
    assert one(conn, "SELECT user_note FROM transactions WHERE id = 't1'") == "after"
    conn.execute("UPDATE transactions SET user_note = NULL")
    assert dump(conn) == before
    assert changes.list_changes(conn)[0]["status"] == "reverted"


def test_check_undo_refuses_and_nothing_moves():
    conn = ledger()
    change = changes.apply_now(conn, "test_delete", {"statement_id": "s1"})[1]
    SEEN.append("busy")
    with pytest.raises(ActionError, match="Busy"):
        changes.undo(conn, change)
    assert one(conn, "SELECT COUNT(*) FROM statement_bin") == 1


def test_it_cannot_be_undone_once_the_action_says_so():
    conn = ledger()
    change = changes.apply_now(conn, "test_delete", {"statement_id": "s1"})[1]
    conn.execute("DELETE FROM statement_bin")
    conn.commit()
    assert changes.list_changes(conn)[0]["can_undo"] is False
    with pytest.raises(ActionError, match="any more"):
        changes.undo(conn, change)


def test_proposing_it_deletes_nothing():
    conn = ledger()
    before = dump(conn)
    change = changes.propose(conn, "test_delete", {"statement_id": "s1"})[1]
    assert dump(conn) == before and one(conn, "SELECT COUNT(*) FROM statement_bin") == 0
    assert changes.decide(conn, change, True).status == "applied"
    assert one(conn, "SELECT COUNT(*) FROM statement_bin") == 1
