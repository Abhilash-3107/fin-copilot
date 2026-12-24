"""How many of the person's changes going back to a restore point would take away."""
from __future__ import annotations

import sqlite3
from contextlib import closing

import pytest
from test_data_routes import _seed_txn, file_db  # noqa: F401


def note(client, tid: str, text: str) -> str:
    response = client.put(f"/api/transactions/{tid}/note", json={"note": text})
    assert response.status_code == 200, response.text
    return response.json()["change_id"]


def undo(client, change_id: str):
    assert client.post(f"/api/changes/{change_id}/undo").status_code == 200


def lost(client, point_id: str):
    response = client.get(f"/api/data/restore-points/{point_id}/lost")
    assert response.status_code == 200, response.text
    return response.json()["changes"]


def point(client) -> str:
    """A point that no change saved, as the one taken before restoring a backup is."""
    from finance_copilot.config import settings
    from finance_copilot.db.connection import get_connection
    from finance_copilot.db.restore_points import create_restore_point

    with closing(get_connection(settings.db_path)) as conn:
        return create_restore_point(conn, reason="restore", label="Before restoring a backup")["id"]


@pytest.fixture
def two(file_db):  # noqa: F811
    client, conn, tmp = file_db
    _seed_txn(conn, "t1", "ONE")
    _seed_txn(conn, "t2", "TWO")
    return client, conn, tmp


def test_nothing_changed_since_is_known_to_be_nothing(two):
    client, _, _ = two
    note(client, "t1", "before")
    assert lost(client, point(client)) == 0


def test_changes_made_since_are_counted(two):
    client, _, _ = two
    note(client, "t1", "before")
    saved = point(client)
    note(client, "t1", "after")
    note(client, "t2", "after")
    assert lost(client, saved) == 2


def test_a_change_made_and_undone_since_takes_nothing_away(two):
    client, _, _ = two
    note(client, "t2", "before")
    saved = point(client)
    undo(client, note(client, "t1", "x"))
    assert lost(client, saved) == 0


def test_an_undo_made_since_counts_because_going_back_makes_the_edit_again(two):
    client, _, _ = two
    first = note(client, "t1", "x")
    saved = point(client)
    undo(client, first)
    assert lost(client, saved) == 1


def test_the_change_a_point_was_saved_for_is_not_counted(two):
    client, _, _ = two
    saved = client.delete("/api/statements/s1").json()["restore_point"]["id"]
    assert lost(client, saved) == 0


def test_only_that_change_is_left_out_however_close_the_others_are(two):
    client, conn, _ = two
    conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s2','t','1','2026-02')")
    conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                 "VALUES ('k', 's2', '2026-02-01', 1, 'debit', 'KEPT')")
    conn.commit()
    note(client, "k", "same second, before")
    saved = client.delete("/api/statements/s1").json()["restore_point"]["id"]
    note(client, "k", "same second, after")
    assert lost(client, saved) == 1


def test_a_copy_from_before_changes_were_kept_cannot_say(two):
    client, _, tmp = two
    saved = point(client)
    with closing(sqlite3.connect(tmp / "restore-points" / f"{saved}.db")) as copy:
        copy.executescript("DROP TABLE change_log; DROP TABLE change_sets;")
    assert lost(client, saved) is None


def test_a_log_that_no_longer_holds_what_the_copy_has_cannot_say(two):
    client, conn, _ = two
    old = note(client, "t1", "x")
    saved = point(client)
    conn.execute("DELETE FROM change_log WHERE change_set_id = ?", (old,))
    conn.execute("DELETE FROM change_sets WHERE id = ?", (old,))
    conn.commit()
    assert lost(client, saved) is None


@pytest.mark.parametrize("by_a_change", [True, False])
def test_a_log_cleared_since_cannot_say_even_when_the_copy_held_no_changes(two, by_a_change):
    client, conn, _ = two
    saved = client.delete("/api/statements/s1").json()["restore_point"]["id"] if by_a_change else point(client)
    assert client.post("/api/people", json={"name": "Kiran"}).status_code == 201
    conn.execute("DELETE FROM change_log")
    conn.execute("DELETE FROM change_sets")
    conn.commit()
    assert lost(client, saved) is None


def test_the_copy_is_only_read(two):
    client, _, tmp = two
    saved = point(client)
    path = tmp / "restore-points" / f"{saved}.db"
    before = (path.read_bytes(), path.stat().st_mtime_ns, sorted(p.name for p in path.parent.iterdir()))
    lost(client, saved)
    assert (path.read_bytes(), path.stat().st_mtime_ns, sorted(p.name for p in path.parent.iterdir())) == before


def test_a_point_that_is_gone_is_not_found(two):
    client, _, _ = two
    assert client.get("/api/data/restore-points/20200101-000000-000000/lost").status_code == 404
    assert client.get("/api/data/restore-points/nope/lost").status_code == 404


def test_a_statement_delete_gone_from_the_bin_since_leaves_it_known(two):
    """What the log said about its transactions is dropped; the count of what going back
    loses is not: the two edits and the delete made since the point."""
    client, conn, _ = two
    note(client, "t1", "before")
    saved = point(client)
    note(client, "t1", "after")
    note(client, "t2", "after")
    client.delete("/api/statements/s1")
    assert lost(client, saved) == 3
    conn.execute("UPDATE statement_bin SET deleted_at = datetime('now', '-31 days')")
    from finance_copilot.db.queries.statement_bin import purge_expired

    purge_expired(conn)
    conn.commit()
    assert lost(client, saved) == 3
