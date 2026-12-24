"""The three adapters, against a fake server and a fake local model."""
from __future__ import annotations

import json
import time

import pytest
from chat_helpers import FakeServer, delta, ndjson, sse

from finance_copilot.chat import providers
from finance_copilot.chat.providers import constrained
from finance_copilot.chat.providers.local import LocalProvider
from finance_copilot.chat.providers.ollama import OllamaProvider
from finance_copilot.chat.providers.openai import OpenAIProvider
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool, ToolCall
from finance_copilot.config import settings
from finance_copilot.pipeline import llm

TOOLS = [Tool("list_accounts", "Accounts", {"type": "object", "properties": {}, "additionalProperties": False}),
         Tool("get_payment", "One transaction", {
             "type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"],
             "additionalProperties": False})]
MESSAGES = [Message("system", "You help."), Message("user", "Hi")]
FOLLOW_UP = MESSAGES + [
    Message("assistant", "", (ToolCall("c1", "get_payment", {"id": "t1"}),)),
    Message("tool", '{"a":1}', tool_call_id="c1", tool_name="get_payment"),
]


@pytest.fixture
def server(monkeypatch):
    fake = FakeServer()
    monkeypatch.setattr(llm, "_backoff", lambda state: 0.01)
    monkeypatch.setattr(llm, "_REFUSED_SETTINGS", {})
    monkeypatch.setattr(settings, "llm_max_attempts", 3)
    yield fake
    fake.close()


@pytest.fixture
def openai(server, monkeypatch):
    monkeypatch.setattr(settings, "llm_provider", "openai")
    monkeypatch.setattr(settings, "llm_base_url", server.url + "/v1")
    monkeypatch.setattr(settings, "llm_api_key", "k")
    monkeypatch.setattr(settings, "llm_model", "m")
    monkeypatch.setattr(settings, "llm_reasoning_effort", "")
    return OpenAIProvider()


@pytest.fixture
def ollama(server, monkeypatch):
    monkeypatch.setattr(settings, "llm_provider", "ollama")
    monkeypatch.setattr(settings, "ollama_url", server.url)
    monkeypatch.setattr(settings, "ollama_model", "q")
    return OllamaProvider(constrained=False)


def ask(provider, messages=MESSAGES, tools=TOOLS, seconds=5.0):
    events = list(provider.complete(messages, tools, deadline=time.monotonic() + seconds))
    assert isinstance(events[-1], Reply)
    assert all(isinstance(e, TextDelta) for e in events[:-1])
    return events[-1], "".join(e.text for e in events[:-1])


# --- openai ------------------------------------------------------------------------------


def test_openai_streams_an_answer(server, openai):
    server.responses.append({"lines": sse(
        delta("Hel"), delta("lo", finish="stop"),
        {"choices": [], "usage": {"prompt_tokens": 7, "completion_tokens": 2}})})
    reply, streamed = ask(openai)
    assert reply.text == streamed == "Hello" and reply.tool_calls == ()
    assert (reply.usage.prompt_tokens, reply.usage.completion_tokens) == (7, 2)
    path, body, headers = server.requests[0]
    assert path == "/v1/chat/completions" and headers["Authorization"] == "Bearer k"
    assert body["stream"] is True and body["stream_options"] == {"include_usage": True}
    assert body["tools"][1] == {"type": "function", "function": {
        "name": "get_payment", "description": "One transaction", "parameters": TOOLS[1].schema}}


def test_openai_joins_split_tool_arguments_by_index(server, openai):
    def piece(index, arguments, **first):
        out = {"index": index, "function": {"arguments": arguments}}
        if first:
            out["id"], out["function"]["name"] = first["id"], first["name"]
        return out

    server.responses.append({"lines": sse(
        delta(tool_calls=[piece(0, "", id="a", name="get_payment")]),
        delta(tool_calls=[piece(1, '{"i', id="b", name="list_accounts"), piece(0, '{"id":')]),
        delta(tool_calls=[piece(0, ' "t1"}'), piece(1, "oops")]),
        delta(finish="tool_calls"))})
    reply, _ = ask(openai)
    assert reply.tool_calls == (
        ToolCall("a", "get_payment", {"id": "t1"}), ToolCall("b", "list_accounts", '{"ioops'))


