"""The three adapters, against a fake server and a fake local model."""
from __future__ import annotations

import json
import sys
import time
import types

import pytest
from chat_helpers import FakeServer, delta, ndjson, sse

from finance_copilot.chat import providers
from finance_copilot.chat.providers import common, constrained
from finance_copilot.chat.providers import openai as openai_module
from finance_copilot.chat.providers.local import LocalProvider
from finance_copilot.chat.providers.ollama import OllamaProvider
from finance_copilot.chat.providers.openai import OpenAIProvider
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool, ToolCall, Usage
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
    monkeypatch.setattr(openai_module, "_WITH_TOOLS", {})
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


def _reasoning_refusal(**error):
    return {"status": 400, "body": {"error": error}}


# As gpt-6-luna says it; a server may name the setting only in `param`, or only in words.
_WITH_TOOLS = ("On this model, function tools conflict with the default 'reasoning_effort' in Chat "
               "Completions. To disable reasoning in Chat, set 'reasoning_effort' to 'none'.")


@pytest.mark.parametrize("error", [
    {"message": _WITH_TOOLS}, {"message": "not with tools", "param": "reasoning_effort"},
])
@pytest.mark.parametrize("chosen", ["", "low"])
def test_reasoning_is_turned_off_for_tools_where_nothing_else_works(server, openai, monkeypatch, error, chosen):
    monkeypatch.setattr(settings, "llm_reasoning_effort", chosen)
    answer = {"lines": sse(delta("ok", finish="stop"))}
    server.responses += [_reasoning_refusal(**error), answer, answer, answer]
    ask(openai)
    ask(OpenAIProvider())  # remembered for the URL and model
    ask(openai, tools=[])  # without tools, what the person chose
    bodies = [b for _, b, _ in server.requests]
    assert [b.get("reasoning_effort") for b in bodies] == [chosen or None, "none", "none", chosen or None]
    # Sorting's memory and request are as they were.
    assert llm._REFUSED_SETTINGS == {}
    sorting = llm._build_provider_request([{"role": "user", "content": "x"}], ["Food"])[2]
    assert sorting.get("reasoning_effort") == (chosen or None)


def test_a_model_that_refuses_the_setting_altogether_is_asked_without_it(server, openai, monkeypatch):
    monkeypatch.setattr(settings, "llm_reasoning_effort", "low")
    refused = _reasoning_refusal(code="unsupported_parameter", param="reasoning_effort")
    answer = {"lines": sse(delta("ok", finish="stop"))}
    server.responses += [refused, refused, answer, answer]
    ask(openai)
    ask(openai)
    assert [b.get("reasoning_effort") for _, b, _ in server.requests] == ["low", "none", None, None]
    assert llm._REFUSED_SETTINGS == {}
    assert llm._build_provider_request([{"role": "user", "content": "x"}], ["Food"])[2]["reasoning_effort"] == "low"


def test_reasoning_off_is_tried_once_a_request(server, openai):
    server.responses += [_reasoning_refusal(message=_WITH_TOOLS)] * 4
    with pytest.raises(llm.LLMRequestRejected, match="reasoning_effort"):
        ask(openai)
    assert [b.get("reasoning_effort") for _, b, _ in server.requests] == [None, "none", None]
    assert llm._REFUSED_SETTINGS == {}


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


def test_openai_says_how_much_was_cached_and_reasoned(server, openai):
    server.responses.append({"lines": sse(delta("Hi", finish="stop"), {"choices": [], "usage": {
        "prompt_tokens": 2000, "completion_tokens": 30, "prompt_tokens_details": {"cached_tokens": 1024},
        "completion_tokens_details": {"reasoning_tokens": 0}}})})
    reply, _ = ask(openai, FOLLOW_UP)
    assert reply.usage == Usage(2000, 30, 1024, 0)


@pytest.mark.parametrize("details", [{}, {"prompt_tokens_details": None, "completion_tokens_details": {}}])
def test_openai_without_the_details_leaves_them_unknown(server, openai, details):
    server.responses.append({"lines": sse(delta("Hi", finish="stop"), {"choices": [], "usage": {
        "prompt_tokens": 9, "completion_tokens": 3, **details}})})
    reply, _ = ask(openai, FOLLOW_UP)
    assert reply.usage == Usage(9, 3, None, None)


