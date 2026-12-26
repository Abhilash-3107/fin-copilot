"""What the review of the chat routes asked for: restores, a locked ledger, a model that
moved, asking again, and what stays on this computer."""
from __future__ import annotations

import json
import logging
import threading
import time
from pathlib import Path

import pytest
from test_chat_routes import (  # noqa: F401
    MARCH,
    SLOW,
    _until,
    answer,
    ask,
    client,
    events,
    hosted,
    model,
    new,
    passed,
    saved,
    tool_call,
)

from finance_copilot.chat import check, store, turn
from finance_copilot.chat.cancel import current
from finance_copilot.chat.suite import RunResult
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection
from finance_copilot.pipeline.llm import LLMTimeout

# ruff: noqa: F811


def post(client, conversation, body):
    return client.post(f"/api/chat/conversations/{conversation}/messages", json=body)


def test_hiding_and_saving_stay_with_this_computer(hosted, client):
    client.put("/api/chat/settings", json={"hide_amounts": False, "save": False, "only_answers": False})
    backup = client.get("/api/data/backup").content
    assert b"chat_hide_amounts" not in backup and b"chat_save" not in backup and b"chat_only_answers" not in backup
    client.put("/api/chat/settings", json={"hide_amounts": True, "save": True, "only_answers": True})
    assert client.post("/api/data/restore", files={"file": ("b.db", backup)}).status_code == 200
    assert dict(saved("SELECT key, value FROM app_settings WHERE key LIKE 'chat%'")) == {
        "chat_consent": '["ollama.com"]', "chat_hide_amounts": "true", "chat_only_answers": "true",
        "chat_save": "true"}


def test_a_question_is_asked_again_in_place_of_a_failed_answer(model, client):
    passed()
    conversation = new(client)
    model.responses += [answer("First."), {"status": 401, "body": {}}]
    ask(client, conversation, "one")
    ask(client, conversation, "two")
    model.responses.append(answer("Second."))
    told = events(post(client, conversation, {"retry": True}).text)
    assert told[-1][0] == "done"
    messages = client.get(f"/api/chat/conversations/{conversation}").json()["messages"]
    assert [(m["role"], m["text"]) for m in messages] == [
        ("user", "one"), ("assistant", "First."), ("user", "two"), ("assistant", "Second.")]
    assert [m["content"] for m in model.requests[-1][1]["messages"][1:]] == ["one", "First.", "two"]
    refused = post(client, conversation, {"retry": True})
    assert (refused.status_code, refused.json()["detail"]) == (409, "That answer is complete.")


def test_one_of_text_and_retry(model, client):
    passed()
    conversation = new(client)
    for body in ({}, {"text": "a", "retry": True}, {"retry": False}):
        assert post(client, conversation, body).status_code == 422, body
    assert post(client, conversation, {"retry": True}).status_code == 409


def test_after_a_provider_error_no_two_questions_in_a_row_are_sent(model, client):
    passed()
    conversation = new(client)
    model.responses += [{"status": 401, "body": {}}, answer("ok")]
    ask(client, conversation, "one")
    ask(client, conversation, "two")
    assert [m["role"] for m in model.requests[-1][1]["messages"]] == ["system", "user"]


def test_a_question_right_after_a_stop_waits_for_the_stopped_turn(model, client):
    passed()
    conversation = new(client)
    model.responses += [SLOW, answer("Here.")]
    conn = get_connection()
    from finance_copilot.chat.providers import current_provider

    first = turn.begin(conn, conversation, "slow one", current_provider(), save=True, hide=False)
    _until(lambda: model.requests)
    threading.Timer(0.1, first.cancel.set).start()
    second = post(client, conversation, {"text": "next"})
    assert second.status_code == 200 and events(second.text)[-1][0] == "done"
    conn.close()
    (row,) = saved("SELECT stopped FROM chat_messages WHERE stopped IS NOT NULL")
    assert row[0] == "This answer was stopped before it was finished."


def test_a_ledger_locked_for_a_while_loses_no_answer(model, client):
    passed()
    conversation = new(client)
    model.responses.append({"delay": 0.5, **answer("a long wait")})
    told: list = []
    thread = threading.Thread(target=lambda: told.extend(ask(client, conversation)))
    thread.start()
    _until(lambda: model.requests)
    other = get_connection()
    other.execute("BEGIN IMMEDIATE")
    time.sleep(6)
    other.rollback()
    other.close()
    thread.join(15)
    assert told[-1][0] == "done" and saved("SELECT text FROM chat_messages WHERE role = 'assistant'") == [
        ("a long wait",)]