def test_openai_sends_the_history_in_its_own_shape(server, openai):
    server.responses.append({"lines": sse(delta("ok", finish="stop"))})
    ask(openai, FOLLOW_UP)
    asked, answered = server.requests[0][1]["messages"][-2:]
    assert asked["tool_calls"] == [{"id": "c1", "type": "function", "function": {
        "name": "get_payment", "arguments": '{"id":"t1"}'}}]
    assert answered == {"role": "tool", "tool_call_id": "c1", "content": '{"a":1}'}


def test_openai_never_sends_a_key_over_cleartext(openai, monkeypatch):
    monkeypatch.setattr(settings, "llm_base_url", "http://example.com/v1")
    with pytest.raises(llm.LLMUnavailableError, match="cleartext"):
        ask(OpenAIProvider())


def test_openai_provider_needs_the_setting_that_check_reads(monkeypatch):
    monkeypatch.setattr(settings, "llm_provider", "ollama")
    with pytest.raises(ValueError):
        OpenAIProvider()


def test_a_refused_key(server, openai):
    server.responses.append({"status": 401, "body": {"error": {"message": "bad key"}}})
    with pytest.raises(llm.LLMUnavailableError, match="bad key"):
        ask(openai)
    assert len(server.requests) == 1


def test_a_refused_request(server, openai):
    server.responses.append({"status": 400, "body": {"error": {"message": "too long"}}})
    with pytest.raises(llm.LLMRequestRejected, match="too long"):
        ask(openai)


def test_a_refused_setting_is_learned(server, openai, monkeypatch):
    monkeypatch.setattr(settings, "llm_reasoning_effort", "low")
    refused = {"status": 400, "body": {"error": {"code": "unsupported_value", "param": "temperature"}}}
    server.responses += [refused, {"lines": sse(delta("ok", finish="stop"))},
                         {"lines": sse(delta("ok", finish="stop"))}]
    ask(openai)
    ask(openai)
    bodies = [b for _, b, _ in server.requests]
    assert "temperature" in bodies[0] and "temperature" not in bodies[1] and "temperature" not in bodies[2]
    assert bodies[2]["reasoning_effort"] == "low"


def test_a_busy_provider_is_retried_before_the_first_piece(server, openai):
    server.responses += [{"status": 503}, {"lines": [], "cut": True}, {"lines": sse(delta("ok", finish="stop"))}]
    assert ask(openai)[0].text == "ok"
    assert len(server.requests) == 3


def test_a_dropped_stream_is_not_retried_once_something_arrived(server, openai):
    server.responses.append({"lines": sse(delta("Hel"), done=False), "cut": True})
    events = []
    with pytest.raises(llm.LLMUnavailableError):
        for event in openai.complete(MESSAGES, TOOLS, deadline=time.monotonic() + 5):
            events.append(event)
    assert events == [TextDelta("Hel")] and len(server.requests) == 1


def test_a_stream_that_ends_early_is_not_an_answer(server, openai):
    server.responses.append({"lines": sse(delta("Hel"), done=False)})
    with pytest.raises(llm.LLMUnavailableError, match="cut off"):
        ask(openai)


@pytest.mark.parametrize("response", [
    {"delay": 1.0, "lines": []},                                  # no headers in time
    {"lines": sse(delta("a"), delta("b")), "gap": 1.0},           # stalls mid-answer
    {"lines": sse(*[delta("a")] * 50, done=False), "gap": 0.05},  # trickles past the deadline
])
def test_a_slow_answer_stays_inside_the_deadline(server, openai, response):
    server.responses.append(response)
    start = time.monotonic()
    with pytest.raises(llm.LLMTimeout):
        ask(openai, seconds=0.3)
    assert time.monotonic() - start < 0.8


