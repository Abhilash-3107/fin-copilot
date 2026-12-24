"""What is sent fits the model's window, before every call of a turn.

Counted on the careful side: a token for each character that is not ASCII, for two
characters of JSON and for three of other text. What goes first: the results of earlier
turns but their facts, then this turn's earlier results, then the oldest turns. The
question just asked is never cut.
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
        return tokens(constrained.describe(tools), 2)
    return tokens(json.dumps([[t.name, t.description, t.schema] for t in tools], ensure_ascii=False), 2)


def facts_only(message: Message) -> Message:
    if message.role != "tool":
        return message
    try:
        result = json.loads(message.content)
    except ValueError:
        return message
    return replace(message, content=compact_json({k: result[k] for k in ("facts", "error") if k in result}))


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
    if over():
        latest = max((i for i, m in enumerate(now) if m.tool_calls), default=0)
        now = [facts_only(m) for m in now[:latest]] + now[latest:]
    while past and over():
        past = past[1:]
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
