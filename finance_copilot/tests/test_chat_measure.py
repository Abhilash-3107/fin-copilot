"""What an answer used, kept and shown only in developer mode (chat/measure.py)."""
from __future__ import annotations

import json
import logging
import re
import time

import pytest
from chat_helpers import ScriptedProvider, asks, call, delta, ndjson, sse
from test_chat_changes import decide, moves, payments, the_change, told
from test_chat_routes import (  # noqa: F401
    MARCH,
    answer,
    ask,
    client,
    events,
    model,
    new,
    passed,
    saved,
    tool_call,
)

from finance_copilot.api.routes import chat as routes
from finance_copilot.chat import cancel, fit, local_chat, measure, turn
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool, Usage
from finance_copilot.config import settings
from finance_copilot.pipeline.llm import LLMTimeout, LLMUnavailableError

KEY = "sk-test-SECRETSECRET1234"


def dev(client, on: bool = True) -> None:  # noqa: F811
    assert client.put("/api/config", json={"dev_mode": on}).status_code == 200


def usage(prompt=900, completion=40, cached=None, reasoning=None) -> dict:
    found: dict = {"prompt_tokens": prompt, "completion_tokens": completion}
    if cached is not None:
        found["prompt_tokens_details"] = {"cached_tokens": cached}
    if reasoning is not None:
        found["completion_tokens_details"] = {"reasoning_tokens": reasoning}
    return {"choices": [], "usage": found}


def searches(**used) -> dict:
    wire = tool_call("search_payments", MARCH)
    return {"lines": [*wire["lines"][:-2], f"data: {json.dumps(usage(**used))}", "", "data: [DONE]", ""]}


def replies(text, **used) -> dict:
    return {"lines": sse(delta(text), delta(finish="stop"), usage(**used))}


def stored() -> list:
    return [r[0] for r in saved("SELECT trace_json FROM chat_messages WHERE role = 'assistant' ORDER BY rowid")]


def of(client, conversation) -> dict:  # noqa: F811
    return client.get(f"/api/chat/conversations/{conversation}").json()["messages"][-1]


@pytest.fixture
def scripted(client, monkeypatch):  # noqa: F811
    passed()
    provider = ScriptedProvider()
    monkeypatch.setattr(routes, "current_provider", lambda: provider)
    return provider


# --- what is sent is what it was -----------------------------------------------------------


def _requests(model, client, on: bool) -> list[str]:  # noqa: F811
    dev(client, on)
    model.requests.clear()
    conversation = new(client)
    model.responses += [searches(cached=10), replies("You spent AMOUNT_1.")]
    ask(client, conversation)
    model.responses += [answer("Yes.")]
    ask(client, conversation, "Sure? I typed 8404 myself.")
    sent = [json.dumps([path, body, headers.get("Authorization")]) for path, body, headers in model.requests]
    # Each result carries a reference made anew each time, with developer mode or without.
    return [re.sub(r"r_[0-9A-Z]{26}", "r_", one) for one in sent]


def test_developer_mode_does_not_change_one_character_of_what_is_sent(model, client):  # noqa: F811
    passed()
    off, on = _requests(model, client, False), _requests(model, client, True)
    assert len(off) == 3 and off == on


def test_nor_to_a_hosted_model(model, client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "llm_model", "m-cloud")
    passed()
    assert client.put("/api/chat/settings", json={"agree": True}).status_code == 200
    off, on = _requests(model, client, False), _requests(model, client, True)
    assert len(off) == 3 and off == on and "AMOUNT_1" in off[1]


# --- what is kept ----------------------------------------------------------------------------


def test_with_developer_mode_off_nothing_is_kept_or_sent(model, client):  # noqa: F811
    passed()
    conversation = new(client)
    model.responses += [searches(cached=10), replies("Done.")]
    done = ask(client, conversation)[-1][1]
    assert "trace" not in done and "trace" not in done["message"] and stored() == [None]
    assert "trace" not in of(client, conversation)


