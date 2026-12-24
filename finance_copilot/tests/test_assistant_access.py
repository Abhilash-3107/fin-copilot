"""Settings > Assistant: the mode and the token, who may change them, and what a copy
of the ledger carries."""
from __future__ import annotations

import json
import sqlite3
from contextlib import closing

import pytest
from assistant_helpers import LIST_TOOLS, bearer, quiet_models, raw, seeded_ledger, serve
from fastapi.testclient import TestClient

from finance_copilot.api.replacing import one_replacement_at_a_time
from finance_copilot.api.routes import assistant as routes
from finance_copilot.api.routes import data
from finance_copilot.assistant import access
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection
from finance_copilot.main import app

OWN = {"Origin": "http://localhost:8000"}
WRITES = [("PUT", "/api/assistant/mode", {"mode": "change"}), ("POST", "/api/assistant/token", None)]


@pytest.fixture
def client(monkeypatch):
    quiet_models(monkeypatch)
    # No test client listens on a port, and no test may go looking on this computer.
    monkeypatch.setattr(routes, "_is_this_app", lambda address, port: False)
    seeded_ledger()
    return TestClient(app, base_url="http://localhost:8000")


def stored() -> dict:
    with closing(get_connection()) as conn:
        return dict(conn.execute("SELECT key, value FROM app_settings WHERE key LIKE 'assistant_%'").fetchall())


def put_mode(client, mode, headers=OWN):
    return client.put("/api/assistant/mode", json={"mode": mode}, headers=headers)


def test_a_new_ledger_has_access_off_and_no_token(client):
    assert stored() == {}
    assert client.get("/api/assistant").json() == {
        "mode": "off", "has_token": False, "address": "http://127.0.0.1:8000/mcp",
        "available": True, "unavailable_reason": None,
    }


def test_turning_it_on_shows_the_token_once_and_stores_only_its_hash(client):
    body = put_mode(client, "read").json()
    token = body["token"]
    assert len(token) >= 43  # 256 bits
    assert body["mode"] == "read" and body["has_token"] is True
    assert stored() == {"assistant_mode": "read", "assistant_token_hash": access.digest(token)}
    assert token not in client.get("/api/assistant").text
    changed = put_mode(client, "change").json()
    assert changed["token"] is None and changed["mode"] == "change"
    assert stored()["assistant_token_hash"] == access.digest(token)


def test_off_keeps_nothing_usable(client):
    first = put_mode(client, "change").json()["token"]
    assert put_mode(client, "off").json() == client.get("/api/assistant").json() | {"token": None}
    assert stored() == {"assistant_mode": "off"}
    assert put_mode(client, "read").json()["token"] != first


def test_a_new_token_only_while_access_is_on(client):
    assert client.post("/api/assistant/token", headers=OWN).status_code == 409
    assert stored() == {}
    first = put_mode(client, "read").json()["token"]
    second = client.post("/api/assistant/token", headers=OWN).json()["token"]
    assert second != first
    assert stored()["assistant_token_hash"] == access.digest(second)


def test_an_unknown_mode_is_refused(client):
    assert put_mode(client, "admin").status_code == 422
    assert stored() == {}


@pytest.mark.parametrize(("method", "path", "body"), WRITES)
@pytest.mark.parametrize(
    "headers",
    [
        {},  # curl: no Origin at all
        {"Origin": "https://evil.example"},
        {"Origin": "null"},
        {"Origin": "http://localhost:9999"},  # another page served from this computer
        {"Origin": "http://127.0.0.1:8000"},  # not the address the request came to
        {"Origin": "http://evil.example", "Host": "evil.example"},  # DNS rebinding
        {"Origin": "http://localhost.evil.example:8000", "Host": "localhost.evil.example:8000"},
        {"Origin": "file://localhost:8000"},
    ],
)
def test_only_the_apps_own_page_changes_access(client, method, path, body, headers):
    put_mode(client, "read")
    before = stored()
    response = client.request(method, path, json=body, headers=headers)
    assert response.status_code == 403, response.text
    assert stored() == before


@pytest.mark.parametrize(
    "base", ["http://127.0.0.1:8000", "http://localhost:8000", "http://[::1]:8000", "http://192.168.1.4:8000"]
)
def test_the_apps_page_may_be_reached_by_address(client, base):
    # The test client cannot take an IPv6 base address, so Host is set by hand.
    headers = {"Host": base.removeprefix("http://"), "Origin": base}
    assert put_mode(client, "read", headers).status_code == 200


