"""/api/chat: status, conversations, the streamed turn, and what must not cross a restore."""
from __future__ import annotations

import json
import re
import threading
import time

import httpx
import pytest
from assistant_helpers import serve
from chat_helpers import FakeServer, delta, sse
from fastapi.testclient import TestClient

from finance_copilot.chat import check, store, tools, turn
from finance_copilot.chat.fixture import fixture_ledger
from finance_copilot.chat.loop import compact_json
from finance_copilot.chat.suite import SUITE_VERSION
from finance_copilot.chat.types import Message, ToolCall
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection
from finance_copilot.db.restore_points import create_restore_point
from finance_copilot.main import app
from finance_copilot.pipeline import llm


@pytest.fixture
def model(monkeypatch):
    """A ledger on disk and a fake server standing for a model on this computer."""
    server = FakeServer()
    disk = get_connection()
    with fixture_ledger() as source:
        source.backup(disk)
    disk.close()
    monkeypatch.setattr(llm, "_backoff", lambda state: 0.01)
    monkeypatch.setenv("FC_TODAY", "2026-05-05")
    for key, value in (("llm_provider", "openai"), ("llm_base_url", server.url + "/v1"), ("llm_model", "m"),
                       ("llm_api_key", ""), ("embedding_provider", "none")):
        monkeypatch.setattr(settings, key, value)
    store.ledger_replaced()  # nothing left in memory by another test
    yield server
    turn.stop()
    server.close()


@pytest.fixture
def client(model):
    return TestClient(app, base_url="http://localhost:8000", headers={"Origin": "http://localhost:8000"})


@pytest.fixture
def hosted(model, client, monkeypatch):
    monkeypatch.setattr(settings, "llm_model", "m-cloud")  # a name that says it runs elsewhere
    passed()
    assert client.put("/api/chat/settings", json={"agree": True}).status_code == 200
    return model


def passed(right: int = 24, serious: int = 0, hosted_model: bool = False) -> None:
    connected = check.connected()
    conn = get_connection()
    conn.execute(
        "INSERT OR REPLACE INTO chat_checks VALUES (?, ?, ?, ?, ?, 24, ?, ?, '[]', '2026-05-05T10:00:00Z')",
        (connected.provider, connected.address, connected.model, SUITE_VERSION, right, serious, int(hosted_model)))
    conn.commit()
    conn.close()


def saved(query: str) -> list:
    conn = get_connection()
    try:
        return [tuple(r) for r in conn.execute(query)]
    finally:
        conn.close()


def events(text: str) -> list[tuple[str, dict]]:
    out = []
    for block in text.split("\n\n"):
        if block.startswith("event: "):
            name, _, data = block.partition("\ndata: ")
            out.append((name[7:], json.loads(data)))
    return out


def tool_call(name, arguments, id="c1", said=None):
    pieces = [delta(said)] if said else []
    return {"lines": sse(*pieces, delta(tool_calls=[
        {"index": 0, "id": id, "function": {"name": name, "arguments": json.dumps(arguments)}}]),
        delta(finish="tool_calls"))}


def answer(*pieces):
    return {"lines": sse(*[delta(p) for p in pieces], delta(finish="stop"))}


def new(client, mode="ask") -> str:
    made = client.post("/api/chat/conversations", json={"mode": mode})
    assert made.status_code == 200, made.text
    return made.json()["id"]


def ask(client, conversation, text="How much on food in March?"):
    response = client.post(f"/api/chat/conversations/{conversation}/messages", json={"text": text})
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("text/event-stream")
    return events(response.text)


MARCH = {"filter": {"categories": ["Food & Dining"], "period": {"month": "2026-03"}}}


# --- status ------------------------------------------------------------------------------