def test_an_answer_keeps_each_call_each_tool_and_what_was_sent(model, client):  # noqa: F811
    passed()
    dev(client)
    conversation = new(client)
    model.responses += [searches(prompt=4000, completion=30, cached=1024, reasoning=12),
                        replies("You spent a lot.", prompt=5000, completion=20, cached=4000)]
    message = ask(client, conversation)[-1][1]["message"]
    trace = message["trace"]
    assert (trace["window"], trace["hidden"]) == (None, False)
    first, tool, last = trace["steps"]
    assert (first["kind"], first["ended"]) == ("model", "tools")
    assert (first["input"], first["cached"], first["output"], first["reasoning"]) == (4000, 1024, 30, 12)
    assert (last["ended"], last["cached"], last["reasoning"]) == ("answered", 4000, None)
    assert first["first_s"] is None and 0 <= last["first_s"] <= last["seconds"]
    assert sum(first["parts"].values()) == 4000 and sum(last["parts"].values()) == 5000
    assert first["parts"]["results"] == 0 == first["parts"]["earlier"] and last["parts"]["results"] > 0
    assert all(first["parts"][part] > 0 for part in ("instructions", "tools", "question"))
    assert (tool["kind"], tool["name"], tool["arguments"], tool["error"]) == ("tool", "search_payments", MARCH, None)
    assert tool["rows"] > 0 and tool["tokens"] > 0 and tool["seconds"] >= 0
    sent = trace["sent"]
    assert [m["role"] for m in sent["messages"]] == ["system", "user", "assistant", "tool"]
    wire = model.requests[-1][1]["messages"]
    assert [m["content"] for m in sent["messages"]] == [m["content"] for m in wire]
    assert sent["messages"][2]["calls"] == [{"name": "search_payments", "arguments": MARCH}]
    assert sent["messages"][3]["tool"] == "search_payments"
    assert sent["tools"] == [t["function"]["name"] for t in model.requests[-1][1]["tools"]]
    assert of(client, conversation) == message
    assert json.loads(stored()[0]) == trace

    model.responses += [replies("Again.", prompt=6000)]
    again = ask(client, conversation, "And April?")[-1][1]["message"]["trace"]
    (only,) = again["steps"]
    assert only["parts"]["earlier"] > 0 == only["parts"]["results"] and only["cached"] is None

    dev(client, False)
    assert "trace" not in of(client, conversation)
    dev(client)
    assert of(client, conversation)["trace"] == again


def test_what_a_provider_does_not_say_stays_unknown(model, client):  # noqa: F811
    passed()
    dev(client)
    conversation = new(client)
    model.responses.append(answer("Hello."))
    (only,) = ask(client, conversation)[-1][1]["message"]["trace"]["steps"]
    assert (only["input"], only["cached"], only["output"], only["reasoning"]) == (None, None, None, None)
    assert sum(only["parts"].values()) > 0  # estimates all the same


def test_a_failed_answer_keeps_what_was_recorded(model, client):  # noqa: F811
    passed()
    dev(client)
    conversation = new(client)
    model.responses += [searches(), {"lines": sse(delta("You spent"), done=False), "cut": True}]
    name, data = ask(client, conversation)[-1]
    assert name == "error"
    assert [s.get("ended", s["kind"]) for s in data["trace"]["steps"]] == ["tools", "tool", "failed"]
    assert of(client, conversation)["trace"] == data["trace"]


def test_a_timeout_and_a_stop_are_told_apart(model, client, monkeypatch):  # noqa: F811
    passed()
    dev(client)
    real = turn.run_turn
    monkeypatch.setattr(turn, "run_turn", lambda *a, **k: real(*a, **k, call_timeout_s=0.3))
    conversation = new(client)
    model.responses.append({"delay": 2, "lines": sse(delta("late", finish="stop"))})
    (only,) = ask(client, conversation)[-1][1]["message"]["trace"]["steps"]
    assert only["ended"] == "timeout"


def test_an_error_without_developer_mode_has_no_trace(model, client):  # noqa: F811
    passed()
    conversation = new(client)
    model.responses.append({"lines": sse(delta("You"), done=False), "cut": True})
    assert "trace" not in ask(client, conversation)[-1][1] and stored() == [None]


def test_a_hosted_models_trace_holds_what_left_this_computer(model, client, monkeypatch, caplog):  # noqa: F811
    monkeypatch.setattr(settings, "llm_model", "m-cloud")
    monkeypatch.setattr(settings, "llm_api_key", KEY)
    passed()
    assert client.put("/api/chat/settings", json={"agree": True}).status_code == 200
    dev(client)
    conversation = new(client)
    caplog.set_level(logging.DEBUG)
    model.responses += [searches(), replies("You spent AMOUNT_1 on food.")]
    message = ask(client, conversation)[-1][1]["message"]
    trace = message["trace"]
    assert trace["hidden"]
    sent = json.dumps(trace["sent"])
    assert "AMOUNT_1" in sent and "8404" not in sent
    assert [m["content"] for m in trace["sent"]["messages"]] == [
        m["content"] for m in model.requests[-1][1]["messages"]]
    kept = stored()[0]
    for secret in (KEY, "Authorization", "Bearer", model.url, "127.0.0.1", "chat/completions"):
        assert secret not in kept
    # Nothing of the record is logged: not a tool's arguments, a result or a message sent.
    for part in ("Food & Dining", "AMOUNT_1", KEY, "trace"):
        assert part not in caplog.text