def test_a_question_while_the_ledger_is_locked_is_refused(model, client):
    passed()
    conversation = new(client)
    other = get_connection()
    other.execute("BEGIN IMMEDIATE")
    try:
        refused = post(client, conversation, {"text": "hi"})
    finally:
        other.rollback()
        other.close()
    assert refused.status_code == 409 and refused.json()["detail"]
    assert model.requests == [] and not turn._running


def test_the_providers_error_text_is_not_logged(model, client, caplog):
    passed()
    conversation = new(client)
    model.responses.append({"status": 400, "body": {"error": {"message": "bad: 'Meera hospital bill'"}}})
    with caplog.at_level(logging.DEBUG, logger="finance_copilot"):
        ask(client, conversation)
    assert "Meera" not in caplog.text and "400" in caplog.text


def test_a_local_name_that_now_runs_elsewhere_is_checked_again(model, client, monkeypatch):
    for key, value in (("llm_provider", "ollama"), ("ollama_url", model.url), ("ollama_model", "mine")):
        monkeypatch.setattr(settings, key, value)
    passed()
    conversation = new(client)
    model.responses.append({"body": {"capabilities": ["tools"], "remote_host": "https://ollama.com"}})
    refused = post(client, conversation, {"text": "SECRET"})
    assert (refused.status_code, refused.json()["detail"]) == (409, "This model now runs elsewhere. Check it again.")
    status = client.get("/api/chat/status").json()
    assert status["state"] == "not_checked" and status["reason"] == "This model now runs elsewhere. Check it again."
    assert "SECRET" not in json.dumps([r[1] for r in model.requests])


def test_consent_is_compared_with_the_host_the_question_goes_to(hosted, client, monkeypatch):
    """The address changes between the status being read and the provider being made."""
    from finance_copilot.api.routes import chat
    from finance_copilot.chat.providers.openai import OpenAIProvider

    class Elsewhere(OpenAIProvider):
        def __init__(self):
            super().__init__()
            self._url = "https://other.example.com/v1"

    monkeypatch.setattr(chat, "current_provider", Elsewhere)
    refused = post(client, new(client), {"text": "SECRET"})
    assert refused.status_code == 409 and "other.example.com" in refused.json()["detail"]
    assert hosted.requests == []


def test_saving_turned_off_during_an_answer_keeps_it_off_disk(model, client):
    passed()
    conversation = new(client)
    model.responses.append({"delay": 0.8, **answer("late SECRET")})
    thread = threading.Thread(target=lambda: ask(client, conversation))
    thread.start()
    _until(lambda: model.requests)
    client.put("/api/chat/settings", json={"save": False})
    thread.join(10)
    assert saved("SELECT role FROM chat_messages") == [("user",)]
    assert len(client.get(f"/api/chat/conversations/{conversation}").json()["messages"]) == 2


@pytest.mark.parametrize("which", ["one", "all"])
def test_a_deleted_conversation_leaves_no_words_in_the_files(model, client, which):
    passed()
    conversation = new(client)
    model.responses.append(answer("ANSWERWORDS"))
    ask(client, conversation, "QUESTIONWORDS")
    client.delete("/api/chat/conversations" + (f"/{conversation}" if which == "one" else ""))
    folder = Path(settings.db_path).parent
    for path in folder.rglob("*"):
        if path.is_file():
            content = path.read_bytes()
            assert b"QUESTIONWORDS" not in content and b"ANSWERWORDS" not in content, path.name


def test_a_bare_figure_after_a_word_for_money_is_marked_when_no_result_holds_it(model, client):
    passed()
    model.responses.append(answer("You spent 9999 on food. Total: 9999. That is 3 of 14."))
    message = ask(client, new(client))[-1][1]["message"]
    assert [(f["end"] - f["start"], f["found"]) for f in message["figures"]] == [(4, False), (4, False)]


@pytest.mark.parametrize("category, note", [("Food & Dining", "before refunds"), (None, None)])
def test_a_total_that_has_refunds_among_it_says_so(model, client, category, note):
    passed()
    wanted = {"filter": {"period": {"month": "2026-03"}, **({"categories": [category]} if category else
                                                            {"direction": "out"})}}
    model.responses += [tool_call("search_payments", wanted), answer("ok")]
    (block,) = ask(client, new(client))[-1][1]["message"]["blocks"]
    assert block["total_note"] == note


class Slow:
    """A model that never answers in time."""

    model, context_tokens = "m", None

    def __init__(self, provider, hosted):
        self.provider, self.hosted = provider, hosted

    def complete(self, messages, tools, *, deadline):
        raise LLMTimeout("no answer within the time limit")
        yield