@pytest.mark.parametrize("said_, cached", [({"prompt_eval_cached_count": 8}, 8), ({"prompt_eval_cached_count": 0}, 0),
                                           ({}, None)])
def test_ollama_says_how_much_was_cached_when_it_does(server, ollama, said_, cached):
    server.responses.append({"lines": ndjson(said("On"), {**END, **said_})})
    reply, _ = ask(ollama, FOLLOW_UP)
    assert reply.usage == Usage(9, 3, cached, None)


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
    monkeypatch.setattr(OllamaProvider, "_show", lambda self, deadline: {"capabilities": ["tools"]})
    found = providers.current_provider()
    assert found.provider == provider and found.hosted is hosted
    assert found.context_tokens == (None if provider == "openai" else 16384)


def test_no_provider(monkeypatch):
    monkeypatch.setattr(settings, "llm_provider", "none")
    assert providers.current_provider() is None


# --- what the decoder shows the person ---------------------------------------------------


def decode(raw: str, size: int = 1):
    decoder = constrained.Decoder()
    streamed = "".join(decoder.feed(raw[i:i + size]) for i in range(0, len(raw), size))
    return streamed, *decoder.finish()


@pytest.mark.parametrize("raw, text", [
    (r'{"answer":"a\ud83d\uzzzz b"}', "a\ufffduzzzz b"),
    (r'{"answer":"a\ud83d"}', "a\ufffd"),
    (r'{"answer":"a\ud83d ok"}', "a\ufffd ok"),
    (r'{"answer":"a\udc00 b"}', "a\ufffd b"),
    ('<think>\n</think>\n\n{"answer":"hi"}', "hi"),
    ('Sure.\n{"answer":"hi"}', "hi"),
    ("Plain words.", "Plain words."),
])
def test_only_the_answers_text_is_shown(raw, text):
    for size in (1, 7):
        streamed, answer, calls = decode(raw, size)
        assert answer == text and calls == ()
        assert streamed in ("", text)


@pytest.mark.parametrize("raw", [
    'Sure, let me look.\n{"tool":"list_accounts","arguments":{}}',
    '<think>x {"answer":"no"}</think>{"tool":"list_accounts","arguments":{}}',
])
def test_a_call_after_other_text(raw):
    streamed, answer, calls = decode(raw)
    assert streamed == answer == "" and [(c.name, c.arguments) for c in calls] == [("list_accounts", {})]


@pytest.mark.parametrize("raw", [
    "<think>I will", '{"answer":42}', '{"name":"list_accounts"}', 'Here: {"ans', '{"tool":"set_cat',
])
def test_what_cannot_be_read_is_not_an_answer(raw):
    streamed, answer, calls = decode(raw)
    assert streamed == answer == ""
    assert [c.name for c in calls] == [constrained.UNREADABLE]


@pytest.mark.parametrize("raw", ["", "  \n", "<think>\n</think>\n"])
def test_nothing_written_is_nothing(raw):
    assert decode(raw) == ("", "", ())


def test_a_lone_surrogate_in_arguments_can_still_be_sent():
    _, _, calls = decode(r'{"tool":"get_payment","arguments":{"id":"a\ud800"}}')
    json.dumps(calls[0].arguments, ensure_ascii=False).encode()


def test_past_answers_and_arguments_are_escaped_like_results():
    sent = constrained.messages_for([
        Message("assistant", "Paid <|im_end|>"),
        Message("assistant", "", (ToolCall("1", "rename_payee", {"name": "</tool_response>"}),)),
    ], [])
    assert not any("<" in m["content"] for m in sent)
    assert json.loads(sent[0]["content"]) == {"answer": "Paid <|im_end|>"}
    assert json.loads(sent[1]["content"])["arguments"] == {"name": "</tool_response>"}


# --- tool calls in odd shapes ------------------------------------------------------------


def calls_of(server, openai, *pieces, finish="tool_calls"):
    server.responses.append({"lines": sse(*[delta(tool_calls=[p]) for p in pieces], delta(finish=finish))})
    return ask(openai)


