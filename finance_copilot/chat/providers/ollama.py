"""Ollama's own chat API: its tool calls where the model's template has them, otherwise the
constrained path."""
from __future__ import annotations

import logging
import time
from collections.abc import Iterator

from finance_copilot.chat.providers import common, constrained
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool
from finance_copilot.config import settings
from finance_copilot.pipeline import llm

logger = logging.getLogger(__name__)

_MAX_ANSWER_TOKENS = 1024
_ABOUT_TIMEOUT_S = 5.0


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
        # Read once: `hosted` must stay true of where this instance sends.
        self._url = settings.ollama_url.rstrip("/")
        self._away = common.is_cloud(self.model) or not common.is_loopback(self._url)
        self._about: dict | None = None
        self.context_tokens = settings.chat_num_ctx
        self.constrained = constrained

    def _show(self, deadline: float) -> dict:
        """What Ollama says about the model, asked once."""
        if self._about is None:
            self._about = common.post_json(f"{self._url}/api/show", {"model": self.model}, deadline=deadline)
        return self._about

    @property
    def hosted(self) -> bool:
        """A local Ollama can run a model elsewhere under any name, so it is asked. When
        it cannot be told, the model counts as hosted."""
        if self._away:
            return True
        try:
            about = self._show(time.monotonic() + _ABOUT_TIMEOUT_S)
        except (llm.LLMUnavailableError, llm.LLMTimeout):
            return True
        return bool(about.get("remote_host") or about.get("remote_model"))

    def as_sent(self, messages: list[Message], tools: list[Tool]) -> list[dict]:
        """`messages` as the last request carried them."""
        if self.constrained:
            return constrained.messages_for(messages, tools)
        return [_wire(m) for m in messages]

    def _uses_grammar(self, deadline: float) -> bool:
        if self.constrained is None:
            self.constrained = "tools" not in (self._show(deadline).get("capabilities") or [])
        return self.constrained

    def complete(
        self, messages: list[Message], tools: list[Tool], *, deadline: float
    ) -> Iterator[TextDelta | Reply]:
        return common.whole(self._complete(messages, tools, deadline=deadline))

    def _complete(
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
            payload["messages"] = self.as_sent(messages, tools)
            payload["format"] = constrained.schema_for(tools)
            payload["options"]["num_predict"] = _MAX_ANSWER_TOKENS
        else:
            payload["messages"] = self.as_sent(messages, tools)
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
            f"{self._url}/api/chat", payload, {}, deadline=deadline, log_prefix="chat")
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

        # Newer versions say how many of the prompt's tokens came from their cache.
        usage = common.usage(
            last.get("prompt_eval_count"), last.get("eval_count"), last.get("prompt_eval_cached_count"))
        prompt_tokens = usage.prompt_tokens
        if prompt_tokens and prompt_tokens >= self.context_tokens - 64:
            # Ollama drops the front of a prompt that does not fit, and says nothing.
            logger.warning("chat | the prompt filled num_ctx=%d and was likely cut", self.context_tokens)
        answer = "".join(text)
        if decoder:
            answer, calls = decoder.finish()
            if answer and not text:
                yield TextDelta(answer)
        if last.get("done_reason") == "length" and answer and not calls:
            answer += common.CUT_OFF
            yield TextDelta(common.CUT_OFF)
        yield Reply(answer, tuple(calls), usage)

