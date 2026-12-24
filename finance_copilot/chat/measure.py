"""What an answer used, kept for developer mode: each call to the model, each tool that
ran and the messages of the last call.

`Measured` stands directly around the provider, inside `Fitted` and `Hidden`, so it sees
exactly what is sent, and it changes none of it. Nothing recorded here goes to a model or
to the log, and no address, header or key is ever taken.
"""
from __future__ import annotations

import json
import time
from collections.abc import Iterator

from finance_copilot.chat import cancel
from finance_copilot.chat.fit import size, tokens, tools_size
from finance_copilot.chat.loop import compact_json
from finance_copilot.chat.types import (
    ChatProvider,
    Message,
    Reply,
    TextDelta,
    Tool,
    ToolFinished,
    ToolStarted,
    TurnEvent,
)
from finance_copilot.pipeline.llm import LLMTimeout


def _parts(messages: list[Message], tools: list[Tool], provider: ChatProvider, total: int | None) -> dict:
    """What the input is made of. Estimates: fit.py's counting, brought to the total the
    provider reported when it did."""
    start = 1 if messages and messages[0].role == "system" else 0
    asked = max((i for i, m in enumerate(messages) if m.role == "user"), default=len(messages))
    parts = {
        "instructions": size(messages[:start]),
        "tools": tools_size(tools, provider) if tools else 0,
        "earlier": size(messages[start:asked]),
        "question": size(messages[asked:asked + 1]),
        "results": size(messages[asked + 1:]),
    }
    if total is not None and (counted := sum(parts.values())):
        parts = {name: n * total // counted for name, n in parts.items()}
        parts[max(parts, key=parts.get)] += total - sum(parts.values())  # what rounding left
    return parts


def _as_sent(message: Message) -> dict:
    out: dict = {"role": message.role, "content": message.content}
    if message.tool_calls:
        out["calls"] = [{"name": c.name, "arguments": c.arguments} for c in message.tool_calls]
    if message.tool_name:
        out["tool"] = message.tool_name
    return out


class Trace:
    """The record of one turn. `hidden`: amounts are kept from this model."""

    def __init__(self, *, hidden: bool):
        self.hidden = hidden
        self.window: int | None = None
        self.steps: list[dict] = []
        self.sent: tuple[list[Message], list[Tool]] | None = None
        self._tool_began = 0.0

    def saw(self, event: TurnEvent) -> None:
        """Every event of the turn, for the tools among them."""
        if isinstance(event, ToolStarted):
            self._tool_began = time.monotonic()
        elif isinstance(event, ToolFinished):
            rows = event.result.get("rows")
            self.steps.append({
                "kind": "tool", "name": event.call.name, "arguments": event.call.arguments,
                "seconds": round(time.monotonic() - self._tool_began, 3),
                "tokens": tokens(compact_json(event.result), 2),
                "rows": len(rows) if isinstance(rows, list) else None,
                "error": event.result.get("error") if event.error else None,
            })

    def data(self) -> dict | None:
        """As it is stored and shown; None when no model was asked."""
        if self.sent is None:
            return None
        messages, tools = self.sent
        return {
            "window": self.window, "hidden": self.hidden, "steps": self.steps,
            "sent": {"messages": [_as_sent(m) for m in messages], "tools": [t.name for t in tools]},
        }


class Measured:
    """`provider`, with each call written down."""

    def __init__(self, provider: ChatProvider, trace: Trace):
        self._provider = provider
        self._trace = trace

    def __getattr__(self, name: str):
        return getattr(self._provider, name)

    def complete(self, messages: list[Message], tools: list[Tool], *, deadline: float) -> Iterator[TextDelta | Reply]:
        step = {"kind": "model", "input": None, "cached": None, "output": None, "reasoning": None,
                "first_s": None, "seconds": None, "ended": None, "parts": None}
        self._trace.steps.append(step)
        self._trace.sent = (messages, tools)
        self._trace.window = self._provider.context_tokens
        began = time.monotonic()

        def since() -> float:
            return round(time.monotonic() - began, 3)

        try:
            for event in self._provider.complete(messages, tools, deadline=deadline):
                if step["first_s"] is None:
                    step["first_s"] = since()
                if isinstance(event, Reply):
                    used = event.usage
                    step.update(input=used.prompt_tokens, cached=used.cached_tokens, output=used.completion_tokens,
                                reasoning=used.reasoning_tokens, seconds=since(),
                                ended="tools" if event.tool_calls else "answered")
                yield event
        except BaseException as e:
            # A stopped turn shuts the request, which ends in whatever error that gives.
            if step["ended"] is None:
                stopped = isinstance(e, GeneratorExit) or cancel.stopped()
                step["ended"] = "stopped" if stopped else "timeout" if isinstance(e, LLMTimeout) else "failed"
            raise
        finally:
            step["ended"] = step["ended"] or "failed"
            if step["seconds"] is None:
                step["seconds"] = since()
            # After the call: Ollama learns in it which way it sends the tools.
            step["parts"] = _parts(messages, tools, self._provider, step["input"])


def kept(row: dict, dev_mode: bool) -> dict:
    """What a stored message adds to what the screen gets."""
    return {"trace": json.loads(row["trace_json"])} if dev_mode and row.get("trace_json") else {}
