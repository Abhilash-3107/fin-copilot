"""Any server that speaks OpenAI's chat completions, with its own tool calls."""
from __future__ import annotations

import json
from collections.abc import Iterator

import httpx

from finance_copilot.chat.providers import common
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool, Usage
from finance_copilot.config import settings
from finance_copilot.pipeline import llm


def _wire(message: Message) -> dict:
    if message.role == "tool":
        return {"role": "tool", "tool_call_id": message.tool_call_id, "content": message.content}
    out: dict = {"role": message.role, "content": message.content}
    if message.tool_calls:
        out["tool_calls"] = [
            {"id": c.id, "type": "function", "function": {
                "name": c.name, "arguments": common.arguments_text(c.arguments),
            }}
            for c in message.tool_calls
        ]
    return out


# For a (url, model) that refused a request with tools over reasoning_effort: what to send
# with tools from then on, None to leave it out. The chat's own: sorting's requests carry no
# tools, and llm._REFUSED_SETTINGS says what it sends.
_WITH_TOOLS: dict[tuple[str, str], str | None] = {}


def _about_reasoning(response: httpx.Response) -> bool:
    try:
        error = response.json()["error"]
        return error.get("param") == "reasoning_effort" or "reasoning_effort" in str(error.get("message"))
    except (ValueError, KeyError, TypeError, AttributeError):
        return False


def _fixes(url: str, model: str):
    """What to change in a refused request before sending it again, for one request."""
    turned_off = False

    def fix(payload: dict, response: httpx.Response) -> bool:
        nonlocal turned_off
        if "tools" not in payload or not _about_reasoning(response):
            return llm._learn_refused_setting(url, payload, response, "chat")
        if not turned_off and payload.get("reasoning_effort") != "none":
            turned_off = True
            payload["reasoning_effort"] = _WITH_TOOLS[url, model] = "none"
            return True
        if "reasoning_effort" in payload:  # "none" is refused too
            del payload["reasoning_effort"]
            _WITH_TOOLS[url, model] = None
            return True
        return False

    return fix


class OpenAIProvider:
    provider = "openai"
    context_tokens: int | None = None
    def __init__(self, model: str | None = None):
        if settings.llm_provider != "openai":
            # insecure_key_transport() answers for the openai provider only.
            raise ValueError("OpenAIProvider needs the llm_provider setting to be openai")
        self.model = model or settings.llm_model
        # Read once: `hosted` must stay true of where this instance sends.
        self._url = settings.llm_base_url.rstrip("/")
        self._key = settings.llm_api_key
        self._insecure = llm.insecure_key_transport()
        self.hosted = common.is_cloud(self.model) or not common.is_loopback(self._url)
        # For each request, the reasoning effort it carried after any refusal; None: none.
        self.efforts_sent: list[str | None] = []

    def complete(
        self, messages: list[Message], tools: list[Tool], *, deadline: float
    ) -> Iterator[TextDelta | Reply]:
        return common.whole(self._complete(messages, tools, deadline=deadline))

    def _headers(self) -> dict:
        if self._insecure:
            raise llm.LLMUnavailableError(
                "Refusing to send the API key over cleartext http to a remote host. "
                "Use https, or a localhost endpoint.")
        return common.bearer(self._key)

    def _complete(
        self, messages: list[Message], tools: list[Tool], *, deadline: float
    ) -> Iterator[TextDelta | Reply]:
        headers = self._headers()
        url = f"{self._url}/chat/completions"
        payload = {
            "model": self.model,
            "temperature": 0,
            "seed": 42,
            "stream": True,
            "stream_options": {"include_usage": True},
            "messages": [_wire(m) for m in messages],
        }
        # Claude answers the chat through its OpenAI-style endpoint, which takes tools and
        # streams, but refuses a temperature. Sorting asks its own API (pipeline/llm.py).
        if llm._is_claude():
            del payload["temperature"], payload["seed"]
        if tools:
            payload["tools"] = [
                {"type": "function",
                 "function": {"name": t.name, "description": t.description, "parameters": t.schema}}
                for t in tools
            ]
        if settings.llm_reasoning_effort:
            payload["reasoning_effort"] = settings.llm_reasoning_effort
        for setting in llm._REFUSED_SETTINGS.get((url, self.model), ()):
            llm._apply_setting_fix(payload, setting)
        if tools and (url, self.model) in _WITH_TOOLS:
            if effort := _WITH_TOOLS[url, self.model]:
                payload["reasoning_effort"] = effort
            else:
                payload.pop("reasoning_effort", None)

        text: list[str] = []
        calls: list[dict] = []
        latest: dict[int, dict] = {}  # by the index its pieces carry
        usage = Usage()
        finished = cut = False
        lines = common.stream_lines(url, payload, headers, deadline=deadline, log_prefix="chat",
                                    fix=_fixes(url, self.model))
        try:
            for line in lines:
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    finished = True
                    break
                chunk = common.decode_line(data)
                common.stream_error(chunk, headers)
                if (found := chunk.get("usage")) and isinstance(found, dict):
                    prompt, completion = (
                        d if isinstance(d := found.get(key), dict) else {}
                        for key in ("prompt_tokens_details", "completion_tokens_details"))
                    usage = common.usage(found.get("prompt_tokens"), found.get("completion_tokens"),
                                         prompt.get("cached_tokens"), completion.get("reasoning_tokens"))
                for choice in chunk.get("choices") or []:
                    delta = choice.get("delta") or {}
                    if content := delta.get("content"):
                        text.append(content)
                        yield TextDelta(content)
                    for piece in delta.get("tool_calls") or []:
                        index = piece.get("index")
                        index = len(calls) if index is None else index
                        function = piece.get("function") or {}
                        call = latest.get(index)
                        # Some servers number every call 0: a new id is a new call.
                        if call is None or (piece.get("id") and call["id"] and piece["id"] != call["id"]):
                            call = latest[index] = {"index": index, "id": None, "name": "", "arguments": ""}
                            calls.append(call)
                        call["id"] = call["id"] or piece.get("id")
                        call["name"] = call["name"] or function.get("name") or ""
                        arguments = function.get("arguments") or ""
                        if not isinstance(arguments, str):
                            arguments = json.dumps(arguments, ensure_ascii=False)
                        call["arguments"] += arguments
                    if reason := choice.get("finish_reason"):
                        finished = True
                        cut = cut or reason == "length"
        finally:
            lines.close()
            self.efforts_sent.append(payload.get("reasoning_effort"))
        if not finished:
            raise llm.LLMUnavailableError("the answer was cut off before it ended")
        answer = "".join(text)
        if cut and answer and not calls:
            answer += common.CUT_OFF
            yield TextDelta(common.CUT_OFF)
        yield Reply(
            answer,
            tuple(
                # A cut call with nothing in it is not a call without arguments.
                common.tool_call(
                    i, c["name"],
                    c["arguments"] if cut and not c["arguments"].strip() else common.arguments_of(c["arguments"]),
                    c["id"])
                for i, c in enumerate(sorted(calls, key=lambda c: c["index"]))
            ),
            usage,
        )
