"""OpenAI's Responses API, for OpenAI's own host (providers/__init__.py says when).

Nothing is stored at OpenAI (`store` is false), so what a reply was made of (its reasoning,
encrypted, its words and its calls) is held here and sent back while the turn asks again: as
it came, but for a call the history now holds differently. It goes nowhere else: not to the
ledger, the log or the developer record.

A message the model marks as commentary (what it says it is about to do) is not passed on as
it arrives: a turn that is stopped or runs out of time keeps what was passed on, and that
would be kept as its answer.
"""
from __future__ import annotations

import json
import logging
import re
from collections.abc import Iterator

import httpx

from finance_copilot.chat.providers import common
from finance_copilot.chat.providers.openai import OpenAIProvider
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool, ToolCall, Usage
from finance_copilot.config import settings
from finance_copilot.pipeline import llm

logger = logging.getLogger(__name__)

# In the developer view, where an item of reasoning was sent.
_REASONING_SHOWN = "(encrypted reasoning, not kept)"

# For a (url, model, the person's effort): the settings it refused, not sent to it again.
_REFUSED: dict[tuple[str, str, str], set[str]] = {}
# Those of them that take no reasoning effort at all. They are asked as chat completions asks.
_NO_EFFORT: set[tuple[str, str, str]] = set()
_SETTINGS = {"temperature": "temperature", "reasoning.effort": "reasoning"}  # its name for one: ours
_PHASE = re.compile(r"\.phase\b|'phase'")  # as a refusal names it: input[2].phase


def _drop_phase(payload: dict) -> bool:
    """Take `phase` off every message; False when none had it. The held items are not touched."""
    had = any("phase" in item for item in payload["input"])
    payload["input"] = [{k: v for k, v in item.items() if k != "phase"} for item in payload["input"]]
    return had


def _as_to_one_without_effort(payload: dict, refused: set[str] | tuple[str, ...]) -> None:
    if "temperature" not in refused:
        payload["temperature"] = 0
    _drop_phase(payload)  # newer than any such model


def _fixes(key: tuple[str, str, str]):
    def fix(payload: dict, response: httpx.Response) -> bool:
        try:
            error = response.json()["error"]
            code, param, message = error.get("code"), error.get("param"), str(error.get("message"))
        except (ValueError, KeyError, TypeError, AttributeError):
            return False
        setting = _SETTINGS.get(str(param))
        if setting is None and _PHASE.search(f"{param} {message}"):
            if not _drop_phase(payload):
                return False
            _REFUSED.setdefault(key, set()).add("phase")
            logger.info("chat | model=%s refuses 'phase'; resending without it", key[1])
            return True
        if setting is None and "reasoning.effort" in message:
            setting = "reasoning"
        if setting not in payload:
            return False
        del payload[setting]
        if setting == "reasoning" and code == "invalid_value":
            # A value nobody takes, mistyped: it says nothing of the model. Neither it nor
            # the provider's words, which quote it, go to the log.
            logger.warning("chat | the reasoning effort asked for is not one; sending this request without it")
            return True
        refused = _REFUSED.setdefault(key, set())
        refused.add(setting)
        # A refused value is a model that takes others; anything else, one that takes none.
        if setting == "reasoning" and code != "unsupported_value":
            _NO_EFFORT.add(key)
            _as_to_one_without_effort(payload, refused)
        logger.info("chat | model=%s refuses %r; resending without it", key[1], setting)
        return True

    return fix


def _tool(tool: Tool) -> dict:
    # Left out, `strict` is tried, and our schemas are not written for it.
    return {"type": "function", "name": tool.name, "description": tool.description, "parameters": tool.schema,
            "strict": False}


def _usage(found) -> Usage:
    if not isinstance(found, dict):
        return Usage()
    of_input, of_output = (
        d if isinstance(d := found.get(key), dict) else {}
        for key in ("input_tokens_details", "output_tokens_details"))
    return common.usage(found.get("input_tokens"), found.get("output_tokens"),
                        of_input.get("cached_tokens"), of_output.get("reasoning_tokens"))


