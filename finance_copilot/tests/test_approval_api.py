"""The approving routes, who may call them, and what a copy of the ledger never brings back."""
from __future__ import annotations

from contextlib import closing

import pytest
from approval_helpers import payee_ledger
from changes_helpers import one
from fastapi.testclient import TestClient

from finance_copilot import changes
from finance_copilot.changes import permissions
from finance_copilot.db import restore_points
from finance_copilot.db.connection import get_connection

AGENT = "mcp:Claude Code"
OWN = {"Origin": "http://localhost:8000"}


@pytest.fixture
def app(tmp_path, monkeypatch):
    from finance_copilot.config import settings
    from finance_copilot.main import app

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    conn = payee_ledger(path, extra=(("v1", "SHOP ONE", "SHOP ONE"),))
    yield TestClient(app, base_url="http://localhost:8000"), conn
    conn.close()


def propose(conn, name="add_note", data=None, actor=AGENT):
    return changes.propose(conn, name, data or {"transaction_id": "t1", "note": "x"}, actor=actor)[1]


def decide(client, change, headers=OWN, **body):
    return client.post(f"/api/changes/{change}/decide", json={"approve": True, **body}, headers=headers)


@pytest.mark.parametrize("headers", [
    {},
    {"Origin": "null"},
    {"Origin": "http://evil.example"},
    {"Origin": "http://localhost:9000"},
    {"Origin": "http://127.0.0.1:8000"},
    {"Origin": "http://evil.example", "Host": "evil.example"},  # DNS rebinding
    {"Origin": "http://localhost.evil.example:8000", "Host": "localhost.evil.example:8000"},
    {"Origin": "file://localhost:8000"},
])
def test_only_the_apps_own_page_approves(app, headers):
    client, conn = app
    change = propose(conn)
    assert decide(client, change, headers=headers).status_code == 403
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    assert client.delete("/api/assistant/permissions", headers=headers).status_code == 403
    [found] = permissions.listed(conn)
    assert client.delete(f"/api/assistant/permissions/{found['id']}", headers=headers).status_code == 403
    assert permissions.listed(conn) and changes.waiting(conn)


@pytest.mark.parametrize("host", ["localhost:8000", "127.0.0.1:8000", "[::1]:8000", "192.168.1.5:8000", "localhost"])
def test_the_apps_own_page_on_each_address(app, host):
    client, conn = app
    change = propose(conn)
    assert decide(client, change, headers={"Origin": f"http://{host}", "Host": host}).status_code == 200


def test_the_apps_api_token_stands_in_for_the_origin(app, monkeypatch):
    from finance_copilot.config import settings

    client, conn = app
    change = propose(conn)
    monkeypatch.setattr(settings, "api_token", "secret")
    assert decide(client, change, headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert decide(client, change, headers={"Authorization": "Bearer secret"}).status_code == 200


def test_the_waiting_list_the_detail_and_deciding(app):
    client, conn = app
    change = propose(conn, "set_category", {"transaction_ids": ["t1", "v1"], "values": {"category": "Shopping"}})
    [waiting] = client.get("/api/changes/waiting").json()
    assert waiting == {
        "id": change, "summary": "Put 2 transactions to SHOP ONE in Shopping", "actor": "Claude Code",
        "origin": "mcp", "conversation_id": None, "created_at": waiting["created_at"],
        "expires_at": waiting["expires_at"], "tier": "change", "count": 2, "can_always": True,
        "can_leave_out": True, "consequence": None, "relabels": False, "kind": "Categorise transactions",
        "request": "Put 2 transactions to SHOP ONE in Shopping",
    }
    detail = client.get(f"/api/changes/{change}").json()
    assert (detail["status"], detail["tier"], detail["actor"], detail["more"]) == ("pending", "change", "Claude Code", 0)
    assert detail["rows"][0]["facts"] == [{"fact": "Category", "kind": "text", "before": None, "after": "Shopping"}]
    assert client.get("/api/changes").json() == []
    done = decide(client, change, without=["v1"], remember="always")
    assert done.json() == {"id": change, "status": "applied"}
    [listed] = client.get("/api/changes").json()
    assert (listed["asked_by"], listed["decided_by"], listed["transactions"]) == ("Claude Code", "person", 1)
    [permission] = client.get("/api/assistant/permissions").json()
    assert permission["action"] == "set_category" and permission["summary"] == "Categorise transactions"
    assert client.delete(f"/api/assistant/permissions/{permission['id']}", headers=OWN).status_code == 200
    assert client.delete(f"/api/assistant/permissions/{permission['id']}", headers=OWN).status_code == 404
    assert client.get("/api/assistant/permissions").json() == []


def test_a_waiting_change_shows_every_row_that_can_be_unticked(app, monkeypatch):
    from finance_copilot.changes import view

    client, conn = app
    monkeypatch.setattr(view, "DETAIL_ROWS", 1)
    change = propose(conn, "set_category", {"transaction_ids": ["t1", "v1"], "values": {"category": "Shopping"}})
    assert len(client.get(f"/api/changes/{change}").json()["rows"]) == 2


def test_refusals_of_the_route(app):
    client, conn = app
    change = propose(conn)
    assert decide(client, change, remember="forever").status_code == 422
    assert decide(client, change, remember="conversation").status_code == 422
    assert client.post(
        f"/api/changes/{change}/decide", json={"approve": False, "remember": "always"}, headers=OWN
    ).status_code == 422
    assert decide(client, "nope").status_code == 404


# --- access never comes from a copy ----------------------------------------------------


def access(conn, mode, token):
    for key, value in (("assistant_mode", mode), ("assistant_token_hash", token)):
        conn.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)", (key, value))
    conn.commit()