def _checked(client):
    client.post("/api/chat/check")
    _until(lambda: client.get("/api/chat/status").json()["state"] != "checking", 30)
    return client.get("/api/chat/status").json()


def test_a_hosted_model_that_is_too_slow_keeps_its_earlier_result(model, client, monkeypatch):
    passed()
    monkeypatch.setattr(check, "current_provider", lambda: Slow("openai", True))
    status = _checked(client)
    assert status["state"] == "ready" and status["check"]["right"] == 24
    assert status["reason"].startswith("The check could not finish: ")


def test_a_model_here_that_is_too_slow_fails_and_is_told_so(model, client, monkeypatch):
    monkeypatch.setattr(check, "current_provider", lambda: Slow("openai", False))
    status = _checked(client)
    assert status["state"] == "not_passed" and "too slow" in status["check"]["missed"][0]["why"]


def test_the_built_in_model_is_not_checked_while_it_answers_nor_the_reverse(model, client, monkeypatch):
    class Local:
        provider = "local"

    here = check.Connected("local", "", "q", False)
    monkeypatch.setattr(check, "connected", lambda: here)
    monkeypatch.setattr(check, "current_provider", lambda: Slow("local", False))
    answering = turn.Turn("a", "q", Local(), False)
    turn._claim(answering)
    try:
        refused = client.post("/api/chat/check")
        assert refused.status_code == 409 and "answering" in refused.json()["detail"]
    finally:
        turn._release(answering)
    monkeypatch.setattr(check, "_job", check._Job(here, check.Cancel()))
    with pytest.raises(turn.Busy, match="checked"):
        turn._claim(turn.Turn("b", "q", Local(), False))


def test_quitting_stops_a_check_and_the_turns(model, client, monkeypatch):
    seen: list = []

    def run_suite(provider, on_progress, **options):
        seen.append(options["stop"])
        options["stop"].event.wait(30)
        return check.SuiteResult(4, "openai", "m", False, False, "scored", 60, 180,
                                 [RunResult(1, "t", 1, "q", error="not asked, stopped")])

    from fastapi.testclient import TestClient

    from finance_copilot.main import app

    monkeypatch.setattr(check, "current_provider", lambda: Slow("openai", False))
    monkeypatch.setattr(check, "run_suite", run_suite)
    with TestClient(app, base_url="http://localhost:8000") as running:
        assert running.post("/api/chat/check", headers={"Origin": "http://localhost:8000"}).status_code == 202
        _until(lambda: seen)
        assert current() is None
    assert seen[0].event.is_set()


@pytest.mark.parametrize("which", ["one", "all"])
def test_deleting_while_the_ledger_is_locked_is_refused_and_deletes_nothing(model, client, which):
    passed()
    saved_one = new(client)
    client.put("/api/chat/settings", json={"save": False})
    in_memory = new(client)
    client.put("/api/chat/settings", json={"save": True})
    path = "/api/chat/conversations" + (f"/{saved_one}" if which == "one" else "")
    other = get_connection()
    other.execute("BEGIN IMMEDIATE")
    try:
        refused = client.delete(path)
    finally:
        other.rollback()
        other.close()
    assert refused.status_code == 409
    assert {c["id"] for c in client.get("/api/chat/conversations").json()} == {saved_one, in_memory}


def test_a_conversation_deleted_while_it_is_copied_to_memory_stays_gone(model, client, monkeypatch):
    """Saving turned off during an answer, then the conversation deleted."""
    passed()
    conversation = new(client)
    real = store.get
    conn = get_connection()

    def get(connection, conversation_id):
        found = real(connection, conversation_id)
        monkeypatch.setattr(store, "get", real)
        deleting = threading.Thread(target=lambda: store.delete(get_connection(), conversation_id))
        deleting.start()
        deleting.join(0.5)
        return found

    monkeypatch.setattr(store, "get", get)
    store.keep_off_disk(conn, conversation)
    time.sleep(0.3)
    assert store.listing(conn) == []
    store.keep_off_disk(conn, conversation)  # nothing left to copy
    assert store.listing(conn) == []


def test_a_hosted_check_ends_after_three_timeouts_in_a_row(model, client, monkeypatch):
    passed()
    asked: list = []

    class Counted(Slow):
        def complete(self, messages, tools, *, deadline):
            asked.append(1)
            yield from super().complete(messages, tools, deadline=deadline)

    monkeypatch.setattr(check, "current_provider", lambda: Counted("openai", True))
    status = _checked(client)
    assert len(asked) <= 3 + check.HOSTED_AT_ONCE
    assert status["state"] == "ready" and status["check"]["right"] == 24
    assert status["reason"] == "The check could not finish: the model did not answer in time"