def _arguments(item: dict) -> str:
    """A call item's arguments as text, whatever it holds."""
    found = item.get("arguments")
    return found if isinstance(found, str) else "" if found is None else json.dumps(found, ensure_ascii=False)


def _as_held(item: dict, call: ToolCall) -> dict:
    """`item`, a call of the model's, as the history holds it: what stands above the adapter
    may have changed it, and the result beside it answers the changed one. With amounts hidden,
    a name filled and hidden again can be another: it goes as held, as over chat completions."""
    def as_json(name, arguments) -> str:
        return json.dumps([name, arguments], sort_keys=True)

    came = common.tool_call(0, item.get("name") or "", common.arguments_of(_arguments(item)), call.id)
    if isinstance(item.get("arguments"), str) and as_json(came.name, came.arguments) == as_json(
            call.name, call.arguments):
        return item
    return {**item, "name": call.name, "arguments": common.arguments_text(call.arguments)}


def _said(item: dict) -> str:
    return "".join(part.get("text") or part.get("refusal") or "" for part in item.get("content") or [])


class ResponsesProvider(OpenAIProvider):
    # The effort asked for when the person set none: enough to choose tools well, and quick.
    default_effort = "low"

    def __init__(self, model: str | None = None):
        super().__init__(model)
        # By the ids of a reply's calls: the items it was made of.
        self._replies: dict[tuple[str, ...], list[dict]] = {}

    def _input(self, messages: list[Message]) -> list[dict]:
        out: list[dict] = []
        for m in messages:
            if m.role == "tool":
                out.append({"type": "function_call_output", "call_id": m.tool_call_id, "output": m.content})
            elif items := self._replies.get(tuple(c.id for c in m.tool_calls)):
                held = {c.id: c for c in m.tool_calls}
                out += [_as_held(item, held[item["call_id"]]) if item.get("type") == "function_call" else item
                        for item in items]
            else:
                if m.content or not m.tool_calls:
                    said = {"role": m.role, "content": m.content}
                    if m.role == "assistant":  # the history does not keep it, and this says as much
                        said["phase"] = "commentary" if m.tool_calls else "final_answer"
                    out.append(said)
                out += [{"type": "function_call", "call_id": c.id, "name": c.name,
                         "arguments": common.arguments_text(c.arguments)} for c in m.tool_calls]
        return out

    def as_sent(self, messages: list[Message], tools: list[Tool]) -> list[dict]:
        """What is on the wire for `messages`, in the shape the developer view draws."""
        names = {c.id: c.name for m in messages for c in m.tool_calls}
        out = []
        for item in self._input(messages):
            kind = item.get("type")
            if kind == "function_call":
                call = {"name": item.get("name"), "arguments": item.get("arguments")}
                out.append({"role": "assistant", "content": "", "tool_calls": [{"function": call}]})
            elif kind == "function_call_output":
                out.append({"role": "tool", "content": item["output"], "tool_name": names.get(item["call_id"])})
            elif kind == "reasoning":
                out.append({"role": "assistant", "content": _REASONING_SHOWN})
            elif kind == "message":
                out.append({"role": "assistant", "content": _said(item)})
            else:
                out.append(item)
        return out

    def _payload(self, messages: list[Message], tools: list[Tool]) -> dict:
        payload: dict = {"model": self.model, "stream": True, "store": False, "input": self._input(messages)}
        if tools:
            payload["tools"] = [_tool(t) for t in tools]
            allowed = [{"type": "function", "name": t.name} for t in tools if t.allowed]
            if len(allowed) < len(tools):
                payload["tool_choice"] = (
                    {"type": "allowed_tools", "mode": "auto", "tools": allowed} if allowed else "none")
        effort = settings.llm_reasoning_effort or self.default_effort
        payload["reasoning"] = {"effort": effort}
        if effort == "none":  # a model that reasons takes no temperature
            payload["temperature"] = 0
        return payload

    def _complete(
        self, messages: list[Message], tools: list[Tool], *, deadline: float
    ) -> Iterator[TextDelta | Reply]:
        headers = self._headers()
        url = f"{self._url}/responses"
        payload = self._payload(messages, tools)
        key = (url, self.model, settings.llm_reasoning_effort)
        refused = tuple(_REFUSED.get(key, ()))  # a copy: other threads add to it
        for setting in refused:
            payload.pop(setting, None)
        if "phase" in refused:
            _drop_phase(payload)
        if key in _NO_EFFORT:
            _as_to_one_without_effort(payload, refused)

        items: dict[int, dict] = {}  # by output_index
        whole: set[int] = set()      # those that arrived complete
        words: dict[tuple, list[str]] = {}  # by (item, part), in the order they began
        shown: list[str] = []        # what was passed on
        part = None                  # the (item, part) the last of it was of
        ended: dict | None = None
        cut = ""
        lines = common.stream_lines(url, payload, headers, deadline=deadline, log_prefix="chat",
                                    fix=_fixes(key))
        try:
            for line in lines:
                if not line.startswith("data:"):
                    continue
                event = common.decode_line(line[5:].strip())
                kind, index = event.get("type"), event.get("output_index", 0)
                if kind in ("response.output_text.delta", "response.refusal.delta"):
                    if not (delta := event.get("delta")):
                        continue
                    here = (index, event.get("content_index"))
                    words.setdefault(here, []).append(delta)
                    if items.get(index, {}).get("phase") == "commentary":
                        continue
                    if shown and here != part:
                        delta = "\n\n" + delta
                    part = here
                    shown.append(delta)
                    yield TextDelta(delta)
                elif kind in ("response.output_item.added", "response.output_item.done"):
                    if isinstance(item := event.get("item"), dict):
                        items[index] = item
                        if kind.endswith("done"):
                            whole.add(index)
                elif kind == "response.function_call_arguments.delta":
                    if index in items:
                        items[index]["arguments"] = _arguments(items[index]) + (event.get("delta") or "")
                elif kind in ("response.completed", "response.incomplete"):
                    ended = event.get("response") or {}
                    if kind == "response.incomplete":
                        cut = str((ended.get("incomplete_details") or {}).get("reason") or "incomplete")
                    break
                elif kind == "response.failed":
                    error = (event.get("response") or {}).get("error") or "no reason given"
                    common.stream_error({"error": error}, headers)
                elif kind == "error" or event.get("error"):
                    error = event.get("error") or event.get("message") or event.get("code") or "unknown"
                    common.stream_error({"error": error}, headers)
        finally:
            lines.close()
            self.efforts_sent.append((payload.get("reasoning") or {}).get("effort"))
        if ended is None:
            raise llm.LLMUnavailableError("the answer was cut off before it ended")

        made = [items[i] for i in sorted(items)]
        calls = tuple(
            common.tool_call(
                i,
                c.get("name") or "",
                # A cut call with nothing in it is not a call without arguments.
                _arguments(c) if cut and not _arguments(c).strip() else common.arguments_of(_arguments(c)),
                c.get("call_id"))
            for i, c in enumerate(item for item in made if item.get("type") == "function_call"))
        def said(*, commentary: bool = True) -> str:
            return "\n\n".join("".join(found) for (i, _), found in words.items()
                               if commentary or items.get(i, {}).get("phase") != "commentary")

        if calls:
            answer = said()
        else:
            if cut and not shown:  # asked again, it would be paid for again and end the same way
                raise llm.LLMRequestRejected(f"provider stopped before answering ({cut})")
            # What was said on the way to the answer is not part of it.
            answer = said(commentary=False) or said()
            if answer and not shown:
                yield TextDelta(answer)
            if cut:
                answer += common.CUT_OFF
                yield TextDelta(common.CUT_OFF)
        # Reasoning goes back only with what it led to, and only as the API can read it.
        if calls and not cut and len(whole) == len(made) and all(
                item.get("encrypted_content") if item.get("type") == "reasoning"
                else item.get("call_id") if item.get("type") == "function_call" else True
                for item in made):
            self._replies[tuple(c.id for c in calls)] = common.sendable(made)
        yield Reply(answer, calls, _usage(ended.get("usage")))
