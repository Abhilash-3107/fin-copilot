"""Claude as the online service: its own request, its own answer, and a connection test that
asks the model to categorise. The shapes are those of the Messages API docs."""
from __future__ import annotations

import json
import time
from unittest.mock import patch

import httpx
import pytest

from finance_copilot.config import settings
from finance_copilot.pipeline import llm

TXN = {"id": "t1", "raw_description": "mystery shop", "upi_meta": None,
       "amount": 100, "debit_credit": "debit", "txn_date": "2026-01-15"}
CATEGORIES = ["Shopping > Clothes", "Transport"]
GOOD = json.dumps({"category": "Shopping", "subcategory": None, "merchant": None, "tags": [],
                   "confidence": 0.8, "reasoning": "A shop."})


@pytest.fixture(autouse=True)
def claude(monkeypatch):
    for key, value in {
        "llm_provider": "openai", "llm_base_url": "https://api.anthropic.com/v1", "llm_api_key": "sk-ant-test",
        "llm_model": "claude-haiku-5-5", "llm_reasoning_effort": "", "llm_max_attempts": 1,
    }.items():
        monkeypatch.setattr(settings, key, value)
    monkeypatch.setattr(llm, "_REFUSED_SETTINGS", {})


def answer(status: int, body: dict) -> httpx.Response:
    return httpx.Response(status, json=body, request=httpx.Request("POST", "https://api.anthropic.com/v1/messages"))


def says(text: str) -> httpx.Response:
    return answer(200, {"content": [{"type": "thinking", "thinking": "", "signature": "x"},
                                    {"type": "text", "text": text}], "stop_reason": "end_turn"})


def refuses(message: str) -> httpx.Response:
    return answer(400, {"type": "error", "error": {"type": "invalid_request_error", "message": message}})


def test_the_request_is_the_one_claude_takes():
    with patch("httpx.post", return_value=says(GOOD)) as post:
        found = llm.annotate_transaction_llm(TXN, CATEGORIES)
    assert (found.category, found.confidence, found.model_name) == ("Shopping", 0.8, "claude-haiku-5-5")
    assert post.call_args.args[0] == "https://api.anthropic.com/v1/messages"
    headers, sent = post.call_args.kwargs["headers"], post.call_args.kwargs["json"]
    assert headers["x-api-key"] == "sk-ant-test"
    assert "Authorization" not in headers
    assert not {"temperature", "seed", "response_format"} & set(sent)
    assert sent["system"]
    assert [m["role"] for m in sent["messages"]] == ["user"]
    assert sent["output_config"]["effort"] == "low"


def test_the_schema_has_nothing_claude_refuses():
    schema = llm._claude_schema(llm._response_schema(CATEGORIES))
    assert schema["additionalProperties"] is False
    assert set(schema["required"]) == set(schema["properties"]) == set(llm.AnnotationResponse.model_fields)
    assert schema["properties"]["category"]["enum"] == ["Shopping", "Transport"]
    assert not any(f'"{word}"' in json.dumps(schema) for word in ("minimum", "maximum", "default"))


def test_a_bad_answer_is_asked_again_with_the_question_kept():
    with patch("httpx.post", side_effect=[says(""), says("no"), says(GOOD)]) as post:
        assert llm.annotate_transaction_llm(TXN, CATEGORIES).category == "Shopping"
    last = post.call_args.kwargs["json"]["messages"]
    assert [m["role"] for m in last] == ["user", "assistant", "user"]
    assert "mystery shop" in last[0]["content"].lower()
    assert last[1]["content"] == "no"


def test_a_model_without_effort_is_asked_without_it_from_then_on():
    with patch("httpx.post", side_effect=[refuses("This model does not support the effort parameter."),
                                          says(GOOD), says(GOOD)]) as post:
        assert llm.annotate_transaction_llm(TXN, CATEGORIES)
        assert llm.annotate_transaction_llm(TXN, CATEGORIES)
    assert post.call_count == 3
    assert "effort" not in post.call_args.kwargs["json"]["output_config"]


@pytest.mark.parametrize("address", ["https://api.openai.com/v1", "https://api.anthropic.com.example.net/v1"])
def test_any_other_address_gets_the_openai_request(monkeypatch, address):
    monkeypatch.setattr(settings, "llm_base_url", address)
    url, headers, _ = llm._build_provider_request([{"role": "user", "content": "x"}], CATEGORIES)
    assert url == f"{address}/chat/completions"
    assert headers == {"Authorization": "Bearer sk-ant-test"}


@pytest.mark.parametrize(("address", "sends"), [
    ("https://api.anthropic.com/v1", False), ("https://api.openai.com/v1", True)])
def test_the_chat_sends_claude_no_temperature(monkeypatch, address, sends):
    from finance_copilot.chat.providers import common
    from finance_copilot.chat.providers.openai import OpenAIProvider
    from finance_copilot.chat.types import Message

    monkeypatch.setattr(settings, "llm_base_url", address)
    asked = []

    def lines(url, payload, headers, **_):
        asked.append((url, payload))
        yield 'data: {"choices": [{"delta": {"content": "Hi"}, "finish_reason": "stop"}]}'
        yield "data: [DONE]"

    monkeypatch.setattr(common, "stream_lines", lines)
    list(OpenAIProvider().complete([Message("user", "Hello")], [], deadline=time.monotonic() + 5))
    (url, payload), = asked
    assert url == f"{address}/chat/completions"
    assert ("temperature" in payload, "seed" in payload) == (sends, sends)


class TestConnection:
    models = httpx.Response(200, json={"data": [{"id": "claude-haiku-5-5"}]},
                            request=httpx.Request("GET", "https://api.anthropic.com/v1/models"))

    def probe(self, reply):
        with patch("httpx.get", return_value=self.models) as get, patch("httpx.post", return_value=reply):
            found = llm.test_connection()
        assert get.call_args.kwargs["headers"]["x-api-key"] == "sk-ant-test"
        return found

    def test_it_is_good_once_the_model_has_categorised(self):
        found = self.probe(says(GOOD.replace("Shopping", "Food & Dining")))
        assert found["ok"] is True
        assert found["detail"] == "Connected. claude-haiku-5-5 categorised a sample transaction."

    def test_a_model_that_refuses_the_request_is_not_good(self):
        found = self.probe(refuses("no such thing"))
        assert found["ok"] is False
        assert "could not categorise a sample transaction" in found["detail"]
        assert "no such thing" in found["detail"]

    def test_an_unusable_answer_is_not_good(self):
        assert self.probe(says("hello"))["ok"] is False