def test_the_server_of_a_failing_model_is_not_recorded(model, client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "llm_api_key", KEY)
    passed()
    dev(client)
    conversation = new(client)
    model.responses.append({"status": 401, "body": {"error": {"message": f"bad key {KEY} at {model.url}?a=1"}}})
    assert ask(client, conversation)[-1][0] == "error"
    assert KEY not in stored()[0] and model.url not in stored()[0]


def test_a_stopped_answer_keeps_what_was_recorded(client, scripted):  # noqa: F811
    dev(client)
    conversation = new(client)

    def stopped(messages, deadline):
        turn.stop(conversation)
        raise LLMUnavailableError("the request was stopped")

    scripted.steps = [asks(call("list_accounts")), stopped]
    message = told(client, conversation, text="Which accounts?")
    assert message["stopped"] == "This answer was stopped before it was finished."
    assert [s.get("ended", s["kind"]) for s in message["trace"]["steps"]] == ["tools", "tool", "stopped"]


def test_a_tool_that_finished_after_stop_was_pressed_is_recorded_as_run(client, scripted, monkeypatch):  # noqa: F811
    from finance_copilot.chat import tools
    dev(client)
    conversation = new(client)
    run = tools.run

    def stopped_meanwhile(*args, **kwargs):
        turn.stop(conversation)
        return run(*args, **kwargs)

    monkeypatch.setattr(tools, "run", stopped_meanwhile)
    scripted.steps = [asks(call("list_accounts"))]
    message = told(client, conversation, text="Which accounts?")
    [used] = [s for s in message["trace"]["steps"] if s["kind"] == "tool"]
    assert used["ran"] is True


def test_both_parts_of_an_approved_change_are_recorded(client, scripted):  # noqa: F811
    dev(client)
    one, two, _ = payments()
    conversation = new(client)
    scripted.steps = [asks(moves(one, two)), Reply("Done.", usage=Usage(50, 5))]
    change = the_change(told(client, conversation, text="Move those"))
    assert decide(client, change).status_code == 200
    second = told(client, conversation, after=change)
    first, after = [json.loads(t) for t in stored()]
    assert [s["kind"] for s in first["steps"]] == ["model", "tool"]
    assert first["steps"][1]["name"] == "set_category"
    assert [s["kind"] for s in after["steps"]] == ["model"] and second["trace"] == after


def test_a_call_that_shows_no_step_and_a_refused_one_are_recorded(client, scripted):  # noqa: F811
    dev(client)
    conversation = new(client)
    scripted.steps = [asks(call("no_such_tool", {"a": 1})), Reply("Sorry.")]
    message = told(client, conversation, text="Do it")
    assert message["steps"] == []
    tool = message["trace"]["steps"][1]
    assert tool["name"] == "no_such_tool" and "There is no tool" in tool["error"] and tool["rows"] is None


def test_developer_mode_is_read_when_the_turn_starts(client, scripted):  # noqa: F811
    conversation = new(client)

    def switched(messages, deadline):
        dev(client)
        return Reply("Hi.")

    scripted.steps = [switched]
    assert "trace" not in told(client, conversation, text="Hello") and stored() == [None]

    def off(messages, deadline):
        dev(client, False)
        return Reply("Hi.")

    scripted.steps = [off]
    message = told(client, conversation, text="Hello again")
    assert "trace" not in message and stored()[-1] is not None


@pytest.mark.parametrize("save", [True, False])
def test_it_goes_with_the_conversation(client, scripted, save):  # noqa: F811
    dev(client)
    assert client.put("/api/chat/settings", json={"save": save}).status_code == 200
    conversation = new(client)
    scripted.steps = [Reply("Hi.")]
    told(client, conversation, text="Hello")
    assert of(client, conversation)["trace"]["steps"]
    assert len(stored()) == (1 if save else 0)
    assert client.delete(f"/api/chat/conversations/{conversation}").status_code == 200
    assert stored() == []


# --- the wrapper -----------------------------------------------------------------------------


