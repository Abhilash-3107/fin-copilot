"""Changes from chat: a turn ends at the request, the person decides, and it goes on.

Nothing may reach the ledger without `decide` or a permission the person gave; every test
here that could tell, asks the ledger's own rows.
"""
from __future__ import annotations

import json
import re
import threading

import pytest
from chat_helpers import ScriptedProvider, asks, call, says
from test_chat_routes import client, events, model, new, passed, saved  # noqa: F401

from finance_copilot.api.routes import chat as routes
from finance_copilot.chat import tools, turn
from finance_copilot.config import settings
from finance_copilot.db.connection import get_connection

LEDGER = ("transactions", "annotations", "transaction_links", "transaction_groups", "transaction_group_members",
          "user_rules", "categories", "payee_names", "people")


def rows() -> dict:
    return {table: saved(f"SELECT * FROM {table} ORDER BY rowid") for table in LEDGER}


def payments(count: int = 3) -> list[str]:
    """That many debits, each made a payee of its own."""
    conn = get_connection()
    found = [r[0] for r in conn.execute(
        "SELECT id FROM transactions WHERE debit_credit = 'debit' ORDER BY txn_date, id LIMIT ?", (count,))]
    for n, tid in enumerate(found):
        conn.execute("UPDATE transactions SET counterparty_key = ?, user_note = NULL WHERE id = ?",
                     (f"PAYEE {'ABCDEFGH'[n]}", tid))
    conn.commit()
    conn.close()
    return found


def note(tid: str) -> str | None:
    return saved(f"SELECT user_note FROM transactions WHERE id = '{tid}'")[0][0]


def category(tid: str) -> str | None:
    found = saved(f"SELECT category FROM annotations WHERE transaction_id = '{tid}'")
    return found[0][0] if found else None


@pytest.fixture
def script(client, monkeypatch):  # noqa: F811
    """A scripted model, ready, on this computer."""
    passed()
    provider = ScriptedProvider()
    monkeypatch.setattr(routes, "current_provider", lambda: provider)
    return provider


@pytest.fixture
def hosted(model, client, monkeypatch):  # noqa: F811
    """A scripted model somewhere else, agreed to."""
    monkeypatch.setattr(settings, "llm_base_url", "https://api.example.com/v1")
    passed(hosted_model=True)
    assert client.put("/api/chat/settings", json={"agree": True}).status_code == 200
    provider = ScriptedProvider()
    provider.hosted, provider._url = True, "https://api.example.com/v1"
    monkeypatch.setattr(routes, "current_provider", lambda: provider)
    return provider


def send(client, conversation, **body):  # noqa: F811
    return client.post(f"/api/chat/conversations/{conversation}/messages", json=body)


def told(client, conversation, **body) -> dict:  # noqa: F811
    """The finished message of a turn."""
    response = send(client, conversation, **body)
    assert response.status_code == 200, response.text
    name, data = events(response.text)[-1]
    assert name == "done", (name, data)
    return data["message"]


def the_change(message: dict) -> str:
    (block,) = message["blocks"]
    assert block["kind"] == "change"
    return block["id"]


def decide(client, change, approve=True, **body):  # noqa: F811
    return client.post(f"/api/changes/{change}/decide", json={"approve": approve, **body})


def waiting(client) -> list[str]:  # noqa: F811
    return [c["id"] for c in client.get("/api/changes/waiting").json()]


def results(messages) -> list[dict]:
    return [json.loads(m.content) for m in messages if m.role == "tool"]


def moves(*ids, name="Shopping"):
    return call("set_category", {"category": name, "transaction_ids": list(ids)})


def notes(tid, text="rent", id="c1"):
    return call("add_note", {"transaction_id": tid, "note": text}, id=id)


# --- asking and deciding -------------------------------------------------------------------


def test_a_change_waits_and_the_turn_ends_without_asking_again(client, script):  # noqa: F811
    one, two, _ = payments()
    before = rows()
    conversation = new(client)
    script.steps = [asks(moves(one, two))]
    response = send(client, conversation, text="Move those to Shopping")
    message = events(response.text)[-1][1]["message"]
    change = the_change(message)
    assert message["blocks"] == [{"kind": "change", "id": change, "at_once": False}]
    assert (message["text"], message["stopped"]) == ("", None)
    assert [s["label"] for s in message["steps"]] == ["Prepared a change"]
    assert rows() == before and waiting(client) == [change] and not script.steps
    assert client.get(f"/api/chat/conversations/{conversation}").json()["running"] is False


