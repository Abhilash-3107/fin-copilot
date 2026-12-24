"""The recorder sees every write to the tracked tables, exactly, and nothing else."""
from __future__ import annotations

import pytest
from changes_helpers import ledger, one, sql

from finance_copilot.changes.recorder import RecorderError, recording
from finance_copilot.changes.rules import is_recorded
from finance_copilot.db.connection import get_connection, write_transaction


def record(conn, *statements):
    with write_transaction(conn):
        with recording(conn) as found:
            sql(*statements)(conn)
    return found.rows


def only(rows):
    assert len(rows) == 1, rows
    return rows[0]


def _triggers(conn) -> int:
    return one(conn, "SELECT COUNT(*) FROM sqlite_temp_master WHERE type = 'trigger'")


def test_every_table_is_tracked_or_left_out_on_purpose():
    conn = ledger()
    tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
    assert [t for t in tables if is_recorded(t) is None] == []


def test_an_insert_an_update_and_a_delete():
    conn = ledger()
    row = only(record(conn, "INSERT INTO people (id, name) VALUES ('p', 'Asha')"))
    assert (row.table, row.key, row.before, row.after["name"]) == ("people", {"id": "p"}, None, "Asha")
    row = only(record(conn, "UPDATE people SET name = 'Asha R' WHERE id = 'p'"))
    assert (row.before["name"], row.after["name"], row.changed) == ("Asha", "Asha R", {"name"})
    row = only(record(conn, "DELETE FROM people WHERE id = 'p'"))
    assert (row.before["name"], row.after) == ("Asha R", None)


def test_an_upsert_is_recorded_as_what_it_did():
    conn = ledger()
    upsert = ("INSERT INTO payee_names (counterparty_key, name) VALUES ('K', ?) "
              "ON CONFLICT(counterparty_key) DO UPDATE SET name = excluded.name")
    assert only(record(conn, (upsert, ("first",)))).before is None
    row = only(record(conn, (upsert, ("second",))))
    assert (row.before["name"], row.after["name"]) == ("first", "second")


def test_insert_or_replace_records_the_row_it_replaced():
    conn = ledger()
    record(conn, "INSERT INTO people (id, name) VALUES ('p', 'Asha')")
    row = only(record(conn, "INSERT OR REPLACE INTO people (id, name) VALUES ('p', 'Ravi')"))
    assert (row.before["name"], row.after["name"]) == ("Asha", "Ravi")
    assert conn.execute("PRAGMA recursive_triggers").fetchone()[0] == 0


def test_replace_across_keys_records_the_row_that_went():
    conn = ledger()
    record(conn, "INSERT INTO accounts (id, bank_name) VALUES ('x', 'axis')",
           "INSERT INTO import_layouts (signature, mapping, account_id) VALUES ('sig', '{}', 'x')")
    rows = record(conn, "INSERT OR REPLACE INTO import_layouts (signature, mapping) VALUES ('sig', '[]')")
    assert only(rows).before["account_id"] == "x"


def test_cascades_and_set_null_are_recorded():
    conn = ledger()
    record(conn,
           "INSERT INTO transaction_groups (id, name) VALUES ('g', 'Goa')",
           "INSERT INTO transaction_group_members (group_id, transaction_id) VALUES ('g', 't1')",
           "INSERT INTO accounts (id, bank_name) VALUES ('x', 'axis')",
           "INSERT INTO import_layouts (signature, mapping, account_id) VALUES ('sig', '{}', 'x')")
    rows = record(conn, "DELETE FROM transaction_groups WHERE id = 'g'", "DELETE FROM accounts WHERE id = 'x'")
    found = {r.table: r for r in rows}
    assert found["transaction_group_members"].after is None
    assert found["transaction_group_members"].before["transaction_id"] == "t1"
    assert (found["import_layouts"].before["account_id"], found["import_layouts"].after["account_id"]) == ("x", None)


def test_values_come_back_exactly():
    conn = ledger()
    amount = 0.1 + 0.2
    text = 'O\'Brien said "hi" \U0001F355 \n \\ é'
    rows = record(conn, ("UPDATE transactions SET user_note = ? WHERE id = 'u2'", (text,)))
    row = only(rows)
    assert row.after["user_note"] == text and row.before["user_note"] is None
    assert row.before["amount"] == amount and type(row.before["amount"]) is float
    row = only(record(conn, "UPDATE transactions SET amount = 100 WHERE id = 't1'"))
    assert (row.before["amount"], row.after["amount"], type(row.after["amount"])) == (100.1, 100.0, float)


