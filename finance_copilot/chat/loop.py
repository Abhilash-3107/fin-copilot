"""One turn of a conversation: ask the model, run what it asks for, until it answers.

Every call goes to the one function the loop is given. Nothing is stored: `TurnDone.messages`
is what to add to the history.
"""
from __future__ import annotations

import json
import logging
import time
from collections.abc import Callable, Collection, Iterator

from finance_copilot.actions import ActionError
from finance_copilot.chat.providers.constrained import UNREADABLE
from finance_copilot.chat.types import (
    ChatProvider,
    Message,
    Reply,
    TextDelta,
    Tool,
    ToolCall,
    ToolFinished,
    ToolRefused,
    ToolStarted,
    TurnDone,
    TurnEvent,
    Usage,
)
from finance_copilot.pipeline.llm import LLMTimeout, LLMUnavailableError

logger = logging.getLogger(__name__)

MAX_ROUNDS = 8
MAX_CALLS = 8  # of one reply; the rest are refused
_NOT_ALLOWED = "Not run: this tool is not to be called now. Nothing was changed."
CALL_TIMEOUT_S = 60.0
TURN_TIMEOUT_S = 180.0

# (name, arguments) -> what the model is told. Raises ActionError with words written for it.
Run = Callable[[str, dict], dict]


def compact_json(value: dict) -> str:
    """A tool result as the model reads it. "<" is escaped, so ledger text cannot write
    the markers a chat template frames a result with; the JSON means the same."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")


def _add(total: Usage, more: Usage) -> Usage:
    def add(a: int | None, b: int | None) -> int | None:
        return b if a is None else a if b is None else a + b

    return Usage(add(total.prompt_tokens, more.prompt_tokens),
                 add(total.completion_tokens, more.completion_tokens))


def _run_tool(
    call: ToolCall, offered: list[str], run: Run, barred: set[str], not_allowed: str,
) -> tuple[dict, bool]:
    """(what the model is told, whether it failed)."""
    if call.name == UNREADABLE:
        return {"error": "That reply could not be read. Reply with one JSON object."}, True
    if call.name not in offered:
        return {"error": f"There is no tool called {call.name!r}. The tools are: {', '.join(offered)}."}, True
    if call.name in barred:
        return {"error": not_allowed}, True
    if call.refused:
        return {"error": call.refused}, True
    if not isinstance(call.arguments, dict):
        return {"error": "The arguments were not a complete JSON object. Send them again, as short as you can."}, True
    try:
        return run(call.name, call.arguments), False
    except ActionError as e:
        return {"error": e.message}, True
    except Exception:  # GeneratorExit and KeyboardInterrupt are not Exceptions
        logger.exception("chat | the tool %s failed", call.name)
        return {"error": "Couldn't run that tool."}, True


def run_turn(
    provider: ChatProvider,
    history: list[Message],
    tools: list[Tool],
    *,
    run: Run,
    max_rounds: int = MAX_ROUNDS,
    call_timeout_s: float = CALL_TIMEOUT_S,
    turn_timeout_s: float = TURN_TIMEOUT_S,
    end_on_waiting: bool = False,
    not_allowed: str = _NOT_ALLOWED,
    added: list[Message] | None = None,
    changes: Collection[str] = (),
) -> Iterator[TurnEvent]:
    """`history` starts with the system prompt and ends with the person's message, or with
    the outcome of a change they approved.

    With `end_on_waiting`, which the app sets, a change that waits for the person, or a
    question asked of them, ends the turn (stopped "waiting") once the reply's other calls
    are run, each change a request of its own: the model is not asked again. A question alone
    does not end it when one of `changes`, the tools that change things, failed beside it:
    the model goes on, to send that again. The model check leaves it off and lets the model
    answer, which is what it was scored on.

    A provider that cannot be used raises (LLMUnavailableError, LLMRequestRejected); every
    other ending is a TurnDone.

    `added`, a list of the caller's, is filled with the turn's messages as they happen, for
    a turn that is stopped or fails before its TurnDone."""
    offered = [t.name for t in tools]
    barred = {t.name for t in tools if not t.allowed}
    added = [] if added is None else added
    usage = Usage()
    deadline = time.monotonic() + turn_timeout_s
    rounds = 0
    failed_before = False
    empty_before = False

    def done(text: str, stopped: str = "answered") -> TurnDone:
        return TurnDone(text, tuple(added), stopped, usage)

    while True:
        if time.monotonic() >= deadline:
            yield done("", "out_of_time")
            return
        reply: Reply | None = None
        said: list[str] = []
        stream = provider.complete(
            [*history, *added], tools, deadline=min(deadline, time.monotonic() + call_timeout_s))
        try:
            for event in stream:
                if isinstance(event, Reply):
                    reply = event
                else:
                    said.append(event.text)
                    yield TextDelta(event.text)
        except LLMTimeout:
            text = "".join(said)
            if text:
                added.append(Message("assistant", text))
            yield done(text, "out_of_time")
            return
        finally:
            close = getattr(stream, "close", None)
            if close:
                close()

        if reply is None:
            raise LLMUnavailableError("the provider ended without an answer")
        usage = _add(usage, reply.usage)
        if not reply.tool_calls and not reply.text.strip():
            if empty_before:
                yield done("", "bad_tool_calls")
                return
            empty_before = True
            continue
        empty_before = False
        if not reply.tool_calls:
            added.append(Message("assistant", reply.text))
            yield done(reply.text)
            return
        if rounds == max_rounds:
            for call in reply.tool_calls:
                yield ToolRefused(call, f"Not run: at most {max_rounds} rounds of tools are run for an answer.")
            # Calls that will not run are left out: a history with them would not be answered.
            # So are the words beside them, which lead up to what did not happen.
            yield done("", "too_many_steps")
            return
        rounds += 1

        added.append(Message("assistant", reply.text, reply.tool_calls))
        stopped = None
        failed_now = False
        waiting = asked = change_failed = False
        for number, call in enumerate(reply.tool_calls):
            if number >= MAX_CALLS:
                refused = {"error": f"Not run: at most {MAX_CALLS} calls are run at a time."}
                added.append(Message("tool", compact_json(refused), tool_call_id=call.id, tool_name=call.name))
                yield ToolRefused(call, refused["error"])
                continue
            if stopped is None and time.monotonic() >= deadline:
                stopped = "out_of_time"
            if stopped is None:
                yield ToolStarted(call)
                result, failed = _run_tool(call, offered, run, barred, not_allowed)
                yield ToolFinished(call, result, failed)
                failed_now = failed_now or failed
                change_failed = change_failed or failed and call.name in changes
                if end_on_waiting and not failed:
                    status = result.get("status")
                    waiting = waiting or status == "waiting" and bool(result.get("change_id"))
                    asked = asked or status == "asked"
                if failed and failed_before:
                    stopped = "bad_tool_calls"
            else:
                result = {"error": "Not run: the turn ended first."}
                yield ToolRefused(call, result["error"])
            added.append(Message("tool", compact_json(result), tool_call_id=call.id, tool_name=call.name))
        if waiting or asked and (stopped or not change_failed):
            stopped = "waiting"
        if stopped:
            yield done(reply.text, stopped)
            return
        failed_before = failed_now
