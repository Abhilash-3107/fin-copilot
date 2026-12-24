"""The models the assistant can talk to, one adapter for each provider setting."""
from __future__ import annotations

from finance_copilot.chat import local_chat
from finance_copilot.chat.types import ChatProvider
from finance_copilot.config import settings


def current_provider() -> ChatProvider | None:
    """The provider the settings name; None when AI is off."""
    local_chat.free_if_stale()
    if settings.llm_provider == "openai":
        from finance_copilot.chat.providers.openai import OpenAIProvider

        return OpenAIProvider()
    if settings.llm_provider == "ollama":
        from finance_copilot.chat.providers.ollama import OllamaProvider

        return OllamaProvider()
    if settings.llm_provider == "local":
        from finance_copilot.chat.providers.local import LocalProvider

        return LocalProvider()
    return None
