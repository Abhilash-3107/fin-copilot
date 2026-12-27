"""What is sent fits the model's window, before every call of a turn.

What is sent is only added to until the window is full, so that a provider's cache holds.
Then it is cut once, well below the window, and that cut stays (`fit`).

Counted on the careful side: a token for each character that is not ASCII, for two
characters of a result or of a call, and for three of other text and of the tools. What goes
first: the oldest results but their facts, this turn's newest excepted, then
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
_LOW = 0.6  # of the room: what a cut goes down to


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


def _told(message: Message) -> bool:
    """A look at how an earlier change stands, which the app added (asked.news)."""
    return bool(message.tool_calls) and all(c.id.startswith("told") for c in message.tool_calls)


def _turns(said: list[Message]) -> list[list[Message]]:
    """`said` a turn each: a question, what was told in front of it, and what was done."""
    starts = {0}
    for i, message in enumerate(said):
        if message.role != "user":
            continue
        start = i
        while True:
            before = start - 1
            while before >= 0 and said[before].role == "tool":
                before -= 1
            if before < 0 or not _told(said[before]):
                break
            start = before
        starts.add(start)
    ends = [*sorted(starts), len(said)]
    return [said[a:b] for a, b in zip(ends, ends[1:], strict=False)]


def _cut(
    said: list[Message], room: int, low: int, alone: list[str], first: int,
) -> tuple[list[Message], int]:
    """(`said`, without the system message, cut to hold in `room`; which question of the
    conversation is now the first). Past `room`, the cut goes down to `low`, so that the
    next calls have room to grow before another. When old turns go, the first question kept
    is written as `alone` has it, with everything that has changed since the start: what the
    turns that went had been told of it is not lost."""
    if size(said) <= room:
        return said, first
    turns = _turns(said)
    past, now = turns[:-1], list(turns[-1])
    # The results this turn was just given are what is being answered.
    latest = max((i for i, m in enumerate(now) if m.tool_calls and not _told(m)), default=len(now))

    def whole() -> list[Message]:
        return [*(m for turn in past for m in turn), *now]

    held = size(whole())
    # Oldest results first.
    for messages, end in [*((turn, len(turn)) for turn in past), (now, latest)]:
        for i in range(end):
            if held > low:
                cut = facts_only(messages[i])
                held -= size([messages[i]]) - size([cut])
                messages[i] = cut
    # Then the oldest turns, but not all of them for the sake of a question too big for `low`.
    enough = low if size(now) <= low else room
    while past and size(whole()) > enough:
        first += sum(m.role == "user" for m in past[0])
        past = past[1:]
        kept = past[0] if past else now
        for i, message in enumerate(kept):
            if message.role == "user" and first < len(alone):
                kept[i] = replace(message, content=alone[first])
    while size(whole()) > room and _drop_a_row(now, min(latest, len(now) - 1)):
        pass
    if size(whole()) > room:  # nothing else is left to give
        now = [facts_only(m) for m in now]
    return whole(), first


def fit(
    messages: list[Message], tools: list[Tool], provider: ChatProvider, alone: list[str] = (),
) -> list[Message]:
    """What is sent for `messages`. The calls made before this one are gone through again,
    so that what was cut for one of them stays cut, and nothing has to be kept."""
    system, rest = messages[:1], messages[1:]
    room = (provider.context_tokens or UNKNOWN_WINDOW) - ANSWER_ROOM - tools_size(tools, provider) - size(system)
    low = int(room * _LOW)
    said: list[Message] = []
    first = 0
    for message in rest:
        # Where the model was asked: before what it said, not before what the app added.
        if message.role == "assistant" and said and said[-1].role != "assistant" and not _told(message):
            said, first = _cut(said, room, low, alone, first)
        said.append(message)
    return [*system, *_cut(said, room, low, alone, first)[0]]


class Fitted:
    """`provider`, sent no more than its window holds."""

    def __init__(self, provider: ChatProvider, alone: list[str] = ()):
        """`alone`: each question of the conversation as it is written when it is the first
        one kept (turn.past_turns)."""
        self._provider, self._alone = provider, alone

    def __getattr__(self, name: str):
        return getattr(self._provider, name)

    def complete(self, messages: list[Message], tools: list[Tool], *, deadline: float) -> Iterator[TextDelta | Reply]:
        return self._provider.complete(
            fit(messages, tools, self._provider, self._alone), tools, deadline=deadline)