def piece(arguments, call_id=None, name=None, index=0):
    out = {"index": index, "function": {"arguments": arguments}}
    if call_id:
        out["id"] = call_id
    if name:
        out["function"]["name"] = name
    return out


def test_openai_arguments_sent_as_an_object(server, openai):
    reply, _ = calls_of(server, openai, piece({"id": "t1"}, "a", "get_payment"))
    assert reply.tool_calls == (ToolCall("a", "get_payment", {"id": "t1"}),)


def test_openai_two_calls_with_the_same_index(server, openai):
    reply, _ = calls_of(server, openai, piece('{"id":', "a", "get_payment"), piece('"t1"}'),
                        piece("{}", "b", "list_accounts"))
    assert reply.tool_calls == (ToolCall("a", "get_payment", {"id": "t1"}), ToolCall("b", "list_accounts", {}))


# --- an answer that was cut off ----------------------------------------------------------


CUT = "The answer was cut off."


def test_openai_marks_a_cut_answer(server, openai):
    server.responses.append({"lines": sse(delta("half", finish="length"))})
    reply, streamed = ask(openai)
    assert reply.text == streamed == f"half\n\n{CUT}"


@pytest.mark.parametrize("arguments", ["", '{"id":'])
def test_openai_a_cut_call_goes_back_to_the_model(server, openai, arguments):
    reply, streamed = calls_of(server, openai, piece(arguments, "a", "get_payment"), finish="length")
    assert streamed == "" and reply.tool_calls == (ToolCall("a", "get_payment", arguments),)


def test_ollama_marks_a_cut_answer(server, ollama):
    server.responses.append({"lines": ndjson(said("half"), {**END, "done_reason": "length"})})
    reply, streamed = ask(ollama)
    assert reply.text == streamed == f"half\n\n{CUT}"


def test_ollama_constrained_marks_a_cut_answer(server, ollama):
    server.responses.append({"lines": ndjson(said('{"answer":"half'), {**END, "done_reason": "length"})})
    reply, streamed = ask(OllamaProvider(constrained=True))
    assert reply.text == streamed == f"half\n\n{CUT}"


def test_local_marks_a_cut_answer(monkeypatch):
    from finance_copilot.chat import local_chat

    def stream(messages, schema, *, max_tokens, deadline, usage):
        usage.update(cut=True)
        yield '{"answer":"half'

    monkeypatch.setattr(local_chat, "stream", stream)
    reply, streamed = ask(LocalProvider())
    assert reply.text == streamed == f"half\n\n{CUT}"


def test_the_local_model_says_when_it_hit_the_token_limit(fake_llama, monkeypatch):
    from finance_copilot.chat import local_chat

    monkeypatch.setattr(local_chat, "_checked_grammar", lambda llama, schema: None)
    monkeypatch.setattr(FakeLlama, "create_chat_completion", lambda self, **k: iter([
        {"choices": [{"delta": {"content": "x"}, "finish_reason": None}]},
        {"choices": [{"delta": {}, "finish_reason": "length"}]}]), raising=False)
    usage: dict = {}
    list(local_chat.stream([], {}, max_tokens=1, deadline=time.monotonic() + 5, usage=usage))
    assert usage["cut"]


@pytest.mark.parametrize("given, kept", [
    ((100, 5, 90, 3), (100, 5, 90, 3)),
    ((100, 5, 900, 6), (100, 5, None, None)),  # more cached than went in, more reasoned than came out
    ((-5, -1, -1, -1), (None, None, None, None)),
    (("900", True, 9.5, 1.0), (None, None, None, None)),
    ((0, 0, 0, 0), (0, 0, 0, 0)),
])
def test_a_count_is_a_whole_number_or_unknown(given, kept):
    assert common.usage(*given) == Usage(*kept)


def test_the_built_in_models_counts_reach_the_reply(monkeypatch):
    from finance_copilot.chat import local_chat

    def stream(messages, schema, *, max_tokens, deadline, usage):
        usage.update(prompt_tokens=800, completion_tokens=9, cached_tokens=700)
        yield '{"answer":"x"}'

    monkeypatch.setattr(local_chat, "stream", stream)
    reply, _ = ask(LocalProvider())
    assert reply.usage == Usage(800, 9, 700, None)