class One:
    provider, context_tokens = "ollama", 16000

    def __init__(self, raises=None):
        self.raises = raises

    def complete(self, messages, tools, *, deadline):
        yield TextDelta("a")
        if self.raises:
            raise self.raises
        yield Reply("a", usage=Usage(None, 3))


@pytest.mark.parametrize("raises, ended", [
    (None, "answered"), (LLMTimeout("slow"), "timeout"), (LLMUnavailableError("gone"), "failed")])
def test_how_a_call_ended(raises, ended):
    trace = measure.Trace(hidden=False)
    provider = measure.Measured(One(raises), trace)
    assert provider.context_tokens == 16000
    try:
        list(provider.complete([Message("system", "s"), Message("user", "q")], [Tool("t", "d", {})],
                               deadline=time.monotonic() + 5))
    except (LLMUnavailableError, LLMTimeout):
        pass
    (only,) = json.loads(trace.dump())["steps"]
    assert only["ended"] == ended and only["input"] is None and json.loads(trace.dump())["window"] == 16000


def test_a_call_closed_half_way_was_stopped():
    trace = measure.Trace(hidden=False)
    events_ = measure.Measured(One(), trace).complete([Message("user", "q")], [], deadline=time.monotonic() + 5)
    next(events_)
    events_.close()
    assert trace.steps[0]["ended"] == "stopped"


def test_a_call_that_fails_because_the_turn_was_stopped_was_stopped():
    trace, stop = measure.Trace(hidden=False), cancel.Cancel()
    stop.set()
    with cancel.scope(stop), pytest.raises(LLMUnavailableError):
        list(measure.Measured(One(LLMUnavailableError("shut")), trace).complete(
            [Message("user", "q")], [], deadline=time.monotonic() + 5))
    assert trace.steps[0]["ended"] == "stopped"


def test_no_call_means_no_record():
    assert measure.Trace(hidden=False).dump() is None


# --- what is shown is what went ---------------------------------------------------------------


def _as_shown(wire: dict) -> tuple:
    calls = [c["function"] for c in wire.get("tool_calls") or []]
    return (wire["role"], wire["content"],
            [(f["name"], json.loads(f["arguments"]) if isinstance(f["arguments"], str) else f["arguments"])
             for f in calls])


def _viewed(message: dict) -> tuple:
    return (message["role"], message["content"],
            [(c["name"], c["arguments"]) for c in message.get("calls", [])])


_OLLAMA_END = {"message": {"content": ""}, "done": True, "prompt_eval_count": 900, "eval_count": 5}


@pytest.mark.parametrize("path", ["hosted hidden", "hosted shown", "ollama", "ollama grammar", "built-in"])
def test_what_was_sent_is_what_went_over_the_wire(model, client, monkeypatch, path):  # noqa: F811
    grammar = path in ("ollama grammar", "built-in")
    seen: list[list[dict]] = []
    step = {"tool": "search_payments", "arguments": MARCH}
    if path.startswith("hosted"):
        monkeypatch.setattr(settings, "llm_model", "m-cloud")
        passed()
        hide = path == "hosted hidden"
        assert client.put("/api/chat/settings", json={"agree": True, "hide_amounts": hide}).status_code == 200
        model.responses += [searches(), replies("You spent <much>.")]
    elif path.startswith("ollama"):
        for key, value in (("llm_provider", "ollama"), ("ollama_url", model.url), ("ollama_model", "q")):
            monkeypatch.setattr(settings, key, value)
        passed()
        if grammar:
            calls, text = {"content": json.dumps(step)}, {"content": json.dumps({"answer": "You spent <much>."})}
        else:
            calls = {"tool_calls": [{"function": {"name": step["tool"], "arguments": MARCH}}]}
            text = {"content": "You spent <much>."}
        model.responses += [
            {"body": {"capabilities": ["completion"] if grammar else ["completion", "tools"]}},
            {"lines": ndjson({"message": calls}, _OLLAMA_END)}, {"lines": ndjson({"message": text}, _OLLAMA_END)}]
    else:
        monkeypatch.setattr(settings, "llm_provider", "local")
        monkeypatch.setattr(routes.check, "status", lambda conn: {"state": "ready", "hosted": False, "reason": None})

        def stream(messages, schema, *, max_tokens, deadline, usage):
            seen.append(messages)
            done = messages[-1]["content"].startswith("<tool_response>")
            yield json.dumps({"answer": "You spent <much>."} if done else step)

        monkeypatch.setattr(local_chat, "stream", stream)
    dev(client)
    conversation = new(client)
    trace = ask(client, conversation)[-1][1]["message"]["trace"]
    wire = seen[-1] if path == "built-in" else model.requests[-1][1]["messages"]
    assert [_viewed(m) for m in trace["sent"]["messages"]] == [_as_shown(m) for m in wire]
    assert len(wire) == 4
    assert trace["grammar"] is grammar
    assert wire[-1]["role"] == ("user" if grammar else "tool")