def test_an_approved_change_is_gone_on_from_with_no_new_question(client, script):  # noqa: F811
    one, two, _ = payments()
    conversation = new(client)
    script.steps = [asks(moves(one, two)), says("Both are in Shopping now.")]
    change = the_change(told(client, conversation, text="Move those to Shopping"))
    assert decide(client, change).status_code == 200
    assert (category(one), category(two)) == ("Shopping", "Shopping")
    message = told(client, conversation, after=change)
    assert message["text"].strip() == "Both are in Shopping now." and message["blocks"] == []
    sent = script.seen[1]
    assert [m.role for m in sent] == ["system", "user", "assistant", "tool"]
    assert results(sent)[0]["status"] == "approved" and results(sent)[0]["change_id"] == change
    assert [r[0] for r in saved("SELECT role FROM chat_messages ORDER BY rowid")] == [
        "user", "assistant", "assistant"]
    # Only once: what follows the change is now the answer.
    assert send(client, conversation, after=change).status_code == 409


def test_the_model_is_told_what_was_unticked(client, script):  # noqa: F811
    one, two, _ = payments()
    was = category(two)
    conversation = new(client)
    script.steps = [asks(moves(one, two)), says("Done.")]
    change = the_change(told(client, conversation, text="Move those"))
    assert decide(client, change, without=[two]).status_code == 200
    assert (category(one), category(two)) == ("Shopping", was)
    told(client, conversation, after=change)
    (result,) = results(script.seen[1])
    assert result["status"] == "approved"
    assert [r["transaction_id"] for r in result["left_out"]] == [two] and result["left_out"][0]["name"]


def test_a_decline_sends_nothing_and_a_later_question_knows(client, script):  # noqa: F811
    one, *_ = payments()
    before = rows()
    conversation = new(client)
    script.steps = [asks(moves(one)), says("All right.")]
    change = the_change(told(client, conversation, text="Move it"))
    assert decide(client, change, approve=False).status_code == 200
    assert send(client, conversation, after=change).status_code == 409
    assert len(script.seen) == 1 and rows() == before
    told(client, conversation, text="Put it under Travel instead")
    assert results(script.seen[1])[0]["status"] == "declined"
    assert rows() == before


def test_an_undone_change_is_told_as_undone(client, script):  # noqa: F811
    one, *_ = payments()
    before = category(one)
    conversation = new(client)
    script.steps = [asks(moves(one)), says("Done."), says("It is back.")]
    change = the_change(told(client, conversation, text="Move it"))
    decide(client, change)
    told(client, conversation, after=change)
    assert client.post(f"/api/changes/{change}/undo").status_code == 200
    assert category(one) == before
    told(client, conversation, text="Where is it now?")
    assert results(script.seen[2])[0]["status"] == "undone"


def test_a_question_while_it_waits_says_that_it_waits(client, script):  # noqa: F811
    one, *_ = payments()
    before = rows()
    conversation = new(client)
    script.steps = [asks(moves(one)), says("It still waits.")]
    change = the_change(told(client, conversation, text="Move it"))
    told(client, conversation, text="Is it done?")
    assert results(script.seen[1])[0]["status"] == "waiting"
    assert rows() == before
    decide(client, change)
    # Something was said since: it is no longer the last thing here.
    assert send(client, conversation, after=change).status_code == 409


def test_one_change_at_a_time(client, script):  # noqa: F811
    one, two, _ = payments()
    before = rows()
    conversation = new(client)
    script.steps = [asks(moves(one), notes(two, id="c2"), call("list_rules", id="c3")), says("Done.")]
    change = the_change(told(client, conversation, text="Both please"))
    assert waiting(client) == [change] and rows() == before
    decide(client, change)
    told(client, conversation, after=change)
    _, second, third = results(script.seen[1])
    assert "one change at a time" in second["error"] and "one change at a time" in third["error"]
    assert note(two) is None