def test_closing_closes_the_connection(server, openai):
    server.responses.append({"lines": sse(*[delta("a" * 20000)] * 200), "gap": 0.01})
    stream = openai.complete(MESSAGES, TOOLS, deadline=time.monotonic() + 30)
    next(stream)
    stream.close()
    assert server.broken.wait(3)


def test_nothing_listening(openai, monkeypatch):
    monkeypatch.setattr(settings, "llm_base_url", "http://127.0.0.1:9/v1")
    with pytest.raises(llm.LLMUnavailableError):
        ask(OpenAIProvider())


# --- ollama ------------------------------------------------------------------------------


def said(content="", calls=None, **more):
    message = {"role": "assistant", "content": content}
    if calls:
        message["tool_calls"] = [{"function": {"name": n, "arguments": a}} for n, a in calls]
    return {"message": message, "done": False, **more}


END = {"message": {"role": "assistant", "content": ""}, "done": True, "prompt_eval_count": 9, "eval_count": 3}


def test_ollama_native(server, ollama):
    server.responses.append({"lines": ndjson(said("On"), said("e"), said(calls=[("get_payment", {"id": "t"})]), END)})
    reply, streamed = ask(ollama, FOLLOW_UP)
    assert reply.text == streamed == "One"
    assert [(c.name, c.arguments) for c in reply.tool_calls] == [("get_payment", {"id": "t"})]
    assert reply.tool_calls[0].id
    assert (reply.usage.prompt_tokens, reply.usage.completion_tokens) == (9, 3)
    path, body, _ = server.requests[0]
    assert path == "/api/chat" and body["think"] is False and body["keep_alive"] == "30m"
    assert body["options"] == {"num_ctx": 16384, "temperature": 0, "seed": 42}
    assert len(body["tools"]) == 2 and "format" not in body
    asked, answered = body["messages"][-2:]
    assert asked["tool_calls"] == [{"function": {"name": "get_payment", "arguments": {"id": "t1"}}}]
    assert answered == {"role": "tool", "tool_name": "get_payment", "content": '{"a":1}'}


def test_ollama_native_without_the_end_is_cut_off(server, ollama):
    server.responses.append({"lines": ndjson(said("On"))})
    with pytest.raises(llm.LLMUnavailableError, match="cut off"):
        ask(ollama)


def test_ollama_error_in_the_stream(server, ollama):
    server.responses.append({"lines": ndjson({"error": "out of memory"})})
    with pytest.raises(llm.LLMRequestRejected, match="out of memory"):
        ask(ollama)


@pytest.mark.parametrize("capabilities, constrains", [(["completion", "tools"], False), (["completion"], True)])
def test_ollama_capabilities_say_which_path(server, ollama, capabilities, constrains):
    provider = OllamaProvider()
    server.responses += [{"body": {"capabilities": capabilities}},
                         {"lines": ndjson(said('{"answer":"hi"}'), END)},
                         {"lines": ndjson(said('{"answer":"hi"}'), END)}]
    ask(provider)
    ask(provider)
    assert [path for path, _, _ in server.requests] == ["/api/show", "/api/chat", "/api/chat"]
    assert ("format" in server.requests[1][1]) is constrains
    assert ("tools" in server.requests[1][1]) is not constrains


def test_ollama_constrained(server, ollama):
    provider = OllamaProvider(constrained=True)
    server.responses.append({"lines": ndjson(*[said(c) for c in ['{"tool": "get_pay', 'ment", "arguments": ',
                                                                   '{"id": "t9"}}']], END)})
    reply, streamed = ask(provider, FOLLOW_UP)
    assert streamed == "" and reply.text == ""
    assert [(c.name, c.arguments) for c in reply.tool_calls] == [("get_payment", {"id": "t9"})]
    body = server.requests[0][1]
    assert body["format"] == constrained.schema_for(TOOLS) and "tools" not in body
    assert "get_payment" in body["messages"][0]["content"]
    assert [m["role"] for m in body["messages"]] == ["system", "user", "assistant", "user"]
    assert json.loads(body["messages"][2]["content"]) == {"tool": "get_payment", "arguments": {"id": "t1"}}
    assert body["messages"][3]["content"] == '<tool_response>\n{"a":1}\n</tool_response>'


