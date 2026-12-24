"""Ollama's own chat API: its tool calls where the model's template has them, otherwise the
constrained path."""
from __future__ import annotations

import logging
import time
from collections.abc import Iterator

import httpx

from finance_copilot.chat.providers import common, constrained
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool, Usage
from finance_copilot.config import settings
from finance_copilot.pipeline import llm

logger = logging.getLogger(__name__)

_MAX_ANSWER_TOKENS = 1024


def _wire(message: Message) -> dict:
    if message.role == "tool":
        return {"role": "tool", "tool_name": message.tool_name, "content": message.content}
    out: dict = {"role": message.role, "content": message.content}
    if message.tool_calls:
        out["tool_calls"] = [
            {"function": {"name": c.name, "arguments": c.arguments if isinstance(c.arguments, dict) else {}}}
            for c in message.tool_calls
        ]
    return out


class OllamaProvider:
    """`constrained`: True forces the constrained path, False Ollama's own tool calls, and
    None asks Ollama which the model can do.

    Ollama 0.23.3 ignores `format` on /api/chat when `think` is false and the model can
    think (qwen3.5): the constrained path then rests on the system message alone. Models
    that cannot think are held to the schema."""

    provider = "ollama"

    def __init__(self, model: str | None = None, *, constrained: bool | None = None):
        self.model = model or settings.ollama_model
        # A "cloud" model is run on Ollama's servers, through the local one.
        cloud = self.model.endswith("-cloud") or self.model.endswith(":cloud")
        self.hosted = cloud or not common.is_loopback(settings.ollama_url)
        self.context_tokens = settings.chat_num_ctx
        self.constrained = constrained

    def _uses_grammar(self, deadline: float) -> bool:
        if self.constrained is None:
            try:
                left = max(0.1, deadline - time.monotonic())
                response = httpx.post(f"{settings.ollama_url}/api/show", json={"model": self.model}, timeout=left)
                response.raise_for_status()
                capabilities = response.json().get("capabilities") or []
            except httpx.ReadTimeout as e:
                raise llm.LLMTimeout("Ollama did not answer in time") from e
            except (httpx.HTTPError, httpx.InvalidURL, ValueError, AttributeError) as e:
                raise llm.LLMUnavailableError(f"can't ask Ollama about {self.model}: {e}") from e
            self.constrained = "tools" not in capabilities
        return self.constrained

    def complete(
        self, messages: list[Message], tools: list[Tool], *, deadline: float
    ) -> Iterator[TextDelta | Reply]:
        grammar = self._uses_grammar(deadline)
        payload = {
            "model": self.model,
            "stream": True,
            "keep_alive": "30m",
            "think": False,
            "options": {"num_ctx": self.context_tokens, "temperature": 0, "seed": 42},
        }
        if grammar:
            payload["messages"] = constrained.messages_for(messages, tools)
            payload["format"] = constrained.schema_for(tools)
            payload["options"]["num_predict"] = _MAX_ANSWER_TOKENS
        else:
            payload["messages"] = [_wire(m) for m in messages]
            payload["tools"] = [
                {"type": "function",
                 "function": {"name": t.name, "description": t.description, "parameters": t.schema}}
                for t in tools
            ]

        decoder = constrained.Decoder() if grammar else None
        text: list[str] = []
        calls: list = []
        last: dict = {}
        lines = common.stream_lines(
            f"{settings.ollama_url}/api/chat", payload, {}, deadline=deadline, log_prefix="chat")
        try:
            for line in lines:
                if not line.strip():
                    continue
                chunk = common.decode_line(line)
                common.stream_error(chunk)
                message = chunk.get("message") or {}
                if content := message.get("content"):
                    if decoder:
                        content = decoder.feed(content)
                    if content:
                        text.append(content)
                        yield TextDelta(content)
                for found in message.get("tool_calls") or []:
                    function = found.get("function") or {}
                    arguments = function.get("arguments") or {}
                    if isinstance(arguments, str):
                        arguments = common.arguments_of(arguments)
                    calls.append(common.tool_call(len(calls), function.get("name") or "", arguments, found.get("id")))
                if chunk.get("done"):
                    last = chunk
                    break
        finally:
            lines.close()
        if not last:
            raise llm.LLMUnavailableError("the answer was cut off before it ended")

        prompt_tokens = last.get("prompt_eval_count")
        if prompt_tokens and prompt_tokens >= self.context_tokens - 64:
            # Ollama drops the front of a prompt that does not fit, and says nothing.
            logger.warning("chat | the prompt filled num_ctx=%d and was likely cut", self.context_tokens)
        answer = "".join(text)
        if decoder:
            answer, calls = decoder.finish()
            if answer and not text:
                yield TextDelta(answer)
        yield Reply(answer, tuple(calls), Usage(prompt_tokens, last.get("eval_count")))

