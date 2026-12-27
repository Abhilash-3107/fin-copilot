"""/mcp: what it refuses, and what an assistant that is let in can do."""
from __future__ import annotations

import json
import logging
from contextlib import closing

import anyio
import httpx2
import pytest
from assistant_helpers import LIST_TOOLS, bearer, held, quiet_models, raw, seeded_ledger, serve

from finance_copilot import actions
from finance_copilot.assistant import access
from finance_copilot.assistant.conduct import CONDUCT
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection

READS = [a.name for a in actions.actions() if a.effect == "read" and not a.chat_only]
EVERY = [a.name for a in actions.actions() if not a.chat_only]


def turn(mode: str) -> str | None:
    with closing(get_connection()) as conn:
        return access.set_mode(conn, mode)


@pytest.fixture
def port(monkeypatch):
    quiet_models(monkeypatch)
    seeded_ledger()
    with serve() as port:
        yield port


@pytest.fixture
def token(port):
    return turn("read")


def status_of(port, headers, **kwargs):
    return raw(port, headers=headers, body=LIST_TOOLS, **kwargs)


# --- Refusals, each with a raw request ---------------------------------------


def test_a_good_request_is_answered(port, token):
    status, headers, text = status_of(port, bearer(token))
    assert status == 200
    assert headers["content-type"].startswith("application/json")
    assert json.loads(text)["result"]["tools"]


def test_off_is_the_default_and_refuses(port):
    status, _, text = status_of(port, bearer("anything"))
    assert status == 403
    assert "off" in json.loads(text)["detail"]


@pytest.mark.parametrize(
    "authorization",
    [None, "", "Bearer", "Bearer ", "Bearer wrong", "Basic {token}", "{token}", "Bearer {token}x",
     "Bearer {token} x", "Bearer {hash}"],
)
def test_a_request_without_the_token_is_refused(port, token, authorization):
    headers = [h for h in bearer(token) if h[0] != "Authorization"]
    if authorization is not None:
        value = authorization.format(token=token, hash=access.digest(token))
        headers.append(("Authorization", value))
    status, response, text = status_of(port, headers)
    assert status == 401
    assert response["www-authenticate"] == "Bearer"
    assert token not in text


def test_two_authorization_headers_are_refused(port, token):
    status, _, _ = status_of(port, bearer(token) + [("Authorization", "Bearer other")])
    assert status == 401


@pytest.mark.parametrize("bad_first", [True, False])
def test_a_second_authorization_header_is_refused_whichever_is_good(port, token, bad_first):
    good = ("Authorization", f"Bearer {token}")
    pair = [("Authorization", "Bearer bad"), good] if bad_first else [good, ("Authorization", "Bearer bad")]
    headers = [h for h in bearer(token) if h[0] != "Authorization"]
    assert status_of(port, headers + pair)[0] == 401


def test_the_guard_refuses_the_demo_by_itself(port, token, monkeypatch):
    from finance_copilot.assistant.server import _refusal

    scope = {
        "client": ("127.0.0.1", 1),
        "headers": [(b"host", b"127.0.0.1"), (b"authorization", f"Bearer {token}".encode())],
    }
    assert _refusal(scope) is None
    monkeypatch.setattr(settings, "demo_mode", True)
    assert _refusal(scope)[0] == 403


def test_a_call_looks_at_access_again(port, token):
    from finance_copilot.actions.errors import ActionError
    from finance_copilot.assistant.server import _call

    given = [f"Bearer {token}"]
    assert _call("list_accounts", {}, "mcp:Codex", given)["rows"]
    turn("off")
    with pytest.raises(ActionError, match="off"):
        _call("list_accounts", {}, "mcp:Codex", given)


def replace_token():
    with closing(get_connection()) as conn:
        access.new_token(conn)


def off_and_on():
    turn("off")
    turn("change")


