"""Apply, propose, decide, follow-up work, and how long any of it is kept."""
from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
from changes_helpers import STEPS, dump, edit, ledger, one, sql, test_actions  # noqa: F401
from pydantic import BaseModel

from finance_copilot import changes
from finance_copilot.actions import ActionError, registry
from finance_copilot.db import connection
from finance_copilot.db.queries import statement_bin

pytestmark = pytest.mark.usefixtures("test_actions")

NOTE = {"transaction_id": "t1", "note": "rent"}


def status(conn, change_id):
    return one(conn, "SELECT status FROM change_sets WHERE id = ?", change_id)


def note(conn, tid="t1"):
    return one(conn, "SELECT user_note FROM transactions WHERE id = ?", tid)


def test_apply_now_stores_the_change_and_its_rows():
    conn = ledger()
    out, change = changes.apply_now(conn, "add_note", NOTE)
    assert out.transaction_id == "t1" and not conn.in_transaction
    row = conn.execute("SELECT * FROM change_sets WHERE id = ?", (change,)).fetchone()
    assert (row["status"], row["actor"], row["action"], row["transactions"]) == ("applied", "ui", "add_note", 1)
    assert json.loads(row["input_json"]) == NOTE
    entry = conn.execute("SELECT * FROM change_log").fetchone()
    assert (entry["table_name"], entry["transaction_id"]) == ("transactions", "t1")
    assert json.loads(entry["before_json"])["raw_description"] == "SHOP ONE"
    assert json.loads(entry["after_json"]) == {"user_note": "rent"}


def test_a_change_that_changes_nothing_stores_nothing():
    conn = ledger()
    changes.apply_now(conn, "add_note", NOTE)
    assert changes.apply_now(conn, "add_note", NOTE)[1] is None
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == 1


def test_a_refused_change_leaves_nothing():
    conn = ledger()
    with pytest.raises(ActionError):
        changes.apply_now(conn, "add_note", {"transaction_id": "nope", "note": "x"})
    assert not conn.in_transaction and one(conn, "SELECT COUNT(*) FROM change_sets") == 0


def test_a_read_cannot_be_applied_as_a_change():
    with pytest.raises(TypeError):
        changes.apply_now(ledger(), "list_accounts", {})


def test_propose_changes_nothing_and_stores_what_it_would():
    conn = ledger()
    before = dump(conn)
    out, change = changes.propose(conn, "add_note", NOTE, actor="chat")
    assert dump(conn) == before and status(conn, change) == "pending"
    assert one(conn, "SELECT COUNT(*) FROM change_log") == 1
    assert one(conn, "SELECT expires_at > datetime('now', '+23 hours') FROM change_sets")
    assert changes.list_changes(conn) == []


def test_approving_applies_it():
    conn = ledger()
    change = changes.propose(conn, "add_note", NOTE, actor="chat")[1]
    assert changes.decide(conn, change, True).status == "applied"
    assert note(conn) == "rent" and status(conn, change) == "applied"
    assert one(conn, "SELECT COUNT(*) FROM change_log") == 1
    changes.undo(conn, change)
    assert note(conn) is None


def test_declining_keeps_nothing_of_the_rows():
    conn = ledger()
    change = changes.propose(conn, "add_note", NOTE)[1]
    assert changes.decide(conn, change, False).status == "cancelled"
    assert note(conn) is None and one(conn, "SELECT COUNT(*) FROM change_log") == 0
    with pytest.raises(ActionError):
        changes.decide(conn, change, True)


def test_a_ledger_that_moved_makes_it_stale():
    conn = ledger()
    change = changes.propose(conn, "add_note", NOTE)[1]
    changes.apply_now(conn, "add_note", {"transaction_id": "t1", "note": "mine"})
    with pytest.raises(ActionError) as error:
        changes.decide(conn, change, True)
    assert error.value.code == "conflict"
    assert note(conn) == "mine" and status(conn, change) == "stale"


