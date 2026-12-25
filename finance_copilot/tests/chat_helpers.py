"""A ledger, a scripted model and a fake model server for the chat tests."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from finance_copilot.chat.types import Reply, TextDelta, ToolCall, Usage
from finance_copilot.db.connection import init_db
from finance_copilot.demo_seed import seed

TODAY = date(2026, 11, 15)


def ledger() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    init_db(conn)
    seed(conn, TODAY)
    return conn


def snapshot(conn: sqlite3.Connection) -> list[str]:
    return list(conn.iterdump())


def call(name: str, arguments=None, id: str = "c1") -> ToolCall:
    return ToolCall(id=id, name=name, arguments={} if arguments is None else arguments)


def says(text: str) -> Reply:
    return Reply(text=text, usage=Usage(10, 2))


def asks(*calls: ToolCall) -> Reply:
    return Reply(text="", tool_calls=calls, usage=Usage(10, 2))


class ScriptedProvider:
    """Plays one scripted step for each `complete`. A step is a Reply, an exception to
    raise, or a function of (messages, deadline) returning a Reply."""

    provider = "openai"
    model = "scripted"
    hosted = False
    context_tokens = None

    def __init__(self, *steps):
        self.steps = list(steps)
        self.seen: list[list] = []
        self.deadlines: list[float] = []
        self.open = 0

    def complete(self, messages, tools, *, deadline):
        self.seen.append(list(messages))
        self.deadlines.append(deadline)
        step = self.steps.pop(0)
        self.open += 1
        try:
            if isinstance(step, BaseException):
                raise step
            reply = step(messages, deadline) if callable(step) else step
            for word in reply.text.split(" ") if reply.text else []:
                yield TextDelta(word + " ")
            yield reply
        finally:
            self.open -= 1


class FakeServer:
    """An HTTP server that answers each POST with the next scripted response.

    A response is a dict: status (200), headers, body (a dict, sent as JSON) or lines
    (strings sent one by one, each flushed), delay (seconds before the headers), gap
    (seconds between lines) and cut (drop the connection without ending the body)."""

    def __init__(self):
        self.responses: list[dict] = []
        self.requests: list[tuple[str, dict, dict]] = []
        self.broken = threading.Event()
        server = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get("content-length", 0))
                body = json.loads(self.rfile.read(length) or b"{}")
                server.requests.append((self.path, body, dict(self.headers)))
                spec = server.responses.pop(0) if server.responses else {"status": 500, "body": {}}
                time.sleep(spec.get("delay", 0))
                try:
                    self._send(spec)
                except (BrokenPipeError, ConnectionResetError, ValueError):
                    server.broken.set()

            def _send(self, spec):
                self.send_response(spec.get("status", 200))
                for key, value in spec.get("headers", {}).items():
                    self.send_header(key, value)
                if "lines" not in spec:
                    data = json.dumps(spec.get("body", {})).encode()
                    self.send_header("content-length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                self.send_header("transfer-encoding", "chunked")
                self.end_headers()
                for line in spec["lines"]:
                    data = (line + "\n").encode()
                    self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
                    self.wfile.flush()
                    time.sleep(spec.get("gap", 0))
                if spec.get("cut"):
                    self.close_connection = True
                    return
                self.wfile.write(b"0\r\n\r\n")

        class Quiet(ThreadingHTTPServer):
            daemon_threads = True

            def handle_error(self, request, client_address):
                server.broken.set()  # the client went away

        self._httpd = Quiet(("127.0.0.1", 0), Handler)
        threading.Thread(target=self._httpd.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self._httpd.server_port}"

    def close(self):
        self._httpd.shutdown()
        self._httpd.server_close()


def sse(*chunks, done: bool = True) -> list[str]:
    lines = []
    for chunk in chunks:
        lines += [f"data: {json.dumps(chunk)}", ""]
    return lines + (["data: [DONE]", ""] if done else [])


def delta(content=None, tool_calls=None, finish=None) -> dict:
    d = {}
    if content is not None:
        d["content"] = content
    if tool_calls is not None:
        d["tool_calls"] = tool_calls
    return {"choices": [{"index": 0, "delta": d, "finish_reason": finish}]}


def ndjson(*chunks) -> list[str]:
    return [json.dumps(c) for c in chunks]
