"""What is sent fits the model's window, before every call of a turn.

Counted on the careful side: a token for each character that is not ASCII, for two
characters of a result or of a call, and for three of other text and of the tools. What goes
first: the results of earlier turns but their facts, then this turn's earlier results, then
the oldest turns, then the newest result's rows from its end. The question just asked is
never cut.
"""
from __future__ import annotations

import json
from collections.abc import Iterator
from dataclasses import replace

from finance_copilot.chat.loop import compact_json
from finance_copilot.chat.providers import constrained
from finance_copilot.chat.types import ChatProvider, Message, Reply, TextDelta, Tool

UNKNOWN_WINDOW = 32_000  # for a hosted model that does not say
ANSWER_ROOM = 2_000


def tokens(text: str, chars_a_token: int) -> int:
    ascii_ = len(text.encode("ascii", "ignore"))
    return len(text) - ascii_ + ascii_ // chars_a_token


def size(messages: list[Message]) -> int:
    return sum(
        tokens(m.content, 2 if m.role == "tool" else 3)
        + sum(tokens(c.name + json.dumps(c.arguments, ensure_ascii=False), 2) for c in m.tool_calls) + 8
        for m in messages)


def tools_size(tools: list[Tool], provider: ChatProvider) -> int:
    if provider.provider == "local" or getattr(provider, "constrained", False):
        return tokens(constrained.describe(tools), 3)
    return tokens(json.dumps([[t.name, t.description, t.schema] for t in tools], ensure_ascii=False), 3)


def facts_only(message: Message) -> Message:
    if message.role != "tool":
        return message
    try:
        result = json.loads(message.content)
    except ValueError:
        return message
    if "change_id" in result:  # what became of a change is all of its result
        return message
    return replace(message, content=compact_json({k: result[k] for k in ("facts", "error") if k in result}))


def _drop_a_row(messages: list[Message], after: int) -> bool:
    """Take the last row off the largest result from `after` on, and count it in `more`."""
    found = []
    for i in range(after, len(messages)):
        if messages[i].role == "tool":
            try:
                result = json.loads(messages[i].content)
            except ValueError:
                continue
            if result.get("rows"):
                found.append((len(messages[i].content), i, result))
    if not found:
        return False
    _, i, result = max(found, key=lambda f: f[0])
    result["rows"].pop()
    result["more"] = result.get("more", 0) + 1
    messages[i] = replace(messages[i], content=compact_json(result))
    return True


def fit(messages: list[Message], tools: list[Tool], provider: ChatProvider) -> list[Message]:
    system, rest = messages[:1], messages[1:]
    turns: list[list[Message]] = []
    for message in rest:
        if message.role == "user" or not turns:
            turns.append([])
        turns[-1].append(message)
    past, now = turns[:-1], turns[-1] if turns else []
    room = (provider.context_tokens or UNKNOWN_WINDOW) - ANSWER_ROOM - tools_size(tools, provider) - size(system)

    def over() -> bool:
        return size([m for turn in past for m in turn] + now) > room

    if over():
        past = [[facts_only(m) for m in turn] for turn in past]
    latest = max((i for i, m in enumerate(now) if m.tool_calls), default=0)
    if over():
        now = [facts_only(m) for m in now[:latest]] + now[latest:]
    while past and over():
        past = past[1:]
    now = list(now)
    while over() and _drop_a_row(now, latest):
        pass
    if over():  # nothing else is left to give
        now = [facts_only(m) for m in now]
    return [*system, *(m for turn in past for m in turn), *now]


class Fitted:
    """`provider`, sent no more than its window holds."""

    def __init__(self, provider: ChatProvider):
        self._provider = provider

    def __getattr__(self, name: str):
        return getattr(self._provider, name)

    def complete(self, messages: list[Message], tools: list[Tool], *, deadline: float) -> Iterator[TextDelta | Reply]:
        return self._provider.complete(fit(messages, tools, self._provider), tools, deadline=deadline)