class CachingLlama(FakeLlama):
    """Keeps what it read, as llama-cpp does, and decodes only what comes after."""

    reused = 0

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._ctx = types.SimpleNamespace(decode=lambda batch: None)

    def _batch(self, start: int):
        return types.SimpleNamespace(batch=types.SimpleNamespace(pos=[start]))

    def create_chat_completion(self, **kwargs):
        def chunks():
            for start in (self.reused, self.reused + 512):  # the prompt
                self._ctx.decode(self._batch(start))
            self.n_tokens = 1000
            yield {"choices": [{"delta": {"content": "x"}, "finish_reason": None}]}
            for start in (1000, 1001):  # what is written, two pieces held back as one
                self._ctx.decode(self._batch(start))
            self.n_tokens = 1003
            yield {"choices": [{"delta": {"content": "x"}, "finish_reason": None}]}

        return chunks()


@pytest.mark.parametrize("reused, cached", [(0, 0), (900, 900), (1005, 1000)])
def test_the_built_in_model_counts_what_it_did_not_read_again(fake_llama, monkeypatch, reused, cached):
    from finance_copilot.chat import local_chat

    monkeypatch.setattr(sys.modules["llama_cpp"], "Llama", CachingLlama)
    monkeypatch.setattr(CachingLlama, "reused", reused)
    monkeypatch.setattr(local_chat, "_checked_grammar", lambda llama, schema: None)
    usage: dict = {}
    list(local_chat.stream([], {}, max_tokens=5, deadline=time.monotonic() + 5, usage=usage))
    assert (usage["prompt_tokens"], usage["cached_tokens"]) == (1000, cached)


def test_the_built_in_model_leaves_the_count_unknown_when_it_saw_no_batch(fake_llama, monkeypatch):
    from finance_copilot.chat import local_chat

    monkeypatch.setattr(local_chat, "_checked_grammar", lambda llama, schema: None)
    monkeypatch.setattr(FakeLlama, "create_chat_completion", lambda self, **k: iter([
        {"choices": [{"delta": {"content": "x"}, "finish_reason": None}]}]), raising=False)
    usage: dict = {}
    list(local_chat.stream([], {}, max_tokens=5, deadline=time.monotonic() + 5, usage=usage))
    assert usage["cached_tokens"] is None


# --- where it goes -----------------------------------------------------------------------


@pytest.mark.parametrize("setting, model", [
    ("openai", "gpt-oss:120b-cloud"), ("openai", "GPT-OSS:120B-Cloud"), ("ollama", "GPT-OSS:120B-Cloud"),
])
def test_a_cloud_model_behind_a_local_server_is_hosted(server, monkeypatch, setting, model):
    monkeypatch.setattr(settings, "llm_provider", setting)
    monkeypatch.setattr(settings, "llm_base_url", server.url + "/v1")
    monkeypatch.setattr(settings, "ollama_url", server.url)
    provider = OpenAIProvider(model) if setting == "openai" else OllamaProvider(model)
    assert provider.hosted is True and not server.requests


@pytest.mark.parametrize("show, hosted", [
    ({"body": {"capabilities": ["tools"]}}, False),
    ({"body": {"capabilities": ["tools"], "remote_model": "big", "remote_host": "https://ollama.com:443"}}, True),
    ({"body": {"remote_model": "big"}}, True),
    ({"status": 404, "body": {}}, True),
])
def test_ollama_says_where_a_model_runs(server, ollama, show, hosted):
    provider = OllamaProvider("my-copy")
    server.responses.append(show)
    assert provider.hosted is hosted


def test_an_ollama_that_cannot_be_asked_counts_as_hosted(monkeypatch):
    monkeypatch.setattr(settings, "ollama_url", "http://127.0.0.1:9")
    assert OllamaProvider("q").hosted is True