def test_a_task_of_two_changes_takes_two_approvals(client, script):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)

    def add(messages, deadline):
        group = results(messages)[-1]["result"]["group_id"]
        return asks(call("add_to_group", {"group_id": group, "transaction_id": one}, id="c2"))

    script.steps = [asks(call("create_group", {"name": "Goa"})), add, says("Both done.")]
    first = the_change(told(client, conversation, text="Make a group for Goa and add the first one"))
    assert saved("SELECT * FROM transaction_groups WHERE name = 'Goa'") == []
    decide(client, first)
    second = the_change(told(client, conversation, after=first))
    assert second != first and saved("SELECT * FROM transaction_group_members WHERE transaction_id = '" + one + "'") == []
    decide(client, second)
    assert told(client, conversation, after=second)["text"].strip() == "Both done."
    assert len(saved("SELECT * FROM transaction_group_members WHERE transaction_id = '" + one + "'")) == 1


# --- permissions ---------------------------------------------------------------------------


def test_allowed_in_this_conversation_is_for_that_payee_and_conversation_only(client, script):  # noqa: F811
    one, two, _ = payments()
    conversation, other = new(client), new(client)
    script.steps = [asks(notes(one, "first")), says("Ok."), asks(notes(one, "second")), says("Written."),
                    asks(notes(two, "third")), asks(notes(one, "fourth"))]
    change = the_change(told(client, conversation, text="Note it"))
    assert decide(client, change, remember="conversation").status_code == 200
    told(client, conversation, after=change)

    message = told(client, conversation, text="Change the note")
    at_once = the_change(message)
    assert message["blocks"][0]["at_once"] is True and message["text"].strip() == "Written."
    assert note(one) == "second" and waiting(client) == []
    (result,) = results(script.seen[3])[-1:]
    assert result["status"] == "applied" and "always" not in result["message"]
    assert send(client, conversation, after=at_once).status_code == 409

    second = the_change(told(client, conversation, text="Note the other"))
    assert note(two) is None and waiting(client) == [second]
    third = the_change(told(client, other, text="Note it here"))
    assert note(one) == "second" and set(waiting(client)) == {second, third}


def test_deleting_the_conversation_takes_its_permission_and_declines_what_waits(client, script):  # noqa: F811
    one, two, three = payments()
    keep, gone = new(client), new(client)
    script.steps = [asks(notes(one)), asks(notes(two)), asks(notes(three))]
    first = the_change(told(client, gone, text="Note it"))
    decide(client, first, remember="conversation")
    waits = the_change(told(client, gone, text="Another"))
    kept = the_change(told(client, keep, text="And here"))
    assert len(client.get("/api/assistant/permissions").json()) == 1
    before = rows()
    assert client.delete(f"/api/chat/conversations/{gone}").status_code == 200
    assert client.get("/api/assistant/permissions").json() == []
    assert waiting(client) == [kept] and rows() == before
    assert decide(client, waits).status_code == 409
    assert client.delete("/api/chat/conversations").status_code == 200
    assert waiting(client) == [] and rows() == before


def test_a_permission_for_good_stays_when_the_conversation_goes(client, script):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one))]
    decide(client, the_change(told(client, conversation, text="Note it")), remember="always")
    client.delete(f"/api/chat/conversations/{conversation}")
    assert len(client.get("/api/assistant/permissions").json()) == 1


def test_a_change_proposed_as_its_conversation_is_deleted_does_not_wait(client, script):  # noqa: F811
    one, *_ = payments()
    before = rows()
    conversation = new(client)

    def propose_late(messages, deadline):
        found = get_connection()
        found.execute("DELETE FROM chat_conversations")
        found.commit()
        found.close()
        return asks(notes(one))

    script.steps = [propose_late]
    send(client, conversation, text="Note it")
    assert waiting(client) == [] and rows() == before


# --- going on only from the last change -----------------------------------------------------


