"""The models the assistant can talk to, one adapter for each provider setting."""
from __future__ import annotations

from finance_copilot.chat import local_chat
from finance_copilot.chat.types import ChatProvider
from finance_copilot.config import settings


def openai_provider(*, responses: bool = True) -> ChatProvider:
    """The adapter for the openai setting: OpenAI's own host is asked over the Responses
    API, every other server over chat completions. `responses=False` is for the model
    check's script, to score the two against each other."""
    from finance_copilot.chat.providers import common

    if responses and common.is_openai(settings.llm_base_url):
        from finance_copilot.chat.providers.responses import ResponsesProvider

        return ResponsesProvider()
    from finance_copilot.chat.providers.openai import OpenAIProvider

    return OpenAIProvider()


def current_provider() -> ChatProvider | None:
    """The provider the settings name; None when AI is off."""
    local_chat.free_if_stale()
    if settings.llm_provider == "openai":
        return openai_provider()
    if settings.llm_provider == "ollama":
        from finance_copilot.chat.providers.ollama import OllamaProvider

        return OllamaProvider()
    if settings.llm_provider == "local":
        from finance_copilot.chat.providers.local import LocalProvider

        return LocalProvider()
    return None