def test_a_proposal_that_adds_rows_is_not_stale_for_their_new_ids():
    conn = ledger()
    STEPS["add"] = lambda c: c.execute(
        "INSERT INTO people (id, name) VALUES (lower(hex(randomblob(8))), 'Asha')")
    change = changes.propose(conn, "test_edit", {"step": "add"})[1]
    assert changes.decide(conn, change, True).status == "applied"


def test_a_proposal_lapses_after_a_day():
    conn = ledger()
    change = changes.propose(conn, "add_note", NOTE)[1]
    conn.execute("UPDATE change_sets SET expires_at = datetime('now', '-1 minute')")
    conn.commit()
    with pytest.raises(ActionError):
        changes.decide(conn, change, True)
    assert status(conn, change) == "expired" and note(conn) is None


class _Follows:
    """Names t1; then, after the commit, notes t2 into the same change."""

    class Input(registry.ActionInput):
        fail: bool = False

    class Output(BaseModel):
        followed: bool = False

    @staticmethod
    def apply(conn, inp, change):
        conn.execute("UPDATE transactions SET display_name = 'Lunch' WHERE id = 't1'")
        change.summary = "Named one"
        return _Follows.Output()

    @staticmethod
    def follow_up(conn, inp, out, change):
        with connection.write_transaction(conn), change.extend(conn):
            conn.execute("UPDATE transactions SET user_note = 'again' WHERE id = 't2'")
            conn.execute("UPDATE transactions SET user_note = 'and' WHERE id = 't1'")
            if inp.fail:
                raise RuntimeError("the model is away")
            change.summary = "Named one, and one again"
        out.followed = True


@pytest.fixture
def follows():
    registry.action(name="test_follows", effect="write", summary="x")(_Follows)
    yield
    del registry._registry["test_follows"]


@pytest.mark.usefixtures("follows")
def test_follow_up_work_is_part_of_the_change():
    conn = ledger()
    out, change = changes.apply_now(conn, "test_follows", {})
    assert out.followed
    assert one(conn, "SELECT summary FROM change_sets") == "Named one, and one again"
    assert one(conn, "SELECT transactions FROM change_sets") == 2
    followed = {r["transaction_id"]: r["followed"] for r in conn.execute("SELECT * FROM change_log")}
    assert followed == {"t1": 0, "t2": 1} and one(conn, "SELECT COUNT(*) FROM change_log") == 2
    assert changes.undo(conn, change).left == []
    assert (note(conn, "t1"), note(conn, "t2")) == (None, None)


@pytest.mark.usefixtures("follows")
def test_a_follow_up_that_fails_does_not_lose_the_change():
    conn = ledger()
    out, change = changes.apply_now(conn, "test_follows", {"fail": True})
    assert change and not out.followed and not conn.in_transaction
    assert note(conn, "t2") is None
    changes.undo(conn, change)


def test_after_twelve_months_the_change_and_its_rows_go():
    conn = ledger()
    changes.apply_now(conn, "add_note", NOTE)
    conn.execute("UPDATE change_sets SET decided_at = datetime('now', '-11 months')")
    changes.prune(conn)
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == 1
    conn.execute("UPDATE change_sets SET decided_at = datetime('now', '-13 months')")
    changes.prune(conn)
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == one(conn, "SELECT COUNT(*) FROM change_log") == 0


def test_storing_a_change_prunes():
    conn = ledger()
    changes.apply_now(conn, "add_note", NOTE)
    conn.execute("UPDATE change_sets SET decided_at = datetime('now', '-13 months')")
    conn.commit()
    changes.apply_now(conn, "add_note", {"transaction_id": "t2", "note": "x"})
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == 1


