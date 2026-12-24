"""What an answer used, kept for developer mode: each call to the model, each tool that
ran and the messages of the last call.

`Measured` stands directly around the provider, inside `Fitted` and `Hidden`, so it sees
exactly what is sent, and it changes none of it. Nothing recorded here goes to a model or
to the log, and no address, header or key is ever taken.
"""
from __future__ import annotations

import json
import logging
import time
from collections.abc import Callable, Iterator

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
    ToolRefused,
    ToolStarted,
    TurnEvent,
)
from finance_copilot.pipeline.llm import LLMTimeout

logger = logging.getLogger(__name__)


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


def _as_sent(messages: list[Message], tools: list[Tool], provider: ChatProvider) -> list[dict]:
    """The messages in the shape the screen draws, from the adapter's own form of them where
    it rewrites them (`as_sent`)."""
    form = getattr(provider, "as_sent", None)
    if form is None:
        wire = [{"role": m.role, "content": m.content, "tool_name": m.tool_name,
                 "tool_calls": [{"function": {"name": c.name, "arguments": c.arguments}} for c in m.tool_calls]}
                for m in messages]
    else:
        wire = form(messages, tools)
    out = []
    for message in wire:
        one: dict = {"role": message["role"], "content": message["content"]}
        if calls := message.get("tool_calls"):
            one["calls"] = [c["function"] for c in calls]
        if name := message.get("tool_name"):
            one["tool"] = name
        out.append(one)
    return out


class Trace:
    """The record of one turn. `hidden`: amounts are kept from this model.

    Writing it never costs an answer: at the first fault the record is dropped."""

    def __init__(self, *, hidden: bool):
        self.hidden = hidden
        self.window: int | None = None
        self.steps: list[dict] = []
        self.sent: tuple[list[dict], list[str]] | None = None
        self.grammar = False  # the model has no tool calls of its own
        self.dropped = False
        self._tool_began = 0.0

    def write(self, do: Callable[[], None]) -> None:
        if self.dropped:
            return
        try:
            do()
        except Exception as e:
            self.dropped = True
            # The type only: its words can quote what was sent.
            logger.warning("chat | the record of an answer was dropped (%s)", type(e).__name__)

    def saw(self, event: TurnEvent) -> None:
        """Every event of the turn, for the tools among them."""
        if isinstance(event, ToolStarted):
            self._tool_began = time.monotonic()
        elif isinstance(event, ToolFinished):
            self.write(lambda: self._tool(event))
        elif isinstance(event, ToolRefused):
            self.write(lambda: self.steps.append({
                "kind": "tool", "name": event.call.name, "arguments": event.call.arguments, "ran": False,
                "seconds": None, "tokens": None, "rows": None, "error": event.reason}))

    def _tool(self, event: ToolFinished) -> None:
        rows = event.result.get("rows")
        self.steps.append({
            "kind": "tool", "name": event.call.name, "arguments": event.call.arguments, "ran": True,
            "seconds": round(time.monotonic() - self._tool_began, 3),
            "tokens": tokens(compact_json(event.result), 2),
            "rows": len(rows) if isinstance(rows, list) else None,
            "error": event.result.get("error") if event.error else None,
        })

    def called(self, step: dict, messages: list[Message], tools: list[Tool], provider: ChatProvider) -> None:
        """A call to the model has ended, however it did."""
        # After the call: Ollama learns in it which way it sends the tools.
        step["parts"] = _parts(messages, tools, provider, step["input"])
        self.grammar = provider.provider == "local" or bool(getattr(provider, "constrained", False))
        self.sent = _as_sent(messages, tools, provider), [t.name for t in tools]
        self.window = provider.context_tokens

    def dump(self) -> str | None:
        """As it is stored; None when no model was asked or the record was dropped."""
        found: list[str] = []

        def written() -> None:
            if self.sent is None:
                return
            messages, names = self.sent
            text = json.dumps({
                "window": self.window, "hidden": self.hidden, "grammar": self.grammar, "steps": self.steps,
                "sent": {"messages": messages, "tools": names},
            }, ensure_ascii=False, allow_nan=False)
            text.encode()  # half a character could not be stored
            found.append(text)

        self.write(written)
        return found[0] if found else None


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
        self._trace.write(lambda: self._trace.steps.append(step))
        began = time.monotonic()

        def since() -> float:
            return round(time.monotonic() - began, 3)

        def replied(reply: Reply) -> None:
            used = reply.usage
            said = "tools" if reply.tool_calls else "answered" if reply.text.strip() else "empty"
            step.update(input=used.prompt_tokens, cached=used.cached_tokens, output=used.completion_tokens,
                        reasoning=used.reasoning_tokens, seconds=since(), ended=said)

        try:
            for event in self._provider.complete(messages, tools, deadline=deadline):
                if isinstance(event, Reply):
                    self._trace.write(lambda reply=event: replied(reply))
                elif step["first_s"] is None:
                    step["first_s"] = since()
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
            self._trace.write(lambda: self._trace.called(step, messages, tools, self._provider))


def kept(row: dict, dev_mode: bool) -> dict:
    """What a stored message adds to what the screen gets."""
    if not (dev_mode and row.get("trace_json")):
        return {}
    try:
        return {"trace": json.loads(row["trace_json"])}
    except ValueError:
        return {}