def test_several_writes_to_a_row_are_one_and_no_difference_is_none():
    conn = ledger()
    row = only(record(conn,
                      "UPDATE transactions SET user_note = 'a' WHERE id = 't1'",
                      "UPDATE transactions SET user_note = 'b' WHERE id = 't1'"))
    assert (row.before["user_note"], row.after["user_note"]) == (None, "b")
    assert record(conn, "UPDATE transactions SET user_note = 'b' WHERE id = 't1'") == []
    assert record(conn, "INSERT INTO people (id, name) VALUES ('p', 'x')", "DELETE FROM people") == []
    assert record(conn,
                  "UPDATE transactions SET user_note = 'c' WHERE id = 't1'",
                  "UPDATE transactions SET user_note = 'b' WHERE id = 't1'") == []


def test_a_write_a_savepoint_took_back_is_not_a_change():
    conn = ledger()
    assert record(conn,
                  "SAVEPOINT s",
                  "UPDATE transactions SET user_note = 'gone' WHERE id = 't1'",
                  "ROLLBACK TO s",
                  "RELEASE s") == []


def test_a_label_replaced_by_another_is_one_row_changing():
    conn = ledger()
    record(conn, "INSERT INTO annotations (id, transaction_id, category, source) VALUES ('1', 't1', 'Shopping', 'llm')")
    row = only(record(conn,
                      "DELETE FROM annotations WHERE transaction_id = 't1'",
                      "INSERT INTO annotations (id, transaction_id, category, source) VALUES ('2', 't1', 'Travel', 'manual')"))
    assert (row.key, row.before["id"], row.after["id"]) == ({"transaction_id": "t1"}, "1", "2")


def test_another_connections_writes_are_not_recorded(tmp_path):
    path = str(tmp_path / "finance.db")
    conn = ledger(path)
    other = get_connection(path)
    with recording_outside_the_lock(conn) as found:
        other.execute("INSERT INTO people (id, name) VALUES ('p', 'elsewhere')")
        other.commit()
    assert found.rows == []
    other.close()


def recording_outside_the_lock(conn):
    """A recording in a transaction that has not taken the write lock yet, so another
    connection can write while the triggers exist."""
    from contextlib import contextmanager

    @contextmanager
    def block():
        conn.execute("BEGIN")
        try:
            with recording(conn) as found:
                yield found
        finally:
            conn.rollback()

    return block()


@pytest.mark.parametrize("ending", ["commit", "error", "rollback"])
def test_nothing_of_the_recorder_outlives_the_block(ending):
    conn = ledger()
    if ending == "commit":
        record(conn, "UPDATE transactions SET user_note = 'x' WHERE id = 't1'")
    elif ending == "error":
        with pytest.raises(ZeroDivisionError), write_transaction(conn), recording(conn):
            raise ZeroDivisionError
    else:
        conn.execute("BEGIN")
        with recording(conn):
            pass
        conn.rollback()
    assert _triggers(conn) == 0
    record(conn, "UPDATE transactions SET user_note = 'y' WHERE id = 't1'")


def test_recording_twice_at_once_is_an_error():
    conn = ledger()
    with write_transaction(conn), recording(conn):
        with pytest.raises(RecorderError):
            with recording(conn):
                pass
    assert _triggers(conn) == 0


def test_recording_needs_a_transaction():
    with pytest.raises(RecorderError):
        with recording(ledger()):
            pass


def test_write_transaction_inside_a_change_joins_it():
    conn = ledger()
    with pytest.raises(ZeroDivisionError), write_transaction(conn), recording(conn):
        with write_transaction(conn):
            conn.execute("UPDATE transactions SET user_note = 'x' WHERE id = 't1'")
        raise ZeroDivisionError
    assert one(conn, "SELECT user_note FROM transactions WHERE id = 't1'") is None


def test_a_commit_inside_a_change_is_an_error():
    conn = ledger()
    with pytest.raises(RecorderError), write_transaction(conn), recording(conn):
        conn.commit()
    assert _triggers(conn) == 0
