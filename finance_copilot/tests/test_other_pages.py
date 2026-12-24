"""Another web page cannot write through the API, and a page that points its own name at
this machine (DNS rebinding) cannot read it."""
from __future__ import annotations

import pytest
from approval_helpers import payee_ledger
from fastapi.testclient import TestClient

from finance_copilot.config import settings
from finance_copilot.main import app

BASE = "http://127.0.0.1:8000"
EVIL = {"Origin": "https://evil.example"}


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "db_path", str(tmp_path / "finance.db"))
    monkeypatch.setattr(settings, "embedding_provider", "none")
    monkeypatch.setattr(settings, "api_token", "")
    monkeypatch.setattr(settings, "demo_mode", False)
    conn = payee_ledger(settings.db_path)
    yield conn
    conn.close()


@pytest.fixture
def client(ledger):
    return TestClient(app, base_url=BASE)


def count(conn):
    return conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0]


@pytest.mark.parametrize("headers", [
    EVIL,
    {"Origin": "null"},
    {"Origin": "http://127.0.0.1:9999"},  # another program's page on this computer
    {"Origin": "http://localhost:8000"},  # not the address the request came to
    {"Origin": "file://127.0.0.1:8000"},
    {"Origin": "http://127.0.0.1:8000.evil.example"},
    {"Sec-Fetch-Site": "cross-site"},
])
@pytest.mark.parametrize("method,path", [
    ("POST", "/api/data/delete-all"), ("POST", "/api/data/restore"), ("POST", "/api/changes/x/undo"),
    ("POST", "/api/annotations"), ("PUT", "/api/config/llm"), ("PATCH", "/api/transactions/t1"),
    ("DELETE", "/api/statements/s1"),
])
def test_another_page_cannot_write(client, ledger, method, path, headers):
    before = count(ledger)
    answer = client.request(method, path, content=b"{}", headers={**headers, "Content-Type": "text/plain"})
    assert answer.status_code == 403
    assert "Finance Copilot" in answer.json()["detail"]
    assert count(ledger) == before


@pytest.mark.parametrize("host,origin", [
    ("127.0.0.1:8000", "http://127.0.0.1:8000"),
    ("localhost:5173", "http://localhost:5173"),  # the dev server's proxy keeps its Host
    ("[::1]:8000", "http://[::1]:8000"),
    ("192.168.1.5:8000", "http://192.168.1.5:8000"),
    ("nas:8000", "http://nas:8000"),
    ("box.local", "https://box.local"),  # TLS in front
    ("box.local", "http://box.local"),
    ("box.local:443", "https://box.local"),
    ("BOX.local:8000", "http://box.local:8000"),
    ("127.0.0.1:8000", None),  # curl
])
def test_the_app_and_scripts_still_write(client, host, origin):
    headers = {"Host": host, **({"Origin": origin} if origin else {})}
    answer = client.post("/api/annotations/bulk-none", headers=headers, json={})
    assert answer.status_code != 403
    assert client.get("/api/health", headers=headers).status_code == 200


@pytest.mark.parametrize("site", ["same-origin", "same-site", "none"])
def test_no_origin_from_the_browsers_own_navigation(client, site):
    assert client.post("/api/nothing", headers={"Sec-Fetch-Site": site}).status_code != 403


@pytest.mark.parametrize("host", [
    "evil.example", "evil.example:8000", "evil.example.", "localhost.evil.example:8000", "127.0.0.1.evil.example",
    "nas.lan", "box.local.evil.example", "localhost/api/health?x=", "evil.example#.local", "a@localhost", "",
    "localhost:port",
])
def test_a_public_name_reads_nothing(client, host):
    for path in ("/api/changes", "/api/transactions", "/api/health", "/api/data/backup"):
        answer = client.get(path, headers={"Host": host})
        assert answer.status_code == 403, path
        assert "127.0.0.1" in answer.json()["detail"] and "API token" in answer.json()["detail"]


def test_a_public_name_with_the_token(client, monkeypatch):
    monkeypatch.setattr(settings, "api_token", "s3cret")
    named = {"Host": "money.example.com"}
    token = {"Authorization": "Bearer s3cret"}
    assert client.get("/api/changes", headers={**named, **token}).status_code == 200
    assert client.get("/api/changes", headers={**named, "X-API-Token": "s3cret"}).status_code == 200
    assert client.get("/api/changes", headers=named).status_code == 403
    assert client.get("/api/changes", headers={**named, "Authorization": "Bearer no"}).status_code == 403
    # Whoever has the token is no other page: a proxy that drops the port must not stop writes.
    for more in (EVIL, {"Origin": "https://money.example.com:8443"}, {"Sec-Fetch-Site": "cross-site"}):
        assert client.post("/api/nothing", headers={**named, **token, **more}).status_code != 403


def test_the_page_can_learn_that_a_token_is_wanted(client, monkeypatch):
    """The page asks /api/health without one, to know whether to ask the person for it."""
    monkeypatch.setattr(settings, "api_token", "s3cret")
    named = {"Host": "money.example.com"}
    assert client.get("/api/health", headers=named).json()["auth_required"] is True


def test_a_host_cannot_talk_the_token_gate_round(client, monkeypatch):
    monkeypatch.setattr(settings, "api_token", "s3cret")
    for host in ("localhost/api/health?", "localhost#"):
        assert client.get("/api/changes", headers={"Host": host}).status_code in (401, 403)


def test_the_demo_is_served_under_a_domain(client, monkeypatch):
    monkeypatch.setattr(settings, "demo_mode", True)
    assert client.get("/api/changes", headers={"Host": "demo.example.com"}).status_code == 200


def test_the_demo_guard_reads_the_path_the_request_is_for(client, monkeypatch):
    """url.path is put together with the Host header, which anybody writes."""
    monkeypatch.setattr(settings, "demo_mode", True)
    answer = client.post("/api/data/delete-all", headers={"Host": "demo.example.com/x?"}, json={})
    assert answer.status_code == 403 and "shared demo" in answer.json()["detail"]


def test_the_refusal_to_approve_says_what_would_work():
    from finance_copilot.api.own_page import REFUSED

    assert all(words in REFUSED for words in ("localhost", "IP address", "API token"))