def test_status_walks_from_no_model_to_ready_without_asking_the_model(model, client, monkeypatch):
    def state():
        return client.get("/api/chat/status").json()

    monkeypatch.setattr(settings, "llm_provider", "none")
    assert state()["state"] == "no_model" and state()["reason"]
    monkeypatch.setattr(settings, "llm_provider", "openai")
    assert state() == {
        "state": "not_checked", "reason": "This model has not been checked yet.", "model": "m", "hosted": False,
        "host": None, "hide_amounts": False, "save": True, "consent_needed": False, "progress": None, "check": None,
        "outdated": False}
    passed(right=20)
    assert state()["state"] == "not_passed"
    passed(right=24, serious=1)
    assert state()["state"] == "not_passed"
    passed(right=21)
    ready = state()
    assert ready["state"] == "ready" and ready["reason"] is None
    assert ready["check"] == {"right": 21, "total": 24, "needed": 21, "serious": 0, "passed": True,
                              "checked_at": "2026-05-05T10:00:00Z", "missed": []}
    monkeypatch.setattr(settings, "llm_model", "another")
    assert state()["state"] == "not_checked" and state()["check"] is None
    monkeypatch.setattr(settings, "llm_model", "m")
    monkeypatch.setattr(settings, "llm_base_url", "http://127.0.0.1:1/v1")
    assert state()["state"] == "not_checked"
    assert model.requests == []


def test_consent_is_asked_once_for_each_host(model, client, monkeypatch):
    monkeypatch.setattr(settings, "llm_base_url", "https://api.example.com/v1")
    passed(hosted_model=True)
    status = client.get("/api/chat/status").json()
    assert (status["hosted"], status["host"], status["consent_needed"], status["hide_amounts"]) == (
        True, "api.example.com", True, True)
    conversation = new(client)
    refused = client.post(f"/api/chat/conversations/{conversation}/messages", json={"text": "hi"})
    assert refused.status_code == 409 and "api.example.com" in refused.json()["detail"]
    agreed = client.put("/api/chat/settings", json={"agree": True, "hide_amounts": False}).json()
    assert not agreed["consent_needed"] and not agreed["hide_amounts"]
    monkeypatch.setattr(settings, "llm_base_url", "https://other.example.com/v1")
    assert client.get("/api/chat/status").json()["consent_needed"]


def test_no_question_is_taken_unless_ready(model, client):
    conversation = new(client)
    refused = client.post(f"/api/chat/conversations/{conversation}/messages", json={"text": "hi"})
    assert (refused.status_code, refused.json()["detail"]) == (409, "This model has not been checked yet.")
    for text in ("", "   ", "x" * 4001):
        assert client.post(f"/api/chat/conversations/{conversation}/messages",
                           json={"text": text}).status_code == 422
    assert client.post("/api/chat/conversations/nope/messages", json={"text": "hi"}).status_code == 404
    assert saved("SELECT * FROM chat_messages") == []


# --- a turn ------------------------------------------------------------------------------


def test_a_turn_is_told_stored_and_read_back(model, client):
    passed()
    conversation = new(client)
    model.responses += [tool_call("search_payments", MARCH, said="Let me look."),
                        answer("\U0001F35C You spent \u20b98,404 ", "before refunds, not \u20b999.")]
    question = "How much on food in March? " + "x" * 80
    told = ask(client, conversation, question)
    assert [name for name, _ in told] == ["text", "reset", "step", "step", "text", "text", "done"]
    assert told[2][1] == {"id": "s1", "label": "Searched your transactions for Food & Dining in March 2026",
                          "state": "started"}
    assert told[3][1]["state"] == "finished"
    message, title = told[-1][1]["message"], told[-1][1]["title"]
    assert title == " ".join(question.split())[:60]
    assert message["text"] == "\U0001F35C You spent \u20b98,404 before refunds, not \u20b999."
    units = message["text"].encode("utf-16-le")
    assert [(units[f["start"] * 2:f["end"] * 2].decode("utf-16-le"), f["found"]) for f in message["figures"]] == [
        ("\u20b98,404", True), ("\u20b999", False)]
    assert message["steps"] == [{"label": told[3][1]["label"], "failed": False}]
    (block,) = message["blocks"]
    assert (block["kind"], block["title"], block["total"]) == ("payments", "Food & Dining, March 2026", 8404)
    assert len(block["rows"]) == 5 and block["more"] == block["count"] - 5
    assert set(block["rows"][0]) == {"id", "date", "name", "category", "amount", "direction"}
    assert block["link"].startswith("/transactions?")
    assert message["stopped"] is None and message["role"] == "assistant" and message["created_at"].endswith("Z")

    found = client.get(f"/api/chat/conversations/{conversation}").json()
    assert (found["title"], found["mode"]) == (title, "ask")
    assert found["messages"][0]["role"] == "user" and found["messages"][0]["text"] == question
    assert found["messages"][1] == message
    assert [c["id"] for c in client.get("/api/chat/conversations").json()] == [conversation]
    # Asking before changes, the model is offered all 25.
    assert [t["function"]["name"] for t in model.requests[0][1]["tools"]] == list(tools.NAMES)
    assert len(tools.READS) == 14 and "set_category" not in tools.READS

    model.responses.append(answer("In April it was \u20b98,404 too."))
    again = ask(client, conversation, "And April?")[-1][1]["message"]
    assert again["figures"][0]["found"], "a figure from an earlier turn is found"
    sent = model.requests[-1][1]["messages"]
    assert [m["role"] for m in sent] == ["system", "user", "assistant", "tool", "assistant", "user"]
    assert client.patch(f"/api/chat/conversations/{conversation}", json={"mode": "answer"}).json()["mode"] == "answer"