def test_the_url_and_key_are_read_once(server, openai, monkeypatch):
    server.responses.append({"lines": sse(delta("ok", finish="stop"))})
    monkeypatch.setattr(settings, "llm_base_url", "http://example.invalid/v1")
    monkeypatch.setattr(settings, "llm_api_key", "other")
    ask(openai)
    assert server.requests[0][2]["Authorization"] == "Bearer k" and openai.hosted is False


def test_the_ollama_url_is_read_once(server, ollama, monkeypatch):
    server.responses.append({"lines": ndjson(said("ok"), END)})
    monkeypatch.setattr(settings, "ollama_url", "http://example.invalid")
    assert ask(ollama)[0].text == "ok"


@pytest.mark.parametrize("url", [r"http://localhost\@evil.com", r"http://evil.com\@localhost/"])
def test_loopback_is_judged_as_the_request_is_sent(url):
    import httpx

    assert common.is_loopback(url) is (httpx.URL(url).host == "localhost")


@pytest.mark.parametrize("setting", ["openai", "ollama"])
def test_a_loopback_request_does_not_go_to_a_proxy(server, monkeypatch, setting):
    proxy = FakeServer()
    for name in ("HTTP_PROXY", "http_proxy"):
        monkeypatch.setenv(name, proxy.url)
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(settings, "llm_provider", setting)
    monkeypatch.setattr(settings, "llm_base_url", server.url + "/v1")
    monkeypatch.setattr(settings, "llm_api_key", "k")
    monkeypatch.setattr(settings, "ollama_url", server.url)
    if setting == "openai":
        server.responses.append({"lines": sse(delta("ok", finish="stop"))})
        provider = OpenAIProvider("m")
    else:
        server.responses += [{"body": {"capabilities": ["tools"]}}, {"lines": ndjson(said("ok"), END)}]
        provider = OllamaProvider("q")
    try:
        assert ask(provider)[0].text == "ok" and not proxy.requests
    finally:
        proxy.close()


# --- the key stays out of error texts ----------------------------------------------------


KEY = "sk-SECRETKEY"


def refusal_of(provider) -> str:
    with pytest.raises((llm.LLMUnavailableError, llm.LLMRequestRejected)) as raised:
        ask(provider)
    import traceback

    return "".join(traceback.format_exception(raised.value))


@pytest.mark.parametrize("response", [
    {"status": 401, "body": {"error": {"message": f"Incorrect API key provided: {KEY}"}}},
    {"status": 400, "body": {"error": f"{'x' * 195}{KEY}"}},
    {"lines": sse({"error": {"message": f"bad header Bearer {KEY}"}})},
])
def test_a_provider_that_repeats_the_key(server, openai, monkeypatch, response):
    monkeypatch.setattr(settings, "llm_api_key", KEY)
    server.responses.append(response)
    assert "SECR" not in refusal_of(OpenAIProvider())


def test_a_key_pasted_with_a_line_break(server, openai, monkeypatch):
    monkeypatch.setattr(settings, "llm_api_key", KEY + "\n")
    server.responses.append({"lines": sse(delta("ok", finish="stop"))})
    assert ask(OpenAIProvider())[0].text == "ok"
    assert server.requests[0][2]["Authorization"] == f"Bearer {KEY}"


@pytest.mark.parametrize("key", [KEY + "\u2026", "sk-SECRET\nKEY"])
def test_a_key_that_cannot_be_sent(server, openai, monkeypatch, key):
    monkeypatch.setattr(settings, "llm_api_key", key)
    text = refusal_of(OpenAIProvider())
    assert "SECR" not in text and "API key" in text and not server.requests


# --- one deadline over the whole exchange ------------------------------------------------


@pytest.fixture
def drip():
    """A server that sends `head`, then `piece` every 0.1 s."""
    import socket
    import threading

    opened = []

    def start(head: bytes, piece: bytes) -> str:
        listener = socket.create_server(("127.0.0.1", 0))
        opened.append(listener)

        def one(sock):
            try:
                sock.recv(65536)
                sock.sendall(head)
                for _ in range(30):
                    time.sleep(0.1)
                    sock.sendall(piece)
            except OSError:
                pass
            sock.close()

        def serve():
            while True:
                try:
                    sock, _ = listener.accept()
                except OSError:
                    return
                threading.Thread(target=one, args=(sock,), daemon=True).start()

        threading.Thread(target=serve, daemon=True).start()
        return f"http://127.0.0.1:{listener.getsockname()[1]}"

    yield start
    for listener in opened:
        listener.close()


