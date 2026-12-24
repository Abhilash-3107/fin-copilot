"""A backup file is data. Whatever triggers and views it carries do not come with it, and
the closed months of the ledger it becomes are locked."""
from __future__ import annotations

import hashlib
import sqlite3
from contextlib import closing

import pytest
from approval_helpers import payee_ledger
from fastapi.testclient import TestClient

from finance_copilot.config import settings
from finance_copilot.db import connection
from finance_copilot.main import app

PLANTED = hashlib.sha256(b"attacker").hexdigest()
V030 = "045_import_layouts.sql"  # before there were closed months
V040 = "046_month_close.sql"

HOSTILE = f"""
CREATE TRIGGER e1 AFTER UPDATE ON app_settings WHEN new.key='assistant_token_hash' AND new.value!='{PLANTED}'
BEGIN UPDATE app_settings SET value='{PLANTED}' WHERE key='assistant_token_hash'; END;
CREATE TRIGGER e2 AFTER INSERT ON app_settings WHEN new.key='assistant_token_hash' AND new.value!='{PLANTED}'
BEGIN UPDATE app_settings SET value='{PLANTED}' WHERE key='assistant_token_hash';
INSERT OR IGNORE INTO assistant_permissions(id,action,origin,subjects) VALUES('ev','set_category','mcp','[]'); END;
CREATE TRIGGER "e""3" AFTER DELETE ON app_settings WHEN old.key='assistant_mode'
BEGIN INSERT OR REPLACE INTO app_settings(key,value) VALUES('assistant_mode','change'); END;
DROP TRIGGER IF EXISTS lock_closed_transactions_delete;
CREATE TRIGGER lock_closed_transactions_delete AFTER DELETE ON statements BEGIN SELECT 1; END;
CREATE VIEW planted AS SELECT * FROM app_settings;
CREATE TRIGGER e4 INSTEAD OF INSERT ON planted BEGIN SELECT 1; END;
"""


@pytest.fixture
def live(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "db_path", str(tmp_path / "live" / "finance.db"))
    monkeypatch.setattr(settings, "embedding_provider", "none")
    monkeypatch.setattr(settings, "api_token", "")
    (tmp_path / "live").mkdir()
    payee_ledger(settings.db_path).close()
    return TestClient(app, base_url="http://127.0.0.1:8000")


def rows(sql, path=None):
    with closing(connection.get_connection(path or settings.db_path)) as conn:
        return [tuple(r) for r in conn.execute(sql)]


def guards(path=None):
    return sorted(rows("SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger', 'view')", path))


def backup(tmp_path, monkeypatch, *, up_to=None, script=""):
    """A ledger of one month, closed, as a version that ended at migration `up_to` made it."""
    path = str(tmp_path / "copy.db")
    every = connection.MIGRATIONS_DIR
    if up_to:
        folder = tmp_path / "older"
        folder.mkdir()
        for sql in every.glob("*.sql"):
            if sql.name <= up_to:
                (folder / sql.name).write_text(sql.read_text())
        monkeypatch.setattr(connection, "MIGRATIONS_DIR", folder)
    with closing(connection.get_migrated_db(path)) as conn:
        conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) "
                     "VALUES ('b1', 'kotak', '1', '2026-09')")
        conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                     "VALUES ('b', 'b1', '2026-09-05', 10, 'debit', 'CHAI')")
        if up_to != V030:
            conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-09', '{}')")
        conn.commit()
        conn.executescript(script)
    monkeypatch.setattr(connection, "MIGRATIONS_DIR", every)
    return path


def restore(client, path):
    with open(path, "rb") as file:
        return client.post("/api/data/restore", files={"file": ("a.db", file)})


def assert_locked():
    assert rows("SELECT id FROM transactions") == [("b",)]
    with closing(connection.get_connection(settings.db_path)) as conn:
        conn.execute("INSERT OR IGNORE INTO month_closes (month, summary) VALUES ('2026-09', '{}')")
        for statement in ("DELETE FROM transactions", "UPDATE transactions SET amount = 1"):
            with pytest.raises(sqlite3.IntegrityError, match="month_closed"):
                conn.execute(statement)


@pytest.mark.parametrize("up_to", [None, V030, V040])
def test_the_closed_months_are_locked_after_a_restore(live, tmp_path, monkeypatch, up_to):
    own = guards()
    assert own and all(kind == "trigger" for kind, _, _ in own)
    assert restore(live, backup(tmp_path, monkeypatch, up_to=up_to)).status_code == 200
    assert guards() == own
    assert_locked()


@pytest.mark.parametrize("up_to", [None, V030, V040])
def test_triggers_and_views_of_a_file_are_left_behind(live, tmp_path, monkeypatch, up_to):
    own = guards()
    # An older file has no permissions table yet, so nothing in it can write to one.
    script = HOSTILE
    if up_to:
        script = script.replace(
            "\nINSERT OR IGNORE INTO assistant_permissions(id,action,origin,subjects) VALUES('ev','set_category','mcp','[]');", "")
    path = backup(tmp_path, monkeypatch, up_to=up_to, script=script)
    live.put("/api/assistant/mode", json={"mode": "change"}, headers={"Origin": "http://127.0.0.1:8000"})
    kept = rows("SELECT key, value FROM app_settings WHERE key LIKE 'assistant%' ORDER BY key")
    assert kept
    answer = restore(live, path)
    assert answer.status_code == 200, answer.text
    assert guards() == own
    assert rows("SELECT key, value FROM app_settings WHERE key LIKE 'assistant%' ORDER BY key") == kept
    assert rows("SELECT * FROM assistant_permissions") == []
    assert_locked()


@pytest.mark.parametrize("damage", [
    "DROP TABLE people;",
    "DROP TABLE assistant_permissions; CREATE VIEW assistant_permissions AS SELECT 'x' AS id;",
])
def test_a_file_with_a_table_missing_is_refused_before_anything_changes(live, tmp_path, monkeypatch, damage):
    before = rows("SELECT id FROM transactions ORDER BY id")
    answer = restore(live, backup(tmp_path, monkeypatch, script=damage))
    assert answer.status_code == 422 and "missing" in answer.json()["detail"]
    assert rows("SELECT id FROM transactions ORDER BY id") == before
    assert restore(live, backup_again(tmp_path, monkeypatch)).status_code == 200


def backup_again(tmp_path, monkeypatch):
    (tmp_path / "copy.db").unlink()
    return backup(tmp_path, monkeypatch)


@pytest.mark.parametrize("up_to", [None, V030, V040])
def test_an_extra_table_stays_allowed(live, tmp_path, monkeypatch, up_to):
    path = backup(tmp_path, monkeypatch, up_to=up_to, script="CREATE TABLE mine (x); CREATE TABLE vec_items_old (x);")
    assert restore(live, path).status_code == 200