def test_the_apps_api_token_stands_in_for_the_origin(client, monkeypatch):
    monkeypatch.setattr(settings, "api_token", "app-secret")
    named = {"Host": "box.local:8000"}
    assert put_mode(client, "read", named).status_code == 401
    assert put_mode(client, "read", named | {"Authorization": "Bearer wrong"}).status_code == 401
    assert put_mode(client, "read", named | {"Authorization": "Bearer app-secret"}).status_code == 200


@pytest.mark.parametrize(("method", "path", "body"), WRITES)
def test_access_waits_for_a_restore_or_a_delete(client, method, path, body):
    put_mode(client, "read")
    before = stored()
    with one_replacement_at_a_time():
        response = client.request(method, path, json=body, headers=OWN)
    assert response.status_code == 409 and "restoring or deleting" in response.json()["detail"]
    assert stored() == before


def test_both_routers_under_api_assistant_answer(client):
    assert client.get("/api/assistant").status_code == 200
    assert client.get("/api/assistant/permissions").json() == []


# --- The address offered has to work -----------------------------------------


@pytest.mark.parametrize(
    ("reached_at", "given"),
    [("127.0.0.1", "127.0.0.1"), ("::1", "[::1]"), ("::ffff:127.0.0.1", "127.0.0.1")],
)
def test_the_address_is_the_loopback_one_the_server_answers_on(client, reached_at, given):
    assert routes._loopback_address((reached_at, 4321)) == given


@pytest.mark.parametrize("reached_at", ["192.168.1.5", "fe80::1", "127.0.0.2"])
def test_a_server_that_is_not_on_loopback_offers_no_address(client, reached_at, monkeypatch):
    monkeypatch.setattr(routes, "_listening", lambda request: (reached_at, 4321))
    status = client.get("/api/assistant").json()
    assert status["address"] is None and status["available"] is False
    assert "127.0.0.1" in status["unavailable_reason"]
    assert put_mode(client, "read").status_code == 409
    assert stored() == {}


def test_bound_to_ipv6_loopback_it_gives_the_address_that_answers(monkeypatch):
    quiet_models(monkeypatch)
    seeded_ledger()
    with serve(host="::1") as port:
        name = f"[::1]:{port}"
        own = [("Origin", f"http://{name}"), ("Content-Type", "application/json")]
        status, _, text = raw(port, "PUT", "/api/assistant/mode", own, {"mode": "read"}, host=name, to="::1")
        body = json.loads(text)
        assert status == 200 and body["address"] == f"http://[::1]:{port}/mcp", text
        assert raw(port, headers=bearer(body["token"]), body=LIST_TOOLS, host=name, to="::1")[0] == 200


def test_reached_over_the_network_it_looks_for_itself_on_loopback(monkeypatch):
    """Bound to every address and opened by the LAN one: the request cannot say whether
    loopback answers, so the app asks there."""
    quiet_models(monkeypatch)
    seeded_ledger()
    with serve() as port:
        assert routes._loopback_address(("192.168.1.5", port)) == "127.0.0.1"


def test_another_program_on_the_port_is_not_taken_for_the_app():
    """The address goes into an assistant's settings with the token beside it."""
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    class Other(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"instance": "somebody else"}')

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Other)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        assert routes._loopback_address(("192.168.1.5", server.server_port)) is None
    finally:
        server.shutdown()
        server.server_close()


def test_the_demo_cannot_turn_it_on(client, monkeypatch):
    monkeypatch.setattr(settings, "demo_mode", True)
    for method, path, body in WRITES:
        assert client.request(method, path, json=body, headers=OWN).status_code == 403
    for path in ("/api/assistant/mode/", "/API/Assistant/mode", "//api/assistant/token"):
        assert client.post(path, headers=OWN).status_code in (403, 404, 405)
    assert stored() == {}
    status = client.get("/api/assistant").json()
    assert status["available"] is False and "demo" in status["unavailable_reason"]


def test_without_the_package_it_says_so_and_stays_off(client, monkeypatch):
    from finance_copilot.assistant import server

    monkeypatch.setattr(server, "installed", lambda: False)
    status = client.get("/api/assistant").json()
    assert status["available"] is False and status["unavailable_reason"]
    assert put_mode(client, "read").status_code == 409
    assert stored() == {}


# --- Access never comes from a copy -------------------------------------------


def copy_has_access(data: bytes, tmp_path) -> list:
    path = tmp_path / "copy.db"
    path.write_bytes(data)
    with closing(sqlite3.connect(path)) as copy:
        return copy.execute("SELECT key FROM app_settings WHERE key LIKE 'assistant_%'").fetchall()