def test_entries_about_a_statement_gone_from_the_bin_go_too():
    conn = ledger()
    gone = changes.apply_now(conn, "add_note", NOTE)[1]
    kept = edit(conn, sql("UPDATE transactions SET user_note = 'k' WHERE id IN ('t2', 'u1')"))
    linked = edit(conn, sql(
        "INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('l', 't2', 'u1', 'refund')"))
    with connection.write_transaction(conn):
        statement_bin.move_to_bin(conn, "s1", account_label="Kotak", span="Oct")
    assert one(conn, "SELECT COUNT(*) FROM change_log WHERE change_set_id = ?", gone) == 1
    conn.execute("UPDATE statement_bin SET deleted_at = datetime('now', '-31 days')")
    statement_bin.purge_expired(conn)
    conn.commit()
    left = {r["change_set_id"]: r["transaction_id"] for r in conn.execute("SELECT * FROM change_log")}
    assert left == {kept: "u1"}
    ids = {r[0] for r in conn.execute("SELECT id FROM change_sets WHERE NOT forgotten")}
    assert ids == {kept} and linked not in ids


def test_delete_all_clears_the_log():
    from finance_copilot.api.routes import data

    conn = ledger()
    changes.apply_now(conn, "add_note", NOTE)
    data.delete_all(conn=conn)
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == one(conn, "SELECT COUNT(*) FROM change_log") == 0


@pytest.mark.parametrize("own", [False, True])
def test_removing_sample_data_clears_the_log_when_nothing_else_is_left(own):
    from finance_copilot.clock import today
    from finance_copilot.demo_seed import seed, wipe

    conn = connection.get_migrated_db(":memory:")
    seed(conn, today())
    if own:
        conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) "
                     "VALUES ('mine', 'kotak', '1', '2026-10')")
    tid = one(conn, "SELECT id FROM transactions LIMIT 1")
    changes.apply_now(conn, "add_note", {"transaction_id": tid, "note": "x"})
    wipe(conn)
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == (1 if own else 0)


# --- the migration ---------------------------------------------------------------------


def _before_048(tmp_path: Path, monkeypatch):
    """A ledger migrated as far as 047."""
    old = tmp_path / "migrations"
    old.mkdir()
    for path in connection.MIGRATIONS_DIR.glob("*.sql"):
        if path.name < "048":
            shutil.copy(path, old / path.name)
    real = connection.MIGRATIONS_DIR
    monkeypatch.setattr(connection, "MIGRATIONS_DIR", old)
    conn = connection.get_migrated_db(str(tmp_path / "finance.db"))
    monkeypatch.setattr(connection, "MIGRATIONS_DIR", real)
    return conn


def test_it_applies_on_a_ledger_that_already_has_a_later_migration(tmp_path, monkeypatch):
    conn = _before_048(tmp_path, monkeypatch)
    conn.execute("CREATE TABLE from_052 (x)")
    conn.execute("INSERT INTO schema_migrations (version) VALUES ('052_later.sql')")
    conn.commit()
    connection.init_db(conn)
    applied = {r[0] for r in conn.execute("SELECT version FROM schema_migrations")}
    assert {"048_change_sets.sql", "052_later.sql"} <= applied
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master")}
    assert {"from_052", "change_sets", "change_log"} <= tables


def test_statements_deleted_before_the_upgrade_are_in_the_list(tmp_path, monkeypatch):
    conn = _before_048(tmp_path, monkeypatch)
    for sid, days, payments in (("s9", 3, 45), ("s8", 1, 1)):
        conn.execute(
            "INSERT INTO statement_bin (statement_id, account_label, span, payments, contents, deleted_at) "
            "VALUES (?, 'HDFC ··8877', '1 - 30 Nov', ?, '{}', datetime('now', ?))", (sid, payments, f"-{days} days"))
    conn.commit()
    connection.init_db(conn)
    found = changes.list_changes(conn)
    assert [c["summary"] for c in found] == [
        "Deleted HDFC ··8877 (1 - 30 Nov), 1 transaction", "Deleted HDFC ··8877 (1 - 30 Nov), 45 transactions"]
    assert [c["transactions"] for c in found] == [1, 45]
    assert found[0]["created_at"] == one(conn, "SELECT deleted_at FROM statement_bin WHERE statement_id = 's8'")
