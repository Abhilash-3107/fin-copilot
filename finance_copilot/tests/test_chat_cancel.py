"""Stopping a turn closes the model call, for all three adapters."""
# ruff: noqa: F811  (fixtures taken from test_chat_providers)
from __future__ import annotations

import sys
import threading
import time
import types

import pytest
from chat_helpers import delta, ndjson, sse
from test_chat_providers import (  # noqa: F401
    MESSAGES,
    TOOLS,
    FakeLlama,
    fake_llama,
    ollama,
    openai,
    server,
)

from finance_copilot.chat import cancel, local_chat
from finance_copilot.chat.providers.local import LocalProvider
from finance_copilot.pipeline.llm import LLMRequestRejected, LLMUnavailableError

_FAILURES = (LLMUnavailableError, LLMRequestRejected)
_LINES = {
    "openai": sse(*[delta("x")] * 100),
    "ollama": ndjson(*[{"message": {"content": "x"}}] * 100),
}


def stopped_after(provider, seconds: float = 0.4) -> float:
    """Ask in a thread, stop it after `seconds`, and say how long the stop took."""
    stop = cancel.Cancel()
    ended = threading.Event()

    def work():
        try:
            with cancel.scope(stop):
                list(provider.complete(MESSAGES, TOOLS, deadline=time.monotonic() + 60))
        except _FAILURES:
            pass
        finally:
            ended.set()

    threading.Thread(target=work, daemon=True).start()
    time.sleep(seconds)
    assert not ended.is_set()
    at = time.monotonic()
    stop.set()
    assert ended.wait(10)
    return time.monotonic() - at


@pytest.mark.parametrize("name", ["openai", "ollama"])
def test_a_call_waiting_for_its_first_word(name, request, server):
    provider = request.getfixturevalue(name)
    server.responses.append({"delay": 30, "lines": _LINES[name]})
    assert stopped_after(provider) < 1
    assert len(server.requests) == 1  # not asked again


@pytest.mark.parametrize("name", ["openai", "ollama"])
def test_a_call_in_the_middle_of_its_answer(name, request, server):
    provider = request.getfixturevalue(name)
    server.responses.append({"lines": _LINES[name], "gap": 0.1})
    assert stopped_after(provider) < 1
    assert server.broken.wait(5), "the server never saw the connection close"


def test_a_call_waiting_to_try_again(openai, server, monkeypatch):
    server.responses.append({"status": 503, "headers": {"Retry-After": "20"}})
    assert stopped_after(openai) < 1
    assert len(server.requests) == 1


class SlowLlama(FakeLlama):
    """Reads its prompt in twenty slow batches, as llama-cpp does, then writes."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.batches = 0
        self._ctx = types.SimpleNamespace(decode=self._decode)
        self._model = types.SimpleNamespace(vocab=None)

    def _decode(self, batch):
        self.batches += 1
        time.sleep(0.2)

    def create_chat_completion(self, **kwargs):
        def chunks():
            for i in range(20):
                self._ctx.decode(i)
            yield {"choices": [{"delta": {"content": '{"answer":"x'}}]}
            while True:
                time.sleep(0.05)
                yield {"choices": [{"delta": {"content": "x"}}]}

        return chunks()


@pytest.fixture
def slow_llama(fake_llama, monkeypatch):
    monkeypatch.setattr(sys.modules["llama_cpp"], "Llama", SlowLlama)
    monkeypatch.setattr(local_chat, "_checked_grammar", lambda llama, schema: None)


def test_the_built_in_model_stops_between_the_batches_of_its_prompt(slow_llama):
    assert stopped_after(LocalProvider(), 0.5) < 1
    assert FakeLlama.made[0].batches < 6
    assert FakeLlama.made[0]._ctx.decode.__name__ == "_decode"  # put back


def test_the_built_in_model_stops_between_words(slow_llama):
    assert stopped_after(LocalProvider(), 4.5) < 1


def test_waiting_for_a_busy_built_in_model_can_be_stopped(slow_llama):
    with local_chat._lock:
        assert stopped_after(LocalProvider()) < 1