def test_after_is_refused_for_anything_but_the_last_applied_change_here(client, script):  # noqa: F811
    one, two, three = payments()
    conversation, other = new(client), new(client)
    script.steps = [asks(notes(one)), asks(notes(two)), asks(notes(three)), says("Ok."), says("Ok.")]
    first = the_change(told(client, conversation, text="Note one"))
    foreign = the_change(told(client, other, text="Note two"))
    before = rows()
    assert send(client, conversation, after=first).status_code == 409      # still waiting
    assert send(client, conversation, after="nope").status_code == 409
    decide(client, foreign)
    assert send(client, conversation, after=foreign).status_code == 409    # another conversation's
    assert send(client, new(client), after=first).status_code == 409
    decide(client, first, approve=False)
    assert send(client, conversation, after=first).status_code == 409      # declined
    second = the_change(told(client, conversation, text="Note three"))
    decide(client, second)
    told(client, conversation, after=second)
    assert send(client, conversation, after=first).status_code == 409      # an old one
    assert len(script.seen) == 4
    assert rows() != before and note(one) is None


def test_a_question_a_retry_and_after_are_one_or_the_other(client, script):  # noqa: F811
    conversation = new(client)
    for body in ({}, {"text": "a", "after": "b"}, {"retry": True, "after": "b"}, {"after": ""}):
        assert send(client, conversation, **body).status_code == 422


def test_a_change_decided_elsewhere_can_still_be_gone_on_from(client, script):  # noqa: F811
    """By the card, or in another tab: the same route, and no conversation said."""
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one)), says("Written.")]
    change = the_change(told(client, conversation, text="Note it"))
    decide(client, change)
    assert decide(client, change).status_code == 409
    told(client, conversation, after=change)
    assert results(script.seen[1])[0]["status"] == "approved"


def test_a_restore_between_asking_and_approving(client, script):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [says("Nothing yet."), asks(notes(one)), says("It was not made.")]
    told(client, conversation, text="Hello")
    from finance_copilot.db.restore_points import create_restore_point

    conn = get_connection()
    point = create_restore_point(conn, reason="heavy", label="before")
    conn.close()
    change = the_change(told(client, conversation, text="Note it"))
    assert client.post(f"/api/data/restore-points/{point['id']}/restore").status_code == 200
    before = rows()
    assert decide(client, change).status_code in (404, 409)
    assert send(client, conversation, after=change).status_code in (404, 409)
    assert rows() == before and note(one) is None


def test_a_record_no_longer_there_is_not_taken_as_made(client, script):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one)), says("I see.")]
    change = the_change(told(client, conversation, text="Note it"))
    conn = get_connection()
    conn.execute("DELETE FROM change_sets WHERE id = ?", (change,))
    conn.commit()
    conn.close()
    assert send(client, conversation, after=change).status_code == 409
    told(client, conversation, text="Did it happen?")
    assert results(script.seen[1])[0]["status"] == "gone"
    assert note(one) is None


# --- only answers ---------------------------------------------------------------------------


def test_only_answers_offers_the_reads_and_refuses_a_change_anyway(client, script):  # noqa: F811
    one, *_ = payments()
    before = rows()
    conversation = new(client, mode="answer")
    offered = []
    script.complete = _noting(script.complete, offered)
    script.steps = [asks(notes(one)), says("Switch to Asks before changes.")]
    message = told(client, conversation, text="Note it")
    assert message["blocks"] == [] and message["steps"] == []
    assert offered[0] == list(tools.NAMES[:14]) and waiting(client) == [] and rows() == before
    assert "no tool called" in results(script.seen[1])[0]["error"]
    assert '"Asks before changes"' in script.seen[0][0].content

    client.patch(f"/api/chat/conversations/{conversation}", json={"mode": "ask"})
    script.steps = [says("Fine.")]
    told(client, conversation, text="Now?")
    assert offered[-1] == list(tools.NAMES) and '"Asks before changes"' not in script.seen[-1][0].content


def _noting(complete, offered):
    def wrapped(messages, given, *, deadline):
        offered.append([t.name for t in given])
        return complete(messages, given, deadline=deadline)
    return wrapped


# --- running, retry -------------------------------------------------------------------------