def test_backups_and_restore_points_leave_access_out(client, tmp_path):
    from finance_copilot.db.restore_points import create_restore_point, folder

    put_mode(client, "change")
    assert copy_has_access(client.get("/api/data/backup").content, tmp_path) == []
    with closing(get_connection()) as conn:
        point = create_restore_point(conn, reason="test", label="Test")
    assert copy_has_access((folder() / f"{point['id']}.db").read_bytes(), tmp_path) == []


def test_going_back_does_not_bring_back_revoked_access(client):
    from finance_copilot.db.restore_points import create_restore_point

    put_mode(client, "change")
    with closing(get_connection()) as conn:
        point = create_restore_point(conn, reason="test", label="Test")
    put_mode(client, "off")
    assert client.post(f"/api/data/restore-points/{point['id']}/restore").status_code == 200
    assert stored() == {"assistant_mode": "off"}


def test_restoring_a_file_that_holds_access_keeps_the_current_one(client, tmp_path):
    """Someone's copy of finance.db itself, token hash and all."""
    old = put_mode(client, "change").json()["token"]
    raw_copy = tmp_path / "raw.db"
    with closing(get_connection()) as conn, closing(sqlite3.connect(raw_copy)) as target:
        conn.backup(target)
    put_mode(client, "off")
    new = put_mode(client, "read").json()["token"]
    with open(raw_copy, "rb") as f:
        assert client.post("/api/data/restore", files={"file": ("b.db", f)}).status_code == 200
    assert stored() == {"assistant_mode": "read", "assistant_token_hash": access.digest(new)}
    assert access.digest(old) not in stored().values()


def test_a_file_that_holds_access_cannot_turn_it_on(client, tmp_path):
    put_mode(client, "change")
    raw_copy = tmp_path / "raw.db"
    with closing(get_connection()) as conn, closing(sqlite3.connect(raw_copy)) as target:
        conn.backup(target)
    with closing(get_connection()) as conn:
        conn.execute("DELETE FROM app_settings WHERE key LIKE 'assistant_%'")
        conn.commit()
    with open(raw_copy, "rb") as f:
        assert client.post("/api/data/restore", files={"file": ("b.db", f)}).status_code == 200
    assert stored() == {}


def raw_copy_of_the_ledger(tmp_path):
    path = tmp_path / "raw.db"
    with closing(get_connection()) as conn, closing(sqlite3.connect(path)) as target:
        conn.backup(target)
    return path


def test_a_restore_cut_off_after_the_swap_leaves_no_old_token(client, tmp_path, monkeypatch):
    old = put_mode(client, "change").json()["token"]
    raw_copy = raw_copy_of_the_ledger(tmp_path)
    put_mode(client, "off")

    def fail(conn):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(data, "forget_marker", fail)
    with pytest.raises(sqlite3.OperationalError):
        data._replace_ledger(raw_copy, label="Test")
    with closing(get_connection()) as conn:
        assert access.get_mode(conn) == "off"
        assert not access.token_matches(conn, old)


def test_going_back_does_not_alter_the_restore_point(client):
    from finance_copilot.db.restore_points import create_restore_point, folder

    with closing(get_connection()) as conn:
        point = create_restore_point(conn, reason="test", label="Test")
    path = folder() / f"{point['id']}.db"
    with closing(sqlite3.connect(path)) as copy:  # one a person kept, access and all
        copy.execute("INSERT INTO app_settings (key, value) VALUES ('assistant_mode', 'change')")
        copy.commit()
    before = path.read_bytes()
    assert client.post(f"/api/data/restore-points/{point['id']}/restore").status_code == 200
    assert path.read_bytes() == before
    assert stored() == {}


def test_delete_all_data_turns_access_off(client):
    put_mode(client, "change")
    assert client.post("/api/data/delete-all").status_code == 200
    assert stored() == {}
    assert client.get("/api/assistant").json()["mode"] == "off"


# --- Pages --------------------------------------------------------------------


def test_the_page_route_does_not_answer_for_the_endpoint(tmp_path):
    from fastapi import FastAPI

    from finance_copilot.main import add_page_routes

    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text("<html>the app</html>")
    pages = FastAPI()
    add_page_routes(pages, tmp_path)
    http = TestClient(pages)
    assert "the app" in http.get("/people").text
    assert "the app" in http.get("/mcpx").text
    for path in ("/mcp", "/mcp/", "/mcp/x", "/MCP", "//mcp", "/%6Dcp/", "/api/nope",
                 "/.well-known/oauth-protected-resource/mcp"):
        response = http.get("http://testserver" + path)
        assert response.status_code == 404, path
