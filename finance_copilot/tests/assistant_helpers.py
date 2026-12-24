"""A real server on a free port, and raw requests to it, for the assistant tests."""
from __future__ import annotations

import contextlib
import http.client
import json
import socket
import threading
import time
from datetime import date

import uvicorn

from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.demo_seed import seed

LIST_TOOLS = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}


def seeded_ledger() -> None:
    conn = get_connection()
    try:
        init_db(conn)
        seed(conn, date(2026, 12, 20))
        # Stored too: a restore puts the settings back to what the ledger says.
        for key in ("llm_provider", "embedding_provider"):
            conn.execute("INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, 'none')", (key,))
        conn.commit()
    finally:
        conn.close()


def quiet_models(monkeypatch) -> None:
    """No model and no embeddings, so starting the app probes and re-embeds nothing."""
    monkeypatch.setattr(settings, "llm_provider", "none")
    monkeypatch.setattr(settings, "embedding_provider", "none")


@contextlib.contextmanager
def serve(**config):
    """The app on a free loopback port, lifespan and all. Yields the port."""
    from finance_copilot.main import app

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning", **config))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 30
    while not server.started:
        assert thread.is_alive() and time.monotonic() < deadline, "the server did not start"
        time.sleep(0.02)
    try:
        yield port
    finally:
        server.should_exit = True
        thread.join(30)
        sock.close()


def raw(port, method="POST", path="/mcp", headers=(), body=None, host=None):
    """One request with exactly these headers (pairs, so one can be sent twice).
    Returns (status, headers, text)."""
    payload = b"" if body is None else json.dumps(body).encode()
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
    try:
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for value in [f"127.0.0.1:{port}"] if host is None else [host] if isinstance(host, str) else host:
            conn.putheader("Host", value)
        for name, value in headers:
            conn.putheader(name, value)
        conn.putheader("Content-Length", str(len(payload)))
        conn.endheaders(payload)
        response = conn.getresponse()
        return response.status, dict(response.getheaders()), response.read().decode()
    finally:
        conn.close()


def bearer(token):
    return [
        ("Authorization", f"Bearer {token}"),
        ("Content-Type", "application/json"),
        ("Accept", "application/json, text/event-stream"),
    ]