def stored(conn):
    return dict(conn.execute("SELECT key, value FROM app_settings WHERE key LIKE 'assistant_%'").fetchall())


def test_a_copy_holds_no_access_and_nothing_waiting(app):
    _, conn = app
    access(conn, "ask", "hash")
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    propose(conn)
    changes.decide(conn, propose(conn, "add_note", {"transaction_id": "t3", "note": "no"}), False)
    point = restore_points.create_restore_point(conn, reason="x", label="x")
    with closing(get_connection(str(restore_points.restore_point_path(point["id"])))) as copy:
        assert stored(copy) == {}
        for table in ("assistant_permissions", "change_sets", "change_log"):
            assert one(copy, f"SELECT COUNT(*) FROM {table}") == 0


def test_going_back_keeps_the_access_of_now(app):
    client, conn = app
    access(conn, "ask", "old")
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    point = restore_points.create_restore_point(conn, reason="x", label="x")
    permissions.revoke_all(conn)
    access(conn, "off", "new")
    permissions.grant(conn, "skip_item", "chat", None)
    conn.commit()
    assert client.post(f"/api/data/restore-points/{point['id']}/restore").status_code == 200
    assert stored(conn) == {"assistant_mode": "off", "assistant_token_hash": "new"}
    assert [p["action"] for p in permissions.listed(conn)] == ["skip_item"]


def test_a_hand_made_copy_brings_no_access_back(app, tmp_path):
    client, conn = app
    access(conn, "full", "stolen")
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    propose(conn)
    raw = tmp_path / "raw.db"
    with closing(get_connection(str(raw))) as copy:
        conn.backup(copy)
        copy.execute("PRAGMA journal_mode=DELETE")
    conn.execute("DELETE FROM app_settings")
    permissions.revoke_all(conn)
    conn.commit()
    with open(raw, "rb") as f:
        assert client.post("/api/data/restore", files={"file": ("raw.db", f)}).status_code == 200
    assert stored(conn) == {} and permissions.listed(conn) == [] and changes.waiting(conn) == []


def test_delete_all_turns_access_off(app):
    client, conn = app
    access(conn, "ask", "hash")
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    assert client.post("/api/data/delete-all").status_code == 200
    assert stored(conn) == {} and permissions.listed(conn) == []


def test_a_hand_made_copy_still_brings_its_key_where_there_is_none(app, tmp_path):
    client, conn = app
    conn.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('llm_api_key', 'sk-old')")
    conn.commit()
    raw = tmp_path / "raw.db"
    with closing(get_connection(str(raw))) as copy:
        conn.backup(copy)
        copy.execute("PRAGMA journal_mode=DELETE")
    conn.execute("DELETE FROM app_settings")
    conn.commit()
    with open(raw, "rb") as f:
        assert client.post("/api/data/restore", files={"file": ("raw.db", f)}).status_code == 200
    assert one(conn, "SELECT value FROM app_settings WHERE key = 'llm_api_key'") == "sk-old"
