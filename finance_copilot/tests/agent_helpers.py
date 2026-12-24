"""A demo ledger in a file, and the door an assistant comes through."""
from __future__ import annotations

from finance_copilot import changes
from finance_copilot.actions import agent
from finance_copilot.db.connection import get_connection

ACTOR = "mcp:Codex"


def ask(conn, name, arguments=None, *, actor=ACTOR, only=None):
    origin = "chat" if actor == "chat" else "mcp"
    return agent.call(conn, name, arguments, actor=actor, origin=origin, only=only)


def approve(conn, answer, **more):
    assert answer["status"] == "waiting", answer
    return changes.decide(conn, answer["change_id"], True, **more)


def outcome(conn, answer):
    return ask(conn, "get_change", {"id": answer["change_id"]})["facts"]


def rows(conn, query, *params):
    return [r[0] for r in conn.execute(query, params)]


def open_ledger():
    return get_connection()
