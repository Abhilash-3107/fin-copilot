"""A statement in the bin is always in the list of changes too: 0.7.0rc1 could empty the
list (removing the sample data) and leave the bin, which then had no way back."""
from __future__ import annotations

from contextlib import closing

from finance_copilot.db import connection


def test_bin_rows_without_a_change_get_one(tmp_path):
    path = str(tmp_path / "finance.db")
    before = {p.name for p in connection.MIGRATIONS_DIR.glob("*.sql") if p.name < "050"}
    with closing(connection.get_connection(path)) as conn:
        connection.init_db(conn, only=before)
        for statement, deleted in (("s1", "2026-12-01 10:00:00"), ("s2", "2026-12-02 10:00:00"),
                                   ("s3", "2026-12-03 10:00:00")):
            conn.execute(
                "INSERT INTO statement_bin (statement_id, account_label, span, payments, deleted_at, contents) "
                "VALUES (?, 'Kotak', 'Oct 2026', 1, ?, '{}')", (statement, deleted))
        # s1 still has its change; s3 was put back once and then deleted again.
        for change, statement, status in (("c1", "s1", "applied"), ("bin_s3", "s3", "reverted")):
            conn.execute(
                "INSERT INTO change_sets (id, action, input_json, summary, actor, status) "
                "VALUES (?, 'delete_statement', json_object('statement_id', ?), 'x', 'ui', ?)",
                (change, statement, status))
        conn.commit()
        connection.init_db(conn)
        found = conn.execute(
            "SELECT json_extract(input_json, '$.statement_id'), summary, decided_at, transactions FROM change_sets "
            "WHERE action = 'delete_statement' AND status = 'applied' ORDER BY 1").fetchall()
    assert [tuple(r) for r in found] == [
        ("s1", "x", None, found[0][3]),
        ("s2", "Deleted Kotak (Oct 2026), 1 transaction", "2026-12-02 10:00:00", 1),
        ("s3", "Deleted Kotak (Oct 2026), 1 transaction", "2026-12-03 10:00:00", 1),
    ]