# --- the constrained path ----------------------------------------------------------------


@pytest.mark.parametrize("answer", [
    "plain", 'quotes " and \\ and / and\ttabs\nlines', "rupees \u20b91,234 and \U0001f600", "", "\x01\b\f\r",
])
@pytest.mark.parametrize("size", [1, 3, 7])
@pytest.mark.parametrize("ascii", [True, False])
def test_answer_text_is_streamed_decoded(answer, size, ascii):
    raw = ' {\n "answer" : ' + json.dumps(answer, ensure_ascii=ascii) + " }"
    decoder = constrained.Decoder()
    pieces = [decoder.feed(raw[i:i + size]) for i in range(0, len(raw), size)]
    text, calls = decoder.finish()
    assert "".join(pieces) == answer == text and calls == ()
    for piece in pieces:
        piece.encode("utf-8")  # never half of a surrogate pair


def test_a_call_is_never_streamed():
    decoder = constrained.Decoder()
    assert decoder.feed('{"tool":"list_accounts","arguments":{"answer":"no"}}') == ""
    text, calls = decoder.finish()
    assert text == "" and calls[0].name == "list_accounts" and calls[0].arguments == {"answer": "no"}


def test_an_answer_the_grammar_did_not_hold_is_still_read():
    decoder = constrained.Decoder()
    assert decoder.feed('```json\n{"answer":"fenced"}\n```') == ""
    assert decoder.finish() == ("fenced", ())
    decoder = constrained.Decoder()
    decoder.feed('```json\n{"tool":"list_accounts","arguments":{}}\n```')
    assert decoder.finish()[1][0].name == "list_accounts"


def test_cut_off_output():
    decoder = constrained.Decoder()
    assert decoder.feed('{"answer":"half an ans') == "half an ans"
    assert decoder.finish() == ("half an ans", ())
    decoder = constrained.Decoder()
    decoder.feed('{"tool":"get_payment","arguments":{"id":')
    text, calls = decoder.finish()
    assert calls[0].name == "get_payment" and isinstance(calls[0].arguments, str)


def test_one_schema_holds_every_tool_and_the_answer():
    schema = constrained.schema_for(TOOLS)
    assert [s["properties"].get("tool", {}).get("const") for s in schema["anyOf"]] == [
        "list_accounts", "get_payment", None]
    assert schema["anyOf"][1]["properties"]["arguments"] == TOOLS[1].schema


# --- local -------------------------------------------------------------------------------


def test_local_uses_the_constrained_path(monkeypatch):
    from finance_copilot.chat import local_chat

    seen = {}

    def stream(messages, schema, *, max_tokens, deadline, usage):
        seen.update(messages=messages, schema=schema)
        usage.update(prompt_tokens=11, completion_tokens=4)
        yield '{"answer":"he'
        yield 'llo"}'

    monkeypatch.setattr(local_chat, "stream", stream)
    reply, streamed = ask(LocalProvider())
    assert reply.text == streamed == "hello" and reply.usage.prompt_tokens == 11
    assert seen["schema"] == constrained.schema_for(TOOLS)
    assert "list_accounts" in seen["messages"][0]["content"]


class FakeLlama:
    made: list = []

    def __init__(self, **kwargs):
        self.kwargs, self.closed, self.n_tokens = kwargs, False, 0
        FakeLlama.made.append(self)

    def close(self):
        self.closed = True