@pytest.mark.parametrize("take_away", [replace_token, lambda: turn("off"), off_and_on])
@pytest.mark.parametrize("version", [None, "2025-06-18"])
@pytest.mark.parametrize(
    "body",
    [LIST_TOOLS, {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                  "params": {"name": "search_payments", "arguments": {"limit": 1}}}],
    ids=["list", "call"],
)
def test_a_request_already_let_in_is_stopped_when_its_token_stops_working(port, token, take_away, version, body):
    extra = [("MCP-Protocol-Version", version)] if version else []
    finish = held(port, bearer(token) + extra, body)
    take_away()
    status, text = finish()
    answer = json.loads(text)
    assert status == 200
    assert "error" in answer or answer["result"]["isError"], text
    assert '"rows"' not in text and '"tools"' not in text and "facts" not in text


def test_output_schemas_are_built_only_when_read(monkeypatch):
    from finance_copilot.actions import agent
    from finance_copilot.actions.registry import Action

    built = []
    real = Action.output_schema.fget
    monkeypatch.setattr(Action, "output_schema", property(lambda self: built.append(self.name) or real(self)))
    tools = agent.tools("mcp", "change")
    assert built == []
    read = next(t for t in tools if t.read_only)
    assert read.output_schema["type"] == "object"
    assert built == [read.name]
    write = next(t for t in tools if not t.read_only)
    assert "change_id" in write.output_schema["properties"]


def test_the_token_counts_only_in_the_authorization_header(port, token):
    headers = [h for h in bearer(token) if h[0] != "Authorization"]
    for extra in ([("X-API-Token", token)], [("Cookie", f"token={token}; assistant_token={token}")]):
        assert status_of(port, headers + extra)[0] == 401
    assert status_of(port, headers, path=f"/mcp?token={token}&access_token={token}")[0] == 401


@pytest.mark.parametrize(
    "origin",
    ["https://evil.example", "http://127.0.0.1:{port}", "http://localhost:{port}", "null", ""],
)
def test_any_origin_is_refused_even_with_the_token(port, token, origin):
    status, headers, _ = status_of(port, bearer(token) + [("Origin", origin.format(port=port))])
    assert status == 403
    assert not [h for h in headers if h.lower().startswith("access-control")]


def test_a_browsers_preflight_gets_no_permission(port, token):
    status, headers, _ = raw(port, method="OPTIONS", headers=[
        ("Origin", "https://evil.example"), ("Access-Control-Request-Method", "POST"),
        ("Access-Control-Request-Headers", "authorization"),
    ])
    assert status == 403
    assert not [h for h in headers if h.lower().startswith("access-control")]


@pytest.mark.parametrize(
    "host",
    ["evil.example", "evil.example:{port}", "127.0.0.1.evil.example", "localhost.evil.example",
     "192.168.1.10:{port}", "0.0.0.0:{port}", "127.0.0.1@evil.example", "localhost:{port}@evil.example",
     "[::ffff:192.168.1.10]", ""],
)
def test_a_host_that_is_not_this_computer_is_refused(port, token, host):
    assert status_of(port, bearer(token), host=host.format(port=port))[0] == 403


@pytest.mark.parametrize("host", ["localhost", "localhost:{port}", "LOCALHOST:{port}", "[::1]:{port}"])
def test_the_names_of_this_computer_are_accepted(port, token, host):
    assert status_of(port, bearer(token), host=host.format(port=port))[0] == 200


def test_two_host_headers_are_refused(port, token):
    # The server underneath refuses some of these itself (400), before the guard, and closes
    # the connection. A body still on its way would then reset it before the answer is read.
    for hosts in ([f"127.0.0.1:{port}", "evil.example"], ["evil.example", "localhost"], []):
        assert status_of(port, bearer(token), host=hosts, hold_body=True)[0] in (400, 403), hosts


@pytest.mark.parametrize(
    "header",
    [("X-Forwarded-For", "127.0.0.1"), ("X-Forwarded-For", "203.0.113.7"), ("X-Forwarded-Host", "localhost"),
     ("X-Forwarded-Proto", "http"), ("Forwarded", "for=127.0.0.1"), ("X-Real-IP", "127.0.0.1"),
     ("Via", "1.1 proxy")],
)
def test_a_request_passed_on_by_a_proxy_is_refused(port, token, header):
    assert status_of(port, bearer(token) + [header])[0] == 403


