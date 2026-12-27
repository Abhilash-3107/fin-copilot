"""What the parts of the chat hand each other: messages, tools, and events."""
from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol


@dataclass(frozen=True)
class Tool:
    """An action as the model sees it."""

    name: str
    description: str
    schema: dict[str, Any]
    # What a model held to a grammar is held to, where that is narrower than `schema`. It
    # is never read by the model.
    grammar: dict[str, Any] | None = None
    # False: listed, so that the list and its cache stay as they were, but not to be
    # called this time. A hint to the provider (only the Responses adapter passes it on),
    # not a guard: whoever runs a call must refuse it.
    allowed: bool = True


@dataclass(frozen=True)
class ToolCall:
    """What the model asked for. `arguments` is the raw text when it was not a JSON object,
    so the model can be told what was wrong with it."""

    id: str
    name: str
    arguments: dict[str, Any] | str
    refused: str | None = None  # why it is not to be run, for the model


@dataclass(frozen=True)
class Message:
    """One message of a conversation, in no provider's own format."""

    role: Literal["system", "user", "assistant", "tool"]
    content: str = ""
    tool_calls: tuple[ToolCall, ...] = ()  # assistant only
    tool_call_id: str | None = None        # tool only: the call this answers
    tool_name: str | None = None           # tool only


@dataclass(frozen=True)
class Usage:
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    # Part of the input and of the output. None: the provider did not say.
    cached_tokens: int | None = None
    reasoning_tokens: int | None = None


@dataclass(frozen=True)
class TextDelta:
    text: str


@dataclass(frozen=True)
class Reply:
    """The provider's whole answer, always the last event of `complete`."""

    text: str
    tool_calls: tuple[ToolCall, ...] = ()
    usage: Usage = field(default_factory=Usage)


class ChatProvider(Protocol):
    provider: str        # the provider setting: "openai", "ollama" or "local"
    model: str
    hosted: bool         # True when what is sent leaves this computer
    context_tokens: int | None

    def complete(
        self, messages: list[Message], tools: list[Tool], *, deadline: float
    ) -> Iterator[TextDelta | Reply]:
        """Ask once. `deadline` is a time.monotonic() value. Closing the iterator cancels
        the request. Raises pipeline.llm's LLMUnavailableError, LLMRequestRejected or LLMTimeout."""
        ...


@dataclass(frozen=True)
class ToolStarted:
    call: ToolCall


@dataclass(frozen=True)
class ToolFinished:
    """`result` is what the model was given, as JSON values."""

    call: ToolCall
    result: dict[str, Any]
    error: bool = False


@dataclass(frozen=True)
class ToolRefused:
    """A call the loop would not run, and why."""

    call: ToolCall
    reason: str


@dataclass(frozen=True)
class TurnDone:
    """Always the last event of a turn. `messages` are the ones the turn added after the
    user's, to append to the history."""

    text: str
    messages: tuple[Message, ...]
    stopped: Literal["answered", "waiting", "too_many_steps", "bad_tool_calls", "out_of_time"] = "answered"
    usage: Usage = field(default_factory=Usage)


TurnEvent = TextDelta | ToolStarted | ToolFinished | ToolRefused | TurnDone