@pytest.fixture
def fake_llama(monkeypatch, tmp_path):
    import sys
    import types

    from finance_copilot import local_llm
    from finance_copilot.chat import local_chat

    module = types.ModuleType("llama_cpp")
    module.Llama = FakeLlama
    monkeypatch.setitem(sys.modules, "llama_cpp", module)
    monkeypatch.setattr(local_llm, "extra_installed", lambda: True)
    monkeypatch.setattr(settings, "data_dir", str(tmp_path))
    path = local_llm.model_path()
    path.parent.mkdir(parents=True)
    path.write_bytes(b"one")
    FakeLlama.made = []
    yield path
    local_chat.unload()


def test_the_chat_model_keeps_no_scores(fake_llama):
    from finance_copilot.chat import local_chat

    with local_chat._lock:
        first = local_chat._model()
        assert local_chat._model() is first
    assert not first.kwargs.get("logits_all") and first.kwargs["n_ctx"] == 16384


def test_the_chat_model_is_freed_when_the_file_changes_or_goes(fake_llama):
    from finance_copilot import local_llm
    from finance_copilot.chat import local_chat

    with local_chat._lock:
        first = local_chat._model()
        fake_llama.write_bytes(b"another")
        second = local_chat._model()
    assert first.closed and second is not first
    local_llm.remove_model()
    assert second.closed and local_chat._llama is None


def test_a_grammar_llama_cannot_parse_is_not_quietly_dropped(fake_llama, monkeypatch):
    """llama-cpp-python adds a null sampler for it and generates anything at all."""
    import sys
    import types

    from finance_copilot.chat import local_chat

    lib = types.SimpleNamespace(llama_sampler_init_grammar=lambda *a: None, llama_sampler_free=lambda s: None)
    grammar = types.ModuleType("llama_cpp.llama_grammar")
    grammar.LlamaGrammar = types.SimpleNamespace(
        from_json_schema=lambda *a, **k: types.SimpleNamespace(_grammar="bad", _root="root"))
    monkeypatch.setattr(sys.modules["llama_cpp"], "llama_cpp", lib, raising=False)
    monkeypatch.setitem(sys.modules, "llama_cpp.llama_grammar", grammar)

    def generate(**kwargs):
        raise AssertionError("it generated without a grammar")

    monkeypatch.setattr(FakeLlama, "create_chat_completion", lambda self, **k: generate(), raising=False)
    monkeypatch.setattr(FakeLlama, "_model", types.SimpleNamespace(vocab=None), raising=False)
    with pytest.raises(llm.LLMRequestRejected, match="cannot use the grammar"):
        list(local_chat.stream([], {}, max_tokens=1, deadline=time.monotonic() + 5, usage={}))


def test_local_without_a_model_file(fake_llama):
    fake_llama.unlink()
    with pytest.raises(llm.LLMUnavailableError, match="downloaded"):
        ask(LocalProvider())


# --- which provider ----------------------------------------------------------------------


@pytest.mark.parametrize("provider, url, model, hosted", [
    ("ollama", "http://localhost:11434", "qwen3.5:4b", False),
    ("ollama", "http://[::1]:11434", "qwen3.5:4b", False),
    ("ollama", "http://192.168.1.5:11434", "qwen3.5:4b", True),
    ("ollama", "http://localhost:11434", "gpt-oss:120b-cloud", True),
    ("openai", "http://127.0.0.1:1234/v1", "m", False),
    ("openai", "https://api.openai.com/v1", "m", True),
    ("openai", "https://localhost.example.com/v1", "m", True),
    ("local", "", "", False),
])
def test_the_current_provider(monkeypatch, provider, url, model, hosted):
    monkeypatch.setattr(settings, "llm_provider", provider)
    monkeypatch.setattr(settings, "ollama_url", url)
    monkeypatch.setattr(settings, "llm_base_url", url)
    monkeypatch.setattr(settings, "ollama_model", model)
    monkeypatch.setattr(settings, "llm_model", model)
    found = providers.current_provider()
    assert found.provider == provider and found.hosted is hosted
    assert found.context_tokens == (None if provider == "openai" else 16384)


def test_no_provider(monkeypatch):
    monkeypatch.setattr(settings, "llm_provider", "none")
    assert providers.current_provider() is None
