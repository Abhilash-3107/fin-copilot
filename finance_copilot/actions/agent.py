"""The actions as an assistant meets them: the one door for external agents and chat.

    for tool in tools("mcp", mode="read"): ...
    call(conn, "search_payments", {"limit": 5}, actor="mcp:Codex", origin="mcp")

A read runs and answers with its Output as plain JSON values. A write never applies from
here: it becomes a request the person approves (WriteAnswer). That half is not built yet,
so `call` refuses every write.
"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import BaseModel

from finance_copilot import actions
from finance_copilot.actions.errors import ActionError


class WriteAnswer(BaseModel):
    """What asking for a change answers, at once, without waiting for the person."""

    status: Literal["waiting", "applied", "unchanged"]
    change_id: str | None
    summary: str
    message: str


@dataclass(frozen=True)
class Tool:
    name: str
    summary: str
    input_schema: dict[str, Any]
    read_only: bool
    destructive: bool
    idempotent: bool
    tier: str | None  # None for a read
    action: actions.Action = field(repr=False)

    @property
    def output_schema(self) -> dict[str, Any]:
        """What a call answers. Built only when read: listing tools does not need it."""
        return self.action.output_schema if self.read_only else WriteAnswer.model_json_schema()


def tools(origin: str, mode: str = "change") -> list[Tool]:
    """What `origin` ("mcp" or "chat") may call in `mode` ("read" or "change"), in a fixed
    order. "off" has no tools."""
    if mode == "off":
        return []
    return [_tool(a) for a in actions.actions() if a.effect == "read" or mode == "change"]


def _tool(found: actions.Action) -> Tool:
    reads = found.effect == "read"
    return Tool(
        name=found.name,
        summary=found.summary,
        input_schema=found.input_schema,
        read_only=reads,
        # A write that does not say is taken to be destructive and unsafe to repeat.
        destructive=not reads and found.destructive is not False,
        idempotent=reads or bool(found.idempotent),
        tier=None if reads else found.tier,
        action=found,
    )


def call(
    conn: sqlite3.Connection,
    name: str,
    arguments: dict | None,
    *,
    actor: str,
    origin: str,
    conversation_id: str | None = None,
) -> dict:
    """Run one tool. Raises ActionError with a message written for the assistant.

    Whether `origin` may call a write at all is its front door's check."""
    found = actions.get_action(name)
    if found.effect == "read":
        return actions.run(conn, name, arguments).model_dump(mode="json")
    raise ActionError("conflict", "Changes cannot be asked for yet. Nothing was changed.")
