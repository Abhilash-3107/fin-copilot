"""The models the assistant can talk to, one adapter for each provider setting."""
from __future__ import annotations

from finance_copilot.chat import local_chat
from finance_copilot.chat.types import ChatProvider
from finance_copilot.config import settings

# Whether OpenAI's own host is asked over the Responses API. Off until the model check has
# scored it against chat completions; every other server keeps chat completions.
# Turning it on needs a new SUITE_VERSION (chat/suite.py): a stored pass is not kept by API,
# so one earned over chat completions would otherwise vouch for this one.
USE_RESPONSES = False


def openai_provider(*, responses: bool | None = None) -> ChatProvider:
    """The adapter for the openai setting. `responses` is for the model check's script."""
    from finance_copilot.chat.providers import common

    if (USE_RESPONSES if responses is None else responses) and common.is_openai(settings.llm_base_url):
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