def test_the_conversation_says_whether_a_turn_is_running(client, script):  # noqa: F811
    conversation = new(client)
    release, started, seen = threading.Event(), threading.Event(), []

    def slow(messages, deadline):
        seen.append(turn.running(conversation))
        started.set()
        release.wait(5)
        return says("Done.")

    script.steps = [slow]
    sender = threading.Thread(target=lambda: send(client, conversation, text="hi"))
    sender.start()
    assert started.wait(5) and seen == [True]
    assert client.get(f"/api/chat/conversations/{conversation}").json()["running"] is True
    release.set()
    sender.join()
    assert client.get(f"/api/chat/conversations/{conversation}").json()["running"] is False


def test_try_again_after_an_approval_goes_on_and_asks_for_nothing_twice(client, script):  # noqa: F811
    from finance_copilot.pipeline.llm import LLMUnavailableError

    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one)), LLMUnavailableError("down"), says("Written.")]
    change = the_change(told(client, conversation, text="Note it"))
    decide(client, change)
    assert events(send(client, conversation, after=change).text)[-1][0] == "error"
    message = told(client, conversation, retry=True)
    assert message["text"].strip() == "Written."
    assert results(script.seen[-1])[0]["status"] == "approved" and script.seen[-1][-1].role == "tool"
    found = client.get(f"/api/chat/conversations/{conversation}").json()["messages"]
    assert [m["role"] for m in found] == ["user", "assistant", "assistant"]
    assert found[1]["blocks"][0]["id"] == change and waiting(client) == []


def test_try_again_keeps_a_change_made_at_once(client, script):  # noqa: F811
    from finance_copilot.pipeline.llm import LLMUnavailableError

    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one, "a")), asks(notes(one, "b")), LLMUnavailableError("down"), says("Written.")]
    decide(client, the_change(told(client, conversation, text="Note it")), remember="always")
    assert events(send(client, conversation, text="Again").text)[-1][0] == "error"
    assert note(one) == "b"
    told(client, conversation, retry=True)
    found = client.get(f"/api/chat/conversations/{conversation}").json()["messages"]
    assert [m["role"] for m in found] == ["user", "assistant", "user", "assistant", "assistant"]
    assert found[3]["blocks"][0]["at_once"] is True
    assert script.seen[-1][-1].role == "tool"


# --- what the model is told -----------------------------------------------------------------


def test_a_long_list_says_that_the_filter_reaches_all(client, script, monkeypatch):  # noqa: F811
    monkeypatch.setattr(tools, "MAX_ROWS_GIVEN", 2)
    search = call("search_payments", {"filter": {"categories": ["Food & Dining"]}})
    script.steps = [asks(search), says("Ok."), asks(search), says("Ok.")]
    told(client, new(client), text="Food?")
    (result,) = results(script.seen[1])
    assert result["more"] and result["note"] == (
        "The same filter in set_category reaches all of them; ids reach only those shown.")
    told(client, new(client, mode="answer"), text="Food?")
    assert "note" not in results(script.seen[3])[0]


def test_a_hosted_model_is_told_no_amount_in_an_outcome(client, hosted):  # noqa: F811
    one, two, _ = payments()
    conn = get_connection()
    conn.execute("UPDATE transactions SET amount = 45231.0 WHERE id IN (?, ?)", (one, two))
    conn.execute("UPDATE annotations SET merchant = 'Flat 77812' WHERE transaction_id = ?", (two,))
    conn.commit()
    conn.close()
    conversation = new(client)
    hosted.steps = [asks(call("create_group", {"name": "Trip 66123"})), says("Made."),
                    asks(moves(one, two)), says("Done.")]
    group = the_change(told(client, conversation, text="Make a group"))
    decide(client, group)
    told(client, conversation, after=group)
    change = the_change(told(client, conversation, text="Move those"))
    assert decide(client, change, without=[two]).status_code == 200
    told(client, conversation, after=change)
    sent = " ".join(m.content for request in hosted.seen for m in request if m.role == "tool")
    assert "77812" not in sent and "66123" not in sent and "45231" not in sent
    last = results(hosted.seen[-1])[-1]
    assert last["status"] == "approved" and last["change_id"] == change
    assert last["left_out"][0]["transaction_id"] == two
    assert re.fullmatch(r"Flat AMOUNT_\d+", last["left_out"][0]["name"])