def test_arguments_ollama_is_sent_as_nothing_are_shown_so(model, client, monkeypatch):  # noqa: F811
    for key, value in (("llm_provider", "ollama"), ("ollama_url", model.url), ("ollama_model", "q")):
        monkeypatch.setattr(settings, key, value)
    passed()
    dev(client)
    broken = {"tool_calls": [{"function": {"name": "search_payments", "arguments": "{broken 45"}}]}
    model.responses += [{"body": {"capabilities": ["tools"]}}, {"lines": ndjson({"message": broken}, _OLLAMA_END)},
                        {"lines": ndjson({"message": {"content": "ok"}}, _OLLAMA_END)}]
    trace = ask(client, new(client))[-1][1]["message"]["trace"]
    assert trace["sent"]["messages"][2]["calls"] == [{"name": "search_payments", "arguments": {}}]
    assert trace["steps"][1]["arguments"] == "{broken 45"  # under Steps, what the model wrote


# --- nothing a provider or the record does costs an answer -------------------------------------


def _strict(text: str) -> dict:
    def refuse(name):
        raise AssertionError(f"{name} is not JSON")

    return json.loads(text, parse_constant=refuse)


@pytest.mark.parametrize("on", [False, True])
@pytest.mark.parametrize("odd", [
    {"usage": [1]},
    {"usage": {"prompt_tokens": 9, "completion_tokens": 1, "prompt_tokens_details": [1]}},
    {"usage": {"prompt_tokens": 9, "completion_tokens": 1, "completion_tokens_details": "x"}},
    {"usage": {"prompt_tokens": "900", "completion_tokens": {"a": 1}}},
    {"usage": {"prompt_tokens": float("nan"), "completion_tokens": float("inf")}},
])
def test_odd_usage_never_loses_an_answer(model, client, odd, on):  # noqa: F811
    passed()
    dev(client, on)
    conversation = new(client)
    model.responses.append({"lines": sse(delta("Hi"), delta(finish="stop"), {"choices": [], **odd})})
    name, data = ask(client, conversation)[-1]
    assert name == "done" and data["message"]["text"] == "Hi" and data["message"]["stopped"] is None
    _strict(client.get(f"/api/chat/conversations/{conversation}").text)


@pytest.mark.parametrize("where", ["_parts", "size", "compact_json", "_as_sent"])
def test_a_fault_in_recording_drops_the_record_and_nothing_else(model, client, monkeypatch, caplog, where):  # noqa: F811
    passed()
    dev(client)

    def broken(*args, **kwargs):
        raise TypeError("words that quote what was sent: 8404")

    monkeypatch.setattr(measure, where, broken)
    conversation = new(client)
    model.responses += [searches(), replies("Here.")]
    name, data = ask(client, conversation)[-1]
    assert name == "done" and data["message"]["text"] == "Here." and data["message"]["stopped"] is None
    assert "trace" not in data["message"] and stored() == [None]
    assert "TypeError" in caplog.text and "8404" not in caplog.text


@pytest.mark.parametrize("raw", ['{"filter": {"amount": {"min": NaN}}}', '{"a": Infinity}', '{"a": [1e999]}'])
@pytest.mark.parametrize("on", [False, True])
def test_arguments_with_nan_are_refused_and_the_conversation_still_opens(model, client, raw, on):  # noqa: F811
    passed()
    dev(client, on)
    conversation = new(client)
    broken = delta(tool_calls=[{"index": 0, "id": "c1", "function": {"name": "search_payments", "arguments": raw}}])
    model.responses += [{"lines": sse(broken, delta(finish="tool_calls"))}, replies("Sorry.")]
    response = client.post(f"/api/chat/conversations/{conversation}/messages", json={"text": "q"})
    for line in response.text.splitlines():
        if line.startswith("data: "):
            _strict(line[6:])
    told_back = model.requests[-1][1]["messages"][-1]["content"]
    assert "not a complete JSON object" in told_back
    found = client.get(f"/api/chat/conversations/{conversation}")
    assert found.status_code == 200
    _strict(found.text)


# --- smaller things ----------------------------------------------------------------------------