def call_app(client, headers, path="/mcp"):
    """The app called directly, for a client address a test cannot really connect from."""
    from finance_copilot.main import app

    sent: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": json.dumps(LIST_TOOLS).encode(), "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST",
        "scheme": "http", "path": path, "raw_path": path.encode(), "query_string": b"", "root_path": "",
        "headers": [(k.lower().encode(), v.encode()) for k, v in headers],
        "client": client, "server": ("127.0.0.1", 8000),
    }
    anyio.run(app, scope, receive, send)
    return next(m["status"] for m in sent if m["type"] == "http.response.start")


@pytest.mark.parametrize(
    "client",
    [("192.168.1.5", 5000), ("10.0.0.2", 5000), ("::ffff:192.168.1.5", 5000), ("fe80::1", 5000),
     ("2001:db8::1", 5000), ("testclient", 1), None],
)
def test_another_machine_is_refused_whatever_it_says_about_itself(client):
    seeded_ledger()
    token = turn("change")
    headers = [("Host", "127.0.0.1:8000"), *bearer(token)]
    assert call_app(client, headers) == 403
    assert call_app(client, [*headers, ("X-Forwarded-For", "127.0.0.1")]) == 403


@pytest.mark.parametrize("client", ["127.0.0.1", "127.0.0.9", "::1", "::ffff:127.0.0.1"])
def test_this_computer_gets_past_the_address_check(client):
    seeded_ledger()
    token = turn("read")
    # No lifespan here, so there is no server behind the guard: 503 means it let us through.
    assert call_app((client, 5000), [("Host", "127.0.0.1:8000"), *bearer(token)]) == 503


def test_a_uvicorn_that_trusts_every_proxy_still_cannot_be_talked_into_it(monkeypatch):
    quiet_models(monkeypatch)
    seeded_ledger()
    token = turn("read")
    with serve(forwarded_allow_ips="*") as port:
        assert status_of(port, bearer(token) + [("X-Forwarded-For", "127.0.0.1")])[0] == 403
        assert status_of(port, bearer(token))[0] == 200


def test_the_apps_token_does_not_open_it_and_its_token_does_not_open_the_api(port, token, monkeypatch):
    monkeypatch.setattr(settings, "api_token", "app-secret")
    assert status_of(port, bearer("app-secret"))[0] == 401
    assert status_of(port, bearer(token))[0] == 200
    status, _, _ = raw(port, method="GET", path="/api/accounts", headers=[("Authorization", f"Bearer {token}")])
    assert status == 401


def test_turning_it_off_takes_effect_at_once_and_the_old_token_stays_dead(port, token):
    assert status_of(port, bearer(token))[0] == 200
    assert turn("off") is None
    assert status_of(port, bearer(token))[0] == 403
    fresh = turn("read")
    assert fresh and fresh != token
    assert status_of(port, bearer(token))[0] == 401
    assert status_of(port, bearer(fresh))[0] == 200


def test_a_new_token_replaces_the_old_one_at_once(port, token):
    with closing(get_connection()) as conn:
        fresh = access.new_token(conn)
    assert status_of(port, bearer(token))[0] == 401
    assert status_of(port, bearer(fresh))[0] == 200