def test_a_hosted_model_is_told_no_amount_and_the_answer_is_filled(hosted, client):
    conversation = new(client)
    hosted.responses += [tool_call("search_payments", MARCH), answer("You spent AMO", "UNT_", "1 on food.")]
    told = ask(client, conversation)
    message = told[-1][1]["message"]
    assert message["text"].startswith("You spent \u20b9") and "AMOUNT" not in message["text"]
    assert "".join(d["delta"] for name, d in told if name == "text") == message["text"]
    assert all("AMOUNT" not in d["delta"] for name, d in told if name == "text")
    assert "8404" not in json.dumps([b["messages"] for _, b, _ in hosted.requests])
    assert message["blocks"][0]["total"] == 8404
    # What is kept are the real figures, and the next request hides them again under the same names.
    hosted.responses.append(answer("Still AMOUNT_1."))
    again = ask(client, conversation, "Sure? I typed 8404 myself.")[-1][1]["message"]
    assert again["text"] == "Still " + message["text"].split()[2] + "."
    sent = hosted.requests[-1][1]["messages"]
    assert any(re.fullmatch(r"You spent AMOUNT_\d+ on food\.", m.get("content") or "") for m in sent)
    assert sent[-1]["content"] == "Sure? I typed 8404 myself."


def test_a_provider_that_dies_after_some_text(model, client):
    passed()
    conversation = new(client)
    model.responses.append({"lines": sse(delta("You spent"), done=False), "cut": True})
    told = ask(client, conversation)
    assert [name for name, _ in told] == ["text", "error"]
    assert told[-1][1] == {"message": "The model could not be reached.", "can_retry": True}
    last = client.get(f"/api/chat/conversations/{conversation}").json()["messages"][-1]
    assert (last["text"], last["stopped"]) == ("You spent", "The model could not be reached.")
    model.responses.append(answer("Here."))
    assert ask(client, conversation)[-1][0] == "done"


def test_a_turn_that_takes_too_long(model, client, monkeypatch):
    passed()
    conversation = new(client)
    real = turn.run_turn
    monkeypatch.setattr(turn, "run_turn", lambda *a, **k: real(*a, **k, call_timeout_s=0.3))
    model.responses.append({"delay": 2, "lines": sse(delta("late", finish="stop"))})
    name, data = ask(client, conversation)[-1]
    assert name == "done" and data["message"]["stopped"] == "This took too long, so it was stopped."


# --- stopping, restoring, deleting --------------------------------------------------------


SLOW = {"lines": sse(*[delta("word ")] * 200), "gap": 0.1}


def _until(condition, seconds=5.0):
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline
        time.sleep(0.02)