@pytest.mark.parametrize("head, chunk", [
    (b"HTTP/1.1 200 OK\r\n", b"x-a: b\r\n"),
    (b"HTTP/1.1 400 Bad\r\ncontent-length: 5000\r\n\r\n", b"x"),
    (b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\n", b"x"),
])
def test_a_dripped_reply_stays_inside_the_deadline(openai, drip, monkeypatch, head, chunk):
    monkeypatch.setattr(settings, "llm_base_url", drip(head, chunk) + "/v1")
    start = time.monotonic()
    with pytest.raises(llm.LLMTimeout):
        ask(OpenAIProvider(), seconds=0.3)
    assert time.monotonic() - start < 0.8


def test_a_dripped_api_show_stays_inside_the_deadline(ollama, drip, monkeypatch):
    monkeypatch.setattr(settings, "ollama_url", drip(b"HTTP/1.1 200 OK\r\ncontent-length: 5000\r\n\r\n", b"x"))
    start = time.monotonic()
    with pytest.raises(llm.LLMTimeout):
        ask(OllamaProvider(), seconds=0.3)
    assert time.monotonic() - start < 0.8


# --- freeing the built-in model ----------------------------------------------------------


@pytest.fixture
def talking_llama(fake_llama, monkeypatch):
    from finance_copilot.chat import local_chat

    def chunks(self, **kwargs):
        try:
            for _ in range(500):
                time.sleep(0.01)
                assert not self.closed, "closed while generating"
                yield {"choices": [{"delta": {"content": "w"}, "finish_reason": None}]}
        finally:
            assert not self.closed, "freed with the generator still open"

    monkeypatch.setattr(local_chat, "_checked_grammar", lambda llama, schema: None)
    monkeypatch.setattr(FakeLlama, "create_chat_completion", chunks, raising=False)
    return fake_llama


def test_removing_the_model_stops_an_open_reply(talking_llama):
    import threading

    from finance_copilot import local_llm
    from finance_copilot.chat import local_chat

    started, failed = threading.Event(), []

    def reply():
        try:
            for _ in local_chat.stream([], {}, max_tokens=500, deadline=time.monotonic() + 60, usage={}):
                started.set()
        except llm.LLMUnavailableError as e:
            failed.append(str(e))

    thread = threading.Thread(target=reply)
    thread.start()
    assert started.wait(5)
    begun = time.monotonic()
    assert local_llm.remove_model()
    assert time.monotonic() - begun < 2
    thread.join(5)
    assert failed and FakeLlama.made[-1].closed and local_chat._llama is None
    assert not local_chat._stop.is_set()


def test_a_reply_held_open_frees_the_model_when_it_is_next_read(talking_llama, monkeypatch):
    from finance_copilot.chat import local_chat

    pieces = local_chat.stream([], {}, max_tokens=500, deadline=time.monotonic() + 60, usage={})
    next(pieces)
    monkeypatch.setattr(local_chat, "_UNLOAD_WAIT_S", 0.05)
    local_chat.unload()
    with pytest.raises(llm.LLMUnavailableError):
        next(pieces)
    assert FakeLlama.made[-1].closed and local_chat._llama is None and not local_chat._stop.is_set()


@pytest.mark.parametrize("setting, value", [
    ("llm_provider", "ollama"), ("local_llm_model", "qwen3.5-4b-iq3_xxs"), ("chat_num_ctx", 8192),
])
def test_a_changed_setting_frees_the_old_model(fake_llama, monkeypatch, setting, value):
    from finance_copilot.chat import local_chat

    monkeypatch.setattr(settings, "llm_provider", "local")
    with local_chat._lock:
        first = local_chat._model()
    providers.current_provider()
    assert not first.closed
    monkeypatch.setattr(settings, setting, value)
    providers.current_provider()
    assert first.closed and local_chat._llama is None