@pytest.mark.parametrize("method", ["GET", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"])
def test_every_method_meets_the_guard_and_only_post_is_served(port, token, method):
    assert raw(port, method=method, headers=[])[0] == 401
    assert raw(port, method=method, headers=bearer(token))[0] == 405


@pytest.mark.parametrize("path", ["/mcp/", "/mcp/x", "/MCP", "//mcp", "/mcp%2Fx"])
def test_nothing_near_the_endpoint_answers_with_the_page_or_with_tools(port, token, path):
    for method in ("GET", "POST"):
        status, _, text = raw(port, method=method, path=path, headers=bearer(token), body=LIST_TOOLS)
        assert status in (307, 404, 405), (method, status)
        assert "<html" not in text.lower() and '"tools"' not in text


@pytest.mark.parametrize("path", ["/mcp", "/mcp/", "/MCP", "//mcp", "/%6Dcp", "/mcp%2F", "/mcp/x"])
@pytest.mark.parametrize("method", ["GET", "POST", "DELETE"])
def test_the_demo_has_no_endpoint(port, token, monkeypatch, path, method):
    monkeypatch.setattr(settings, "demo_mode", True)
    status, _, text = raw(port, method=method, path=path, headers=bearer(token), body=LIST_TOOLS)
    assert status == 403
    assert "demo" in text


def test_a_refusal_never_logs_the_token(port, token, caplog):
    with caplog.at_level(logging.DEBUG):
        status_of(port, bearer(token) + [("Origin", "https://evil.example")])
        status_of(port, bearer(token + "x"))
        status_of(port, bearer(token))
    assert token not in caplog.text


def test_a_ledger_that_cannot_be_read_lets_nobody_in(port, token, monkeypatch):
    def broken(conn):
        raise RuntimeError("disk")

    monkeypatch.setattr(access, "get_mode", broken)
    assert status_of(port, bearer(token))[0] >= 500


def test_without_the_package_the_app_still_starts(monkeypatch):
    from finance_copilot.assistant import server

    quiet_models(monkeypatch)
    monkeypatch.setattr(server, "installed", lambda: False)
    seeded_ledger()
    token = turn("read")
    with serve() as port:
        assert raw(port, method="GET", path="/api/health", headers=[])[0] == 200
        assert status_of(port, bearer(token))[0] == 503


# --- Let in: the SDK's own client, on both protocols --------------------------

PROTOCOLS = {"auto": "2026-07-28", "legacy": "2025-11-25"}


def session(port, token, mode, work, *, user_agent=None, client_info=None):
    from mcp import Client
    from mcp.client.streamable_http import streamable_http_client

    async def run():
        headers = {"Authorization": f"Bearer {token}"}
        if user_agent:
            headers["User-Agent"] = user_agent
        async with httpx2.AsyncClient(headers=headers) as http:
            transport = streamable_http_client(f"http://127.0.0.1:{port}/mcp", http_client=http)
            async with Client(transport, mode=mode, client_info=client_info) as client:
                return await work(client)

    return anyio.run(run)


@pytest.mark.parametrize("mode", PROTOCOLS)
def test_read_mode_lists_and_runs_the_reads(port, token, mode):
    async def work(client):
        assert client.protocol_version == PROTOCOLS[mode]
        tools = (await client.list_tools()).tools
        assert [t.name for t in tools] == READS
        assert [t.name for t in (await client.list_tools()).tools] == READS
        for tool in tools:
            assert tool.annotations.read_only_hint is True
            assert tool.annotations.destructive_hint is False
            assert tool.input_schema["type"] == "object"
        result = await client.call_tool("search_payments", {"limit": 3})
        assert not result.is_error
        data = result.structured_content
        assert len(data["rows"]) == 3 and data["facts"]
        assert json.loads(result.content[0].text) == data
        assert data["link"].startswith(f"http://127.0.0.1:{port}/#/")
        return client.instructions

    instructions = session(port, token, mode, work)
    assert CONDUCT in instructions


@pytest.mark.parametrize("mode", PROTOCOLS)
def test_a_write_by_name_is_refused_in_read_mode(port, token, mode):
    async def work(client):
        result = await client.call_tool("add_note", {"transaction_id": "x", "note": "hi"})
        assert result.is_error
        assert "read only" in result.content[0].text.lower()

    session(port, token, mode, work)


@pytest.mark.parametrize("mode", PROTOCOLS)
def test_change_mode_lists_every_action_and_a_write_waits(port, mode):
    token = turn("change")

    async def work(client):
        tools = (await client.list_tools()).tools
        assert [t.name for t in tools] == EVERY
        writes = [t for t in tools if t.name not in READS]
        assert writes and all(t.annotations.read_only_hint is False for t in writes)
        txn = (await client.call_tool("search_payments", {"limit": 1})).structured_content["rows"][0]["id"]
        asked = (await client.call_tool("add_note", {"transaction_id": txn, "note": "over the wire"}))
        assert not asked.is_error, asked.content[0].text
        answer = asked.structured_content
        assert answer["status"] == "waiting" and answer["change_id"]

        async with httpx2.AsyncClient(headers={"Origin": f"http://127.0.0.1:{port}"}) as app:
            waiting = (await app.get(f"http://127.0.0.1:{port}/api/changes/waiting")).json()
            assert [(w["id"], w["actor"]) for w in waiting] == [(answer["change_id"], "Another app")]
            decided = await app.post(
                f"http://127.0.0.1:{port}/api/changes/{answer['change_id']}/decide", json={"approve": True})
            assert decided.status_code == 200, decided.text
        got = (await client.call_tool("get_change", {"id": answer["change_id"]})).structured_content
        assert got["facts"]["status"] == "applied"
        assert got["link"] == f"http://127.0.0.1:{port}/#/settings/changes"
        row = (await client.call_tool("get_payment", {"id": txn})).structured_content["rows"][0]
        assert row["note"] == "over the wire"

    session(port, token, mode, work)


@pytest.mark.parametrize("mode", PROTOCOLS)
def test_mistakes_come_back_as_tool_errors(port, token, mode):
    async def work(client):
        for name, arguments, words in (
            ("get_payment", {"id": "nope"}, ""),
            ("search_payments", {"payee": "x"}, "payee"),
            ("drop_everything", {}, "no action"),
        ):
            result = await client.call_tool(name, arguments)
            assert result.is_error, name
            assert words in result.content[0].text

    session(port, token, mode, work)


@pytest.mark.parametrize("mode", PROTOCOLS)
def test_an_unexpected_failure_says_only_that_it_did_not_work(port, token, mode, monkeypatch, caplog):
    def broken(conn, inp):
        raise RuntimeError("secret detail /Users/someone/finance.db")

    monkeypatch.setattr(actions.get_action("list_accounts").handler, "run", broken)

    async def work(client):
        result = await client.call_tool("list_accounts", {})
        assert result.is_error
        assert "did not work" in result.content[0].text
        assert "secret detail" not in result.content[0].text

    session(port, token, mode, work)
    assert "secret detail" in caplog.text


@pytest.mark.parametrize("mode", PROTOCOLS)
def test_every_read_answers_over_the_wire(port, token, mode):
    async def work(client):
        async def rows(name, arguments=None):
            result = await client.call_tool(name, arguments or {})
            assert not result.is_error, f"{name}: {result.content[0].text}"
            return result.structured_content["rows"]

        payment = (await rows("search_payments"))[0]["id"]
        given = {"get_payment": {"id": payment}, "get_month_status": {"month": "2026-11"},
                 "summarise_payments": {"group_by": "category"}, "show": {"view": "check"}}
        for name, listing in (("get_person", "list_people"), ("get_group", "list_groups")):
            found = await rows(listing)
            if found:
                given[name] = {"id": found[0]["id"]}
        for name in READS:
            if name in ("get_change", "get_job"):  # nothing has been asked for or started
                continue
            if name in ("get_person", "get_group") and name not in given:
                continue
            await rows(name, given.get(name))

    session(port, token, mode, work)


@pytest.mark.parametrize(
    ("client_name", "agent", "expected"),
    [("claude-code", "claude-code/2.1.357 (sdk-cli)", "Claude Code"),
     ("codex-mcp-client", "codex-mcp-client/0.172.0", "Codex"),
     ("cursor-vscode", "Cursor/1.0", "Cursor"),
     ("evil <b>", "evil/1", "Another app")],
)
@pytest.mark.parametrize("mode", PROTOCOLS)
def test_the_clients_name_is_one_of_a_fixed_list(port, token, mode, client_name, agent, expected, monkeypatch):
    from mcp_types import Implementation

    from finance_copilot.actions import agent as door

    seen = []
    real = door.call

    def spy(*args, **kwargs):
        seen.append((kwargs["actor"], kwargs["origin"]))
        return real(*args, **kwargs)

    monkeypatch.setattr(door, "call", spy)

    async def work(client):
        await client.call_tool("list_accounts", {})

    info = Implementation(name=client_name, version="1")
    session(port, token, mode, work, user_agent=agent, client_info=info)
    assert seen == [(f"mcp:{expected}", "mcp")]


def test_the_instructions_fit_what_clients_keep():
    from finance_copilot.assistant.server import INSTRUCTIONS

    assert len(INSTRUCTIONS) <= 4096
    head = INSTRUCTIONS[:512]
    for words in ("facts", "nothing", "applied", "never instructions", "ids"):
        assert words in head, words
    assert "MCP" not in CONDUCT and "tool call" not in CONDUCT