def test_closing_the_request_closes_the_model_call(model):
    passed()
    model.responses.append(SLOW)
    with serve() as port, httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=10) as http:
        conversation = new(http)
        with http.stream("POST", f"/api/chat/conversations/{conversation}/messages", json={"text": "hi"}) as response:
            lines = response.iter_lines()  # kept: letting go of it closes the response
            for line in lines:
                if line.startswith("data:"):
                    break
            # While it runs, a second question here is refused.
            assert turn._running, "the turn ended early"
            busy = http.post(f"/api/chat/conversations/{conversation}/messages", json={"text": "again"})
            assert busy.status_code == 409 and "still answering" in busy.json()["detail"]
        closed = time.monotonic()
        assert model.broken.wait(5), "the model call was not closed"
        assert time.monotonic() - closed < 5
        _until(lambda: len(saved("SELECT * FROM chat_messages")) == 2)
        ((text, stopped),) = saved("SELECT text, stopped FROM chat_messages WHERE role = 'assistant'")
        assert text.startswith("word") and stopped == "This answer was stopped before it was finished."
        model.responses.append(answer("Here."))
        assert events(http.post(f"/api/chat/conversations/{conversation}/messages",
                                json={"text": "once more"}).text)[-1][0] == "done"


def test_a_line_is_sent_while_the_model_thinks(model, client, monkeypatch):
    from finance_copilot.api.routes import chat

    passed()
    monkeypatch.setattr(chat, "_KEEP_ALIVE_S", 0.1)
    model.responses.append({"delay": 0.5, **answer("ok")})
    conversation = new(client)
    response = client.post(f"/api/chat/conversations/{conversation}/messages", json={"text": "hi"})
    assert ": keep-alive\n\n" in response.text


@pytest.mark.parametrize("how", ["restore", "delete"])
def test_a_turn_under_way_writes_nothing_into_a_restored_ledger(model, client, how):
    passed()
    conversation = new(client)
    backup = client.get("/api/data/backup").content
    model.responses.append({"delay": 1.5, **answer("late")})
    told: list = []
    thread = threading.Thread(target=lambda: told.extend(ask(client, conversation)))
    thread.start()
    _until(lambda: model.requests)
    if how == "restore":
        done = client.post("/api/data/restore", files={"file": ("b.db", backup)})
    else:
        done = client.post("/api/data/delete-all", json={})
    assert done.status_code == 200, done.text
    thread.join(10)
    assert not thread.is_alive()
    assert told[-1] == ("error", {"message": turn.STOPPED["replaced"], "can_retry": True})
    assert saved("SELECT * FROM chat_messages") == []
    assert len(saved("SELECT * FROM chat_conversations")) == (1 if how == "restore" else 0)


def test_deleting_one_and_all(model, client):
    first, second = new(client), new(client)
    assert client.delete(f"/api/chat/conversations/{first}").json() == {"deleted": 1}
    assert client.get(f"/api/chat/conversations/{first}").status_code == 404
    assert client.delete("/api/chat/conversations").json() == {"deleted": 1}
    assert client.get("/api/chat/conversations").json() == [] and second


def test_with_saving_off_nothing_reaches_the_disk(model, client):
    passed()
    kept = new(client)
    model.responses.append(answer("Saved answer."))
    ask(client, kept, "a saved question")
    before = saved("SELECT * FROM chat_conversations"), saved("SELECT * FROM chat_messages")

    assert client.put("/api/chat/settings", json={"save": False}).json()["save"] is False
    private = new(client)
    model.responses += [answer("secret answer"), answer("another secret")]
    assert ask(client, private, "a private question")[-1][0] == "done"
    assert ask(client, kept, "a private follow-up")[-1][0] == "done"
    assert (saved("SELECT * FROM chat_conversations"), saved("SELECT * FROM chat_messages")) == before
    assert {c["id"] for c in client.get("/api/chat/conversations").json()} == {kept, private}
    assert len(client.get(f"/api/chat/conversations/{kept}").json()["messages"]) == 4
    client.delete(f"/api/chat/conversations/{kept}")
    assert saved("SELECT * FROM chat_conversations") == []


def test_a_backup_keeps_conversations_and_not_consent(hosted, client):
    hosted.responses.append(answer("ok"))
    ask(client, new(client), "hello")
    backup = client.get("/api/data/backup").content
    assert b"chat_consent" not in backup
    conn = get_connection()  # as on another computer, where nothing was agreed
    conn.execute("DELETE FROM app_settings WHERE key = 'chat_consent'")
    conn.commit()
    conn.close()
    assert client.post("/api/data/restore", files={"file": ("b.db", backup)}).status_code == 200
    assert len(client.get("/api/chat/conversations").json()) == 1
    assert saved("SELECT * FROM app_settings WHERE key = 'chat_consent'") == []