class Slow:
    provider, context_tokens = "openai", None

    def __init__(self, *events):
        self.events = events

    def complete(self, messages, tools, *, deadline):
        for event in self.events:
            time.sleep(0.05)
            yield event


def _measured(provider, messages=None, tools=()):
    trace = measure.Trace(hidden=False)
    list(measure.Measured(provider, trace).complete(
        messages or [Message("user", "q")], list(tools), deadline=time.monotonic() + 5))
    return json.loads(trace.dump())["steps"][0]


def test_the_first_piece_is_the_first_text():
    step = _measured(Slow(TextDelta("a"), TextDelta("b"), Reply("ab")))
    assert 0.04 <= step["first_s"] < 0.09 < step["seconds"]
    assert _measured(Slow(Reply("", (call("list_accounts"),))))["first_s"] is None


def test_a_reply_with_nothing_is_told_apart():
    assert _measured(Slow(Reply(" ")))["ended"] == "empty"


def test_the_estimate_counts_the_tool_descriptions():
    tools_ = [Tool("t", "d " * 300, {})]
    step = _measured(Slow(Reply("x")), [Message("system", "s"), Message("user", "q")], tools_)
    assert step["parts"]["tools"] == fit.tools_size(tools_, Slow()) > 100


def test_a_tools_size_and_seconds_are_its_own(model, client):  # noqa: F811
    passed()
    dev(client)
    model.responses += [searches(), replies("Done.")]
    tool = ask(client, new(client))[-1][1]["message"]["trace"]["steps"][1]
    result = model.requests[-1][1]["messages"][-1]["content"]
    assert abs(tool["tokens"] - fit.tokens(result, 2)) <= 2 and tool["tokens"] > 100
    assert 0 <= tool["seconds"] < 5


def test_what_is_recorded_is_what_was_trimmed_to_the_window(client, scripted):  # noqa: F811
    dev(client)
    scripted.context_tokens = 9000
    conversation = new(client)
    for n in range(3):
        scripted.steps = [Reply("word " * 1500)]
        message = told(client, conversation, text=f"Question {n}")
    assert len(scripted.seen[-1]) < 6  # the oldest turn did not fit
    assert [m["content"] for m in message["trace"]["sent"]["messages"]] == [m.content for m in scripted.seen[-1]]


def test_hidden_is_what_this_turn_hid_not_where_the_model_is(model, client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "llm_model", "m-cloud")
    passed()
    assert client.put("/api/chat/settings", json={"agree": True, "hide_amounts": False}).status_code == 200
    dev(client)
    model.responses.append(replies("Hi."))
    assert ask(client, new(client))[-1][1]["message"]["trace"]["hidden"] is False


def test_an_error_says_nothing_of_it_once_developer_mode_is_off(client, scripted):  # noqa: F811
    dev(client)
    conversation = new(client)

    def switched_off_then_dies(messages, deadline):
        dev(client, False)
        raise LLMUnavailableError("gone")

    scripted.steps = [switched_off_then_dies]
    response = client.post(f"/api/chat/conversations/{conversation}/messages", json={"text": "q"})
    name, data = events(response.text)[-1]
    assert name == "error" and "trace" not in data and stored()[0] is not None


@pytest.mark.parametrize("many, rounds", [(11, 1), (1, 9)])
def test_calls_the_loop_refused_are_listed_with_why(client, scripted, many, rounds):  # noqa: F811
    dev(client)
    conversation = new(client)
    scripted.steps = [asks(*[call("list_accounts", id=f"c{n}-{i}") for i in range(many)]) for n in range(rounds)]
    scripted.steps.append(Reply("Done."))
    steps = [s for s in told(client, conversation, text="x")["trace"]["steps"] if s["kind"] == "tool"]
    assert len(steps) == many * rounds
    ran, refused = [s for s in steps if s["ran"]], [s for s in steps if not s["ran"]]
    assert len(ran) == 8 and all(s["error"].startswith("Not run") and s["seconds"] is None for s in refused)
    assert [s["ran"] for s in steps] == sorted((s["ran"] for s in steps), reverse=True)  # in their order


def test_a_call_after_a_waiting_change_is_listed(client, scripted):  # noqa: F811
    dev(client)
    one, two, _ = payments()
    scripted.steps = [asks(moves(one, two), call("list_accounts", id="c2"))]
    steps = told(client, new(client), text="Move those")["trace"]["steps"]
    assert [(s["kind"], s.get("ran")) for s in steps] == [("model", None), ("tool", True), ("tool", False)]
    assert "one change at a time" in steps[-1]["error"]
