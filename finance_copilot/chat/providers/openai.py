"""Any server that speaks OpenAI's chat completions, with its own tool calls."""
from __future__ import annotations

import json
from collections.abc import Iterator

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
                "name": c.name,
                "arguments": c.arguments if isinstance(c.arguments, str)
                else json.dumps(c.arguments, ensure_ascii=False, separators=(",", ":")),
            }}
            for c in message.tool_calls
        ]
    return out


class OpenAIProvider:
    provider = "openai"
    context_tokens: int | None = None

    def __init__(self, model: str | None = None):
        if settings.llm_provider != "openai":
            # insecure_key_transport() answers for the openai provider only.
            raise ValueError("OpenAIProvider needs the llm_provider setting to be openai")
        self.model = model or settings.llm_model
        self.hosted = not common.is_loopback(settings.llm_base_url)

    def complete(
        self, messages: list[Message], tools: list[Tool], *, deadline: float
    ) -> Iterator[TextDelta | Reply]:
        if llm.insecure_key_transport():
            raise llm.LLMUnavailableError(
                "Refusing to send the API key over cleartext http to a remote host. "
                "Use https, or a localhost endpoint.")
        url = f"{settings.llm_base_url.rstrip('/')}/chat/completions"
        headers = {"Authorization": f"Bearer {settings.llm_api_key}"} if settings.llm_api_key else {}
        payload = {
            "model": self.model,
            "temperature": 0,
            "seed": 42,
            "stream": True,
            "stream_options": {"include_usage": True},
            "messages": [_wire(m) for m in messages],
        }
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

        text: list[str] = []
        calls: dict[int, dict] = {}
        usage = Usage()
        finished = False
        lines = common.stream_lines(url, payload, headers, deadline=deadline, log_prefix="chat", learn=True)
        try:
            for line in lines:
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    finished = True
                    break
                chunk = common.decode_line(data)
                common.stream_error(chunk)
                if found := chunk.get("usage"):
                    usage = Usage(found.get("prompt_tokens"), found.get("completion_tokens"))
                for choice in chunk.get("choices") or []:
                    delta = choice.get("delta") or {}
                    if content := delta.get("content"):
                        text.append(content)
                        yield TextDelta(content)
                    for piece in delta.get("tool_calls") or []:
                        index = piece.get("index", len(calls))
                        call = calls.setdefault(index, {"id": None, "name": "", "arguments": ""})
                        function = piece.get("function") or {}
                        call["id"] = call["id"] or piece.get("id")
                        call["name"] = call["name"] or function.get("name") or ""
                        call["arguments"] += function.get("arguments") or ""
                    if choice.get("finish_reason"):
                        finished = True
        finally:
            lines.close()
        if not finished:
            raise llm.LLMUnavailableError("the answer was cut off before it ended")
        yield Reply(
            "".join(text),
            tuple(
                common.tool_call(i, c["name"], common.arguments_of(c["arguments"]), c["id"])
                for i, c in sorted(calls.items())
            ),
            usage,
        )