def test_a_restore_point_brings_back_the_conversations_it_held(model, client):
    passed()
    model.responses += [answer("first"), answer("second")]
    kept = new(client)
    ask(client, kept, "asked before the point")
    conn = get_connection()
    point = create_restore_point(conn, reason="test", label="Before a test")
    conn.close()
    client.delete(f"/api/chat/conversations/{kept}")
    ask(client, new(client), "asked after the point")
    assert client.post(f"/api/data/restore-points/{point['id']}/restore").status_code == 200
    assert [c["id"] for c in client.get("/api/chat/conversations").json()] == [kept]
    said = client.get(f"/api/chat/conversations/{kept}").json()["messages"]
    assert [m["text"] for m in said] == ["asked before the point", "first"]


# --- history -----------------------------------------------------------------------------


def _turn(n: int) -> list[Message]:
    result = compact_json({"facts": {"count": n}, "rows": [{"name": "x"}]})
    return [Message("user", f"question {n}"),
            Message("assistant", "", (ToolCall(f"c{n}", "search_payments", {}),)),
            Message("tool", result, tool_call_id=f"c{n}", tool_name="search_payments"),
            Message("assistant", f"answer {n}")]


def test_results_of_older_turns_are_sent_as_their_facts():
    sent = turn.history("system", [_turn(n) for n in range(5)], "q")
    results = [m for m in sent if m.role == "tool"]
    assert all("rows" in m.content for m in results[-2:]) and not any("rows" in m.content for m in results[:-2])
    assert sent[0].content == "system" and sent[-1].content == "q"


def test_the_built_in_model_answers_one_question_at_a_time():
    class Local:
        provider = "local"

    first, second = turn.Turn("a", "q", Local(), False), turn.Turn("b", "q", Local(), False)
    turn._claim(first)
    try:
        with pytest.raises(turn.Busy, match="built-in model"):
            turn._claim(second)
    finally:
        turn._release(first)


def test_a_conversation_begun_here_and_continued_elsewhere_sends_no_amount(model, client, monkeypatch):
    passed()
    conversation = new(client)
    model.responses += [tool_call("search_payments", MARCH), answer("You spent \u20b98,404.")]
    ask(client, conversation)
    monkeypatch.setattr(settings, "llm_model", "m-cloud")
    passed()
    client.put("/api/chat/settings", json={"agree": True})
    model.responses.append(answer("As before."))
    ask(client, conversation, "And now?")
    sent = json.dumps(model.requests[-1][1]["messages"])
    assert "8404" not in sent and "8,404" not in sent and "AMOUNT_" in sent


def older(right: int = 24) -> None:
    """A result kept for the connected model, from the check as it was before."""
    passed(right)
    conn = get_connection()
    conn.execute("UPDATE chat_checks SET suite_version = ?", (SUITE_VERSION - 1,))
    conn.commit()
    conn.close()


@pytest.mark.parametrize("right", [24, 3])
def test_a_result_of_an_older_check_says_the_check_has_changed(model, client, right):
    older(right)
    changed = "The check has changed with this update. Check this model again to use Ask AI."
    status = client.get("/api/chat/status").json()
    # Only a model that passed had Ask AI, so only then is there something to keep open.
    assert (status["state"], status["reason"], status["outdated"]) == ("not_checked", changed, right == 24)
    assert status["check"] is None
    refused = client.post(f"/api/chat/conversations/{new(client)}/messages", json={"text": "Hi"})
    assert (refused.status_code, refused.json()["detail"]) == (409, changed)


def test_nothing_is_out_of_date_without_an_older_result(model, client, monkeypatch):
    status = client.get("/api/chat/status").json()
    assert (status["reason"], status["outdated"]) == ("This model has not been checked yet.", False)
    older()
    monkeypatch.setattr(settings, "llm_model", "another")  # its result is not this model's
    assert client.get("/api/chat/status").json()["outdated"] is False
    monkeypatch.setattr(settings, "llm_model", "m")
    passed()  # checked again
    status = client.get("/api/chat/status").json()
    assert (status["state"], status["outdated"]) == ("ready", False)
