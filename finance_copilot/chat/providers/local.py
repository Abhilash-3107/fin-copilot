"""The model inside the app (llama-cpp), on the constrained path."""
from __future__ import annotations

from collections.abc import Iterator

from finance_copilot.chat import local_chat
from finance_copilot.chat.providers import common, constrained
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool
from finance_copilot.config import settings

_MAX_ANSWER_TOKENS = 1024


class LocalProvider:
    provider = "local"
    hosted = False

    def __init__(self):
        self.model = settings.local_llm_model
        self.context_tokens = settings.chat_num_ctx

    def as_sent(self, messages: list[Message], tools: list[Tool]) -> list[dict]:
        """`messages` as the model is given them."""
        return constrained.messages_for(messages, tools)

    def complete(
        self, messages: list[Message], tools: list[Tool], *, deadline: float
    ) -> Iterator[TextDelta | Reply]:
        return common.whole(self._complete(messages, tools, deadline=deadline))

    def _complete(
        self, messages: list[Message], tools: list[Tool], *, deadline: float
    ) -> Iterator[TextDelta | Reply]:
        decoder = constrained.Decoder()
        usage: dict = {}
        pieces = local_chat.stream(
            self.as_sent(messages, tools), constrained.schema_for(tools),
            max_tokens=_MAX_ANSWER_TOKENS, deadline=deadline, usage=usage)
        streamed = False
        try:
            for piece in pieces:
                if text := decoder.feed(piece):
                    streamed = True
                    yield TextDelta(text)
        finally:
            pieces.close()
        answer, calls = decoder.finish()
        if answer and not streamed:
            yield TextDelta(answer)
        if usage.get("cut") and answer and not calls:
            answer += common.CUT_OFF
            yield TextDelta(common.CUT_OFF)
        yield Reply(answer, calls, common.usage(
            usage.get("prompt_tokens"), usage.get("completion_tokens"), usage.get("cached_tokens")))
