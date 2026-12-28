"""Changes from chat: a turn ends at the request, the person decides, and it goes on.

Nothing may reach the ledger without `decide` or a permission the person gave; every test
here that could tell, asks the ledger's own rows.
"""
from __future__ import annotations

import json
import re
import threading

import pytest
from approval_helpers import allowed_before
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


def allow(client, change, conversation=None):  # noqa: F811
    """Approved, and from now on allowed: for good, or in `conversation`."""
    conn = get_connection()
    allowed_before(conn, change, conversation)
    conn.close()
    return decide(client, change)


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
    (block,) = message["blocks"]
    assert (block["id"], block["at_once"]) == (change, False)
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
    # What was sent before stays, and what came of the change is added after it.
    assert [m.role for m in sent] == ["system", "user", "assistant", "tool", "assistant", "tool"]
    assert results(sent)[0]["status"] == "waiting"
    assert results(sent)[-1]["status"] == "approved" and results(sent)[-1]["change_id"] == change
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
    *_, result = results(script.seen[1])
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
    assert results(script.seen[1])[-1]["status"] == "declined"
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
    assert results(script.seen[2])[-1]["status"] == "undone"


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


def changes_of(message: dict) -> list[str]:
    assert all(b["kind"] == "change" for b in message["blocks"])
    return [b["id"] for b in message["blocks"]]


def go_on(client, conversation) -> str | None:  # noqa: F811
    return client.get(f"/api/chat/conversations/{conversation}").json()["go_on"]


def three(client, script, conversation, then="Done."):  # noqa: F811
    one, two, other = payments()
    script.steps = [asks(notes(one, "a"), notes(two, "b", id="c2"), notes(other, "c", id="c3")), says(then)]
    return (one, two, other), changes_of(told(client, conversation, text="Note all three"))


def test_several_changes_in_one_reply_each_wait_and_the_turn_ends_once(client, script):  # noqa: F811
    payments()
    before = rows()
    _, asked_ = three(client, script, new(client))
    assert len(set(asked_)) == 3 and waiting(client) == asked_
    assert rows() == before and len(script.seen) == 1


def test_each_is_decided_on_its_own_and_the_model_is_told_each_outcome(client, script):  # noqa: F811
    conversation = new(client)
    (one, two, other), (first, second, third) = three(client, script, conversation)
    assert decide(client, first).status_code == 200
    assert (note(one), note(two), note(other)) == ("a", None, None)
    assert waiting(client) == [second, third] and go_on(client, conversation) is None
    # Not gone on with while the others wait, whichever is named.
    for change in (first, third):
        refused = send(client, conversation, after=change)
        assert refused.status_code == 409 and "other changes" in refused.json()["detail"]
    decide(client, second, approve=False)
    decide(client, third)
    assert (note(one), note(two), note(other)) == ("a", None, "c")
    # The screens go on from the last change of the answer.
    assert go_on(client, conversation) == third
    assert told(client, conversation, after=third)["text"].strip() == "Done."
    found = results(script.seen[1])
    assert [r["status"] for r in found] == ["waiting"] * 3 + ["approved", "declined", "approved"]
    assert [r["change_id"] for r in found[3:]] == [first, second, third]
    assert send(client, conversation, after=third).status_code == 409


def test_it_goes_on_when_one_was_approved_though_the_last_was_declined(client, script):  # noqa: F811
    conversation = new(client)
    _, (first, second, third) = three(client, script, conversation)
    decide(client, first)
    decide(client, second, approve=False)
    decide(client, third, approve=False)
    assert go_on(client, conversation) == third
    assert told(client, conversation, after=third)["text"].strip() == "Done."


def test_nothing_to_go_on_from_when_every_one_was_declined(client, script):  # noqa: F811
    conversation = new(client)
    _, asked_ = three(client, script, conversation)
    for change in asked_:
        decide(client, change, approve=False)
    assert go_on(client, conversation) is None
    assert send(client, conversation, after=asked_[-1]).status_code == 409


def test_at_most_eight_changes_are_taken_from_one_reply(client, script):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(*(notes(one, f"n{n}", id=f"c{n}") for n in range(10)))]
    assert len(changes_of(told(client, conversation, text="Ten notes"))) == 8
    assert len(waiting(client)) == 8 and note(one) is None


def test_a_change_made_at_once_is_listed_before_those_that_wait(client, script):  # noqa: F811
    one, two, _ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one, "a"))]
    allow(client, the_change(told(client, conversation, text="Note it")))
    script.steps = [asks(notes(two, "b", id="c2"), notes(one, "c", id="c3"))]
    message = told(client, conversation, text="And these")
    assert [b["at_once"] for b in message["blocks"]] == [True, False]
    assert note(one) == "c" and note(two) is None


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


@pytest.mark.parametrize("remember", ["always", "conversation"])
def test_ask_ai_is_given_no_permission(client, script, remember):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one))]
    change = the_change(told(client, conversation, text="Note it"))
    detail = client.get(f"/api/changes/{change}").json()
    assert (detail["can_always"], detail["always_covers"]) == (False, None)
    assert decide(client, change, remember=remember).status_code == 422
    assert waiting(client) == [change] and note(one) is None
    assert client.get("/api/assistant/permissions").json() == []


def test_allowed_in_this_conversation_is_for_that_payee_and_conversation_only(client, script):  # noqa: F811
    one, two, _ = payments()
    conversation, other = new(client), new(client)
    script.steps = [asks(notes(one, "first")), says("Ok."), asks(notes(one, "second")), says("Written."),
                    asks(notes(two, "third")), asks(notes(one, "fourth"))]
    change = the_change(told(client, conversation, text="Note it"))
    assert allow(client, change, conversation).status_code == 200
    told(client, conversation, after=change)

    message = told(client, conversation, text="Change the note")
    at_once = the_change(message)
    assert message["blocks"][0]["at_once"] is True and message["text"].strip() == "Written."
    assert note(one) == "second" and waiting(client) == []
    *_, result = results(script.seen[3])[-1:]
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
    allow(client, first, gone)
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
    allow(client, the_change(told(client, conversation, text="Note it")))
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
    assert results(script.seen[1])[-1]["status"] == "approved"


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
    assert results(script.seen[1])[-1]["status"] == "gone"
    assert note(one) is None


# --- only answers ---------------------------------------------------------------------------


def test_only_answers_keeps_the_tools_and_refuses_a_change(client, script):  # noqa: F811
    one, *_ = payments()
    before = rows()
    conversation = new(client, mode="answer")
    offered = []
    script.complete = _noting(script.complete, offered)
    script.steps = [asks(notes(one)), says("Switch to Asks before changes.")]
    message = told(client, conversation, text="Note it")
    assert message["blocks"] == [] and message["steps"] == []
    assert offered[0] == list(tools.NAMES) and waiting(client) == [] and rows() == before
    assert "Only answers" in results(script.seen[1])[0]["error"]
    assert "Only answers" in script.seen[0][-1].content and "Only answers" not in script.seen[0][0].content

    client.patch(f"/api/chat/conversations/{conversation}", json={"mode": "ask"})
    script.steps = [says("Fine.")]
    told(client, conversation, text="Now?")
    assert offered[-1] == list(tools.NAMES) and script.seen[-1][0] == script.seen[0][0]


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
    assert results(script.seen[-1])[-1]["status"] == "approved" and script.seen[-1][-1].role == "tool"
    found = client.get(f"/api/chat/conversations/{conversation}").json()["messages"]
    assert [m["role"] for m in found] == ["user", "assistant", "assistant"]
    assert found[1]["blocks"][0]["id"] == change and waiting(client) == []


def test_try_again_keeps_a_change_made_at_once(client, script):  # noqa: F811
    from finance_copilot.pipeline.llm import LLMUnavailableError

    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one, "a")), asks(notes(one, "b")), LLMUnavailableError("down"), says("Written.")]
    allow(client, the_change(told(client, conversation, text="Note it")))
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
    *_, result = results(script.seen[1])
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


# --- stopped, or switched, while a change is being prepared ---------------------------------


def around_the_tool(monkeypatch, before=None, after=None):
    """Something of the person's, done as the turn runs a tool."""
    real = tools.run

    def run(*args, **kwargs):
        if before:
            before()
        result = real(*args, **kwargs)
        if after:
            after()
        return result

    monkeypatch.setattr(tools, "run", run)


def test_a_stop_as_a_permitted_change_is_made_keeps_its_undo(client, script, monkeypatch):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one, "a")), asks(notes(one, "b"))]
    allow(client, the_change(told(client, conversation, text="Note it")))
    around_the_tool(monkeypatch, after=lambda: turn.stop(conversation))
    message = told(client, conversation, text="Again")
    assert note(one) == "b" and message["stopped"]
    assert message["blocks"][0]["at_once"] is True
    assert message["steps"] == [{"label": "Made a change", "failed": False}]
    script.steps = [says("It is written.")]
    told(client, conversation, text="Did you?")
    # Made at once, which the model was told then: nothing is added.
    assert results(script.seen[-1])[-1]["status"] == "applied"


def test_a_stop_as_a_change_is_proposed_keeps_the_request(client, script, monkeypatch):  # noqa: F811
    one, *_ = payments()
    before = rows()
    conversation = new(client)
    script.steps = [asks(notes(one))]
    around_the_tool(monkeypatch, after=lambda: turn.stop(conversation))
    message = told(client, conversation, text="Note it")
    change = the_change(message)
    assert message["stopped"] and waiting(client) == [change] and rows() == before
    assert not script.steps


@pytest.mark.parametrize("permitted", [False, True])
def test_a_conversation_deleted_as_a_change_is_prepared_leaves_nothing_waiting(
    client, script, monkeypatch, permitted,  # noqa: F811
):
    one, *_ = payments()
    conversation = new(client)
    if permitted:
        script.steps = [asks(notes(one, "a"))]
        allow(client, the_change(told(client, conversation, text="Note it")))
    before = rows()
    script.steps = [asks(notes(one, "b"))]
    # The delete finds nothing to decline: the change is proposed after it.
    around_the_tool(monkeypatch, before=lambda: client.delete(f"/api/chat/conversations/{conversation}"))
    send(client, conversation, text="Again")
    assert waiting(client) == []
    if not permitted:
        assert rows() == before


def test_only_answers_holds_for_a_turn_already_running(client, script):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one, "a"))]
    allow(client, the_change(told(client, conversation, text="Note it")))

    def switch(messages, deadline):
        client.patch(f"/api/chat/conversations/{conversation}", json={"mode": "answer"})
        return asks(notes(one, "b"))

    script.steps = [switch, says("Switch back to change it.")]
    message = told(client, conversation, text="Again")
    assert note(one) == "a" and message["blocks"] == [] and waiting(client) == []
    assert "Only answers" in results(script.seen[-1])[-1]["error"]


# --- the sentence that is approved ----------------------------------------------------------


def relabel(tid: str, category_name: str, source: str = "manual", confidence: float = 1.0) -> None:
    conn = get_connection()
    conn.execute(
        "UPDATE annotations SET category = ?, category_id = (SELECT id FROM categories WHERE name = ? "
        "AND parent_id IS NULL), subcategory = NULL, subcategory_id = NULL, source = ?, confidence = ?, "
        "no_teach = 0 WHERE transaction_id = ?", (category_name, category_name, source, confidence, tid))
    conn.execute("UPDATE transactions SET review_snoozed_at = NULL WHERE id = ?", (tid,))
    conn.commit()
    conn.close()


def asked_to(client, script, *calls) -> tuple[str, str, dict]:  # noqa: F811
    """(conversation, change, the change as the person is shown it)."""
    conversation = new(client)
    script.steps = [asks(*calls)]
    change = the_change(told(client, conversation, text="Move them"))
    return conversation, change, client.get(f"/api/changes/{change}").json()


def test_the_sentence_counts_the_rows_that_change(client, script):  # noqa: F811
    one, two, three = payments()
    relabel(one, "Shopping")                      # nothing to write
    relabel(two, "Shopping", "llm", 0.4)          # a guess, to be confirmed
    relabel(three, "Travel")
    _, change, found = asked_to(client, script, moves(one, two, three))
    assert len(found["rows"]) == 2
    assert found["request"].startswith("Put 2 transactions ")
    assert decide(client, change).json()["status"] == "applied"


def test_the_sentence_counts_a_row_that_only_its_merchant_changes(client, script):  # noqa: F811
    one, two, _ = payments()
    relabel(one, "Shopping")
    relabel(two, "Shopping")
    conn = get_connection()
    conn.execute("UPDATE annotations SET merchant = 'Corner shop' WHERE transaction_id = ?", (one,))
    conn.commit()
    conn.close()
    both = call("set_category", {"category": "Shopping", "transaction_ids": [one, two], "merchant": "Corner shop"})
    _, change, found = asked_to(client, script, both)
    assert len(found["rows"]) == 1 and found["request"].startswith("Edit a transaction")
    assert decide(client, change).json()["status"] == "applied"


def test_a_row_left_out_is_approved_with_the_rest(client, script):  # noqa: F811
    one, two, three = payments()
    for tid in (one, two, three):
        relabel(tid, "Travel")
    relabel(one, "Shopping")
    _, change, found = asked_to(client, script, moves(one, two, three))
    assert found["request"].startswith("Put 2 transactions ")
    assert decide(client, change, without=[two]).json()["status"] == "applied"
    assert client.get(f"/api/changes/{change}").json()["summary"].startswith("Put a transaction ")


def test_a_row_that_got_the_category_while_it_waited_is_not_approved_under_the_old_sentence(
    client, script,  # noqa: F811
):
    one, two, _ = payments()
    relabel(one, "Travel")
    relabel(two, "Travel")
    _, change, _found = asked_to(client, script, moves(one, two))
    relabel(one, "Shopping")
    before = rows()
    assert decide(client, change).status_code == 409
    assert client.get(f"/api/changes/{change}").json()["status"] == "stale"
    assert rows() == before


def test_a_confirmed_guess_is_counted_as_its_rows(client, script):  # noqa: F811
    one, two, _ = payments()
    relabel(one, "Shopping", "llm", 0.4)
    relabel(two, "Travel", "llm", 0.4)
    _, change, found = asked_to(client, script, call("confirm_guess", {"transaction_ids": [one, two]}))
    assert len(found["rows"]) == 2 and " 2 transactions" in found["request"]
    assert decide(client, change).json()["status"] == "applied"


# --- going on, asking again, and what is sent ----------------------------------------------


def shown_of(client, conversation) -> dict:  # noqa: F811
    return client.get(f"/api/chat/conversations/{conversation}").json()


def test_the_conversation_names_the_change_it_can_go_on_from(client, script):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one)), says("Written.")]
    change = the_change(told(client, conversation, text="Note it"))
    assert shown_of(client, conversation)["go_on"] is None          # still waiting
    decide(client, change)
    assert shown_of(client, conversation)["go_on"] == change
    told(client, conversation, after=change)
    assert shown_of(client, conversation)["go_on"] is None


def test_a_change_block_keeps_its_summary(client, script):  # noqa: F811
    one, *_ = payments()
    conversation, change, found = asked_to(client, script, moves(one))
    (block,) = shown_of(client, conversation)["messages"][-1]["blocks"]
    assert block["summary"] == found["summary"]


def test_the_model_is_told_the_first_forty_left_out_and_how_many_more(client, script):  # noqa: F811
    ids = [r[0] for r in saved(
        "SELECT t.id FROM transactions t JOIN annotations a ON a.transaction_id = t.id "
        "WHERE a.category != 'Shopping' AND NOT EXISTS (SELECT 1 FROM transaction_links l "
        "WHERE t.id IN (l.txn_a, l.txn_b)) ORDER BY t.id LIMIT 45")]
    assert len(ids) == 45
    conversation = new(client)
    script.steps = [asks(moves(*ids)), says("Done.")]
    change = the_change(told(client, conversation, text="Move those"))
    assert decide(client, change, without=ids[1:]).status_code == 200
    told(client, conversation, after=change)
    *_, result = results(script.seen[1])
    assert len(result["left_out"]) == 40 and result["left_out_more"] == 4


def test_try_again_is_refused_while_the_kept_change_waits(client, script, monkeypatch):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one))]
    around_the_tool(monkeypatch, after=lambda: turn.stop(conversation))
    change = the_change(told(client, conversation, text="Note it"))
    response = send(client, conversation, retry=True)
    assert response.status_code == 409 and "Answer the change" in response.json()["detail"]
    assert waiting(client) == [change] and len(script.seen) == 1


@pytest.mark.parametrize("tool, argument", [("add_note", "note"), ("rename_transaction", "name")])
def test_a_name_that_stands_for_nothing_is_refused_however_often(client, hosted, tool, argument):  # noqa: F811
    one, *_ = payments()
    before = rows()
    made_up = call(tool, {"transaction_id": one, argument: "rent AMOUNT_77"})
    hosted.steps = [asks(made_up), asks(made_up), says("I could not.")]
    message = told(client, new(client), text="Write it")
    assert message["blocks"] == [] and waiting(client) == [] and rows() == before


def test_permissions_of_conversations_that_are_gone_are_dropped_at_start(client, script):  # noqa: F811
    from finance_copilot.chat import asked, store
    from finance_copilot.db.lifecycle import reconcile_database

    one, two, _ = payments()
    assert client.put("/api/chat/settings", json={"save": False}).status_code == 200
    unsaved = new(client)
    script.steps = [asks(notes(one)), asks(notes(two))]
    allow(client, the_change(told(client, unsaved, text="Note it")), unsaved)
    assert client.put("/api/chat/settings", json={"save": True}).status_code == 200
    kept = new(client)
    allow(client, the_change(told(client, kept, text="Note it")), kept)
    conn = get_connection()
    asked.drop_orphaned(conn)  # while the conversation that is only in memory is still there
    conn.close()
    assert {p["conversation_id"] for p in client.get("/api/assistant/permissions").json()} == {unsaved, kept}
    store.ledger_replaced()  # as a restart would: what was in memory is gone
    conn = get_connection()
    reconcile_database(conn)
    conn.close()
    assert [p["conversation_id"] for p in client.get("/api/assistant/permissions").json()] == [kept]


def test_permissions_of_conversations_a_restored_copy_lacks_are_dropped(client, script):  # noqa: F811
    from finance_copilot.db.restore_points import create_restore_point

    one, two, _ = payments()
    conn = get_connection()
    point = create_restore_point(conn, reason="heavy", label="before")
    conn.close()
    conversation = new(client)
    script.steps = [asks(notes(one)), asks(notes(two))]
    allow(client, the_change(told(client, conversation, text="Note it")), conversation)
    allow(client, the_change(told(client, conversation, text="Another")))
    assert client.post(f"/api/data/restore-points/{point['id']}/restore").status_code == 200
    assert [p["conversation_id"] for p in client.get("/api/assistant/permissions").json()] == [None]


def test_no_two_answers_in_a_row_are_sent_after_one_cut_off(client, script):  # noqa: F811
    from finance_copilot.chat.types import TextDelta
    from finance_copilot.pipeline.llm import LLMUnavailableError

    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one, "a"))]
    allow(client, the_change(told(client, conversation, text="Note it")))
    whole = script.complete

    def cut_off(messages, given, *, deadline):
        if script.steps[0] != "cut":
            yield from whole(messages, given, deadline=deadline)
            return
        script.steps.pop(0)
        yield TextDelta("Half an ")
        raise LLMUnavailableError("down")

    script.complete = cut_off
    script.steps = [asks(notes(one, "b")), "cut", says("Written."), says("Ok.")]
    send(client, conversation, text="Again")
    told(client, conversation, retry=True)
    told(client, conversation, text="And?")
    roles = [m.role for m in script.seen[-1]]
    assert not any(a == b == "assistant" for a, b in zip(roles, roles[1:], strict=False))


def test_a_fact_that_may_hold_an_amount_in_words_says_so(client, script):  # noqa: F811
    one, *_ = payments()
    _, _, found = asked_to(client, script, notes(one, "rent 45000"))
    assert [(f["fact"], f["kind"]) for f in found["rows"][0]["facts"]] == [("Note", "words")]
    _, _, found = asked_to(client, script, call("create_rule", {"pattern": "SHOP 4500", "category": "Shopping"}))
    kinds = {f["fact"]: f["kind"] for row in found["rows"] for f in row["facts"]}
    assert kinds["Pattern"] == "text" and kinds["Category"] == "words"


# --- what the review found no test for ------------------------------------------------------


def test_words_beside_a_change_that_waits_are_not_kept(client, script):  # noqa: F811
    from finance_copilot.chat.types import Reply

    one, *_ = payments()
    conversation = new(client)
    script.steps = [Reply(text="I will write it now.", tool_calls=(notes(one),))]
    assert told(client, conversation, text="Note it")["text"] == ""


def test_an_answer_with_two_changes_shows_both_and_goes_on_from_the_last(client, script):  # noqa: F811
    one, two, _ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one, "a"))]
    allow(client, the_change(told(client, conversation, text="Note it")), conversation)
    script.steps = [asks(notes(one, "b", id="c1"), notes(two, "c", id="c2")), says("Written.")]
    first, last = told(client, conversation, text="Both of them")["blocks"]
    assert (first["at_once"], last["at_once"]) == (True, False)
    assert decide(client, last["id"]).status_code == 200
    assert shown_of(client, conversation)["go_on"] == last["id"]
    assert told(client, conversation, after=last["id"])["text"].strip() == "Written."


def test_what_is_asked_while_a_conversation_is_deleted_does_not_wait(client, script, monkeypatch):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    delete = routes.store.delete

    def asked_late(conn, conversation_id):
        tools.run(conn, "add_note", {"transaction_id": one, "note": "late"}, conversation_id=conversation_id)
        return delete(conn, conversation_id)

    monkeypatch.setattr(routes.store, "delete", asked_late)
    before = rows()
    assert client.delete(f"/api/chat/conversations/{conversation}").status_code == 200
    assert waiting(client) == [] and rows() == before


def test_a_conversation_whose_change_cannot_be_declined_is_kept(client, script, monkeypatch):  # noqa: F811
    from finance_copilot import changes
    from finance_copilot.actions import ActionError

    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one))]
    change = the_change(told(client, conversation, text="Note it"))

    def busy(*args, **kwargs):
        raise ActionError("conflict", "A restore is running.")

    with monkeypatch.context() as patched:
        patched.setattr(changes, "decide", busy)
        assert client.delete(f"/api/chat/conversations/{conversation}").status_code == 409
    assert shown_of(client, conversation)["messages"] and waiting(client) == [change]


def test_deleting_all_conversations_keeps_what_is_allowed_for_good(client, script):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one))]
    allow(client, the_change(told(client, conversation, text="Note it")))
    assert client.delete("/api/chat/conversations").status_code == 200
    assert len(client.get("/api/assistant/permissions").json()) == 1


def test_the_model_is_told_why_a_change_could_not_be_made(client, script):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(moves(one)), says("I see.")]
    change = the_change(told(client, conversation, text="Move it"))
    relabel(one, "Travel")
    assert decide(client, change).status_code == 409
    told(client, conversation, text="What happened?")
    *_, result = results(script.seen[1])
    assert result["status"] == "stale" and result["reason"]


def test_trying_again_sends_no_words_cut_off_after_a_change_made_at_once(client, script):  # noqa: F811
    from finance_copilot.chat.types import TextDelta
    from finance_copilot.pipeline.llm import LLMUnavailableError

    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(notes(one, "a"))]
    allow(client, the_change(told(client, conversation, text="Note it")))
    whole = script.complete

    def cut_off(messages, given, *, deadline):
        if script.steps[0] != "cut":
            yield from whole(messages, given, deadline=deadline)
            return
        script.steps.pop(0)
        yield TextDelta("Half an ")
        raise LLMUnavailableError("down")

    script.complete = cut_off
    script.steps = [asks(notes(one, "b")), "cut", says("Written.")]
    send(client, conversation, text="Again")
    told(client, conversation, retry=True)
    assert script.seen[-1][-1].role == "tool"


# --- an assistant writes only the rows that change ------------------------------------------


def label(tid: str) -> dict:
    conn = get_connection()
    found = dict(conn.execute("SELECT * FROM annotations WHERE transaction_id = ?", (tid,)).fetchone())
    conn.close()
    return found


def test_a_row_that_would_not_change_is_not_written(client, script):  # noqa: F811
    one, two, _ = payments()
    relabel(one, "Shopping")
    relabel(two, "Travel")
    before = label(one)
    _, change, _found = asked_to(client, script, moves(one, two))
    assert decide(client, change).status_code == 200
    assert label(one) == before and category(two) == "Shopping"
    conn = get_connection()
    from finance_copilot import changes
    result = changes.outcome(conn, change, "chat")["result"]
    conn.close()
    assert (result["updated"], result["unchanged"], result["skipped"]) == ([two], [one], [])


@pytest.mark.parametrize("source", ["rule", "model", "llm"])
def test_a_guess_with_the_same_category_is_written_and_leaves_check(client, script, source):  # noqa: F811
    one, *_ = payments()
    relabel(one, "Shopping", source, 0.4)
    _, change, found = asked_to(client, script, moves(one))
    (fact,) = found["rows"][0]["facts"]
    assert fact["fact"] == "Category" and fact["before"] == fact["after"]
    assert fact["after"].split(" › ")[0] == "Shopping"
    assert found["request"].startswith("Confirm ")
    assert decide(client, change).status_code == 200
    assert (label(one)["source"], label(one)["confidence"]) == ("manual", 1.0)


def test_a_sure_label_with_the_same_category_is_not_in_check_and_not_written(client, script):  # noqa: F811
    one, *_ = payments()
    relabel(one, "Shopping", "llm", 0.99)
    before = label(one)
    conversation = new(client)
    script.steps = [asks(moves(one)), says("It is already so.")]
    message = told(client, conversation, text="Move it")
    assert message["blocks"] == [] and waiting(client) == [] and label(one) == before
    assert results(script.seen[1])[0]["status"] == "unchanged"


def test_one_payee_changing_among_many_named_is_a_one_payee_answer(client, script):  # noqa: F811
    named = payments(8)
    for tid in named[1:]:
        relabel(tid, "Shopping")
    relabel(named[0], "Travel")
    _, change, found = asked_to(client, script, moves(*named))
    assert len(found["rows"]) == 1
    assert decide(client, change).status_code == 200
    assert label(named[0])["no_teach"] == 0


def test_a_row_that_stops_being_idle_while_it_waited_is_not_written_under_the_old_sentence(
    client, script,  # noqa: F811
):
    one, two, _ = payments()
    relabel(one, "Shopping")
    relabel(two, "Travel")
    _, change, _found = asked_to(client, script, moves(one, two))
    relabel(one, "Travel")
    before = rows()
    assert decide(client, change).status_code == 409
    assert client.get(f"/api/changes/{change}").json()["status"] == "stale"
    assert rows() == before


def test_the_app_still_records_a_label_said_again(client):  # noqa: F811
    one, *_ = payments()
    relabel(one, "Shopping", "llm", 0.99)
    from finance_copilot import changes
    conn = get_connection()
    changes.apply_now(conn, "set_category", {"transaction_ids": [one], "values": {"category": "Shopping"}})
    conn.close()
    assert label(one)["source"] == "manual"


def test_a_closed_month_refuses_a_row_that_would_not_be_written(client, script):  # noqa: F811
    one, two, _ = payments()
    relabel(one, "Shopping")
    relabel(two, "Travel")
    conn = get_connection()
    conn.execute("UPDATE transactions SET txn_date = '2020-01-05' WHERE id = ?", (one,))
    conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2020-01', '{}')")
    conn.commit()
    conn.close()
    conversation = new(client)
    script.steps = [asks(moves(one, two)), says("That month is closed.")]
    assert told(client, conversation, text="Move them")["blocks"] == [] and waiting(client) == []
    assert "error" in results(script.seen[1])[0]


def test_the_model_is_told_which_were_already_so(client, script):  # noqa: F811
    one, two, _ = payments()
    relabel(one, "Shopping")
    relabel(two, "Travel")
    conversation = new(client)
    script.steps = [asks(moves(one, two)), says("Done.")]
    change = the_change(told(client, conversation, text="Move them"))
    decide(client, change)
    told(client, conversation, after=change)
    *_, result = results(script.seen[1])
    assert [r["transaction_id"] for r in result["unchanged"]] == [one]


def test_a_sure_rule_label_moved_elsewhere_is_not_said_to_be_checked(client, script):  # noqa: F811
    one, *_ = payments()
    relabel(one, "Travel", "rule", 0.99)
    _, _, found = asked_to(client, script, moves(one))
    assert [(f["before"], f["after"]) for f in found["rows"][0]["facts"] if f["fact"] == "Category"] == [("Travel", "Shopping")]


@pytest.mark.parametrize("then", ["declined", "stale", "gone_elsewhere"])
def test_a_change_not_made_is_worded_as_a_request(client, script, then):  # noqa: F811
    one, *_ = payments()
    conversation = new(client)
    script.steps = [asks(moves(one)), says("I see.")]
    script.steps[0] = asks(notes(one))
    change = the_change(told(client, conversation, text="Note it"))
    if then == "stale":
        conn = get_connection()
        conn.execute("UPDATE transactions SET user_note = 'other' WHERE id = ?", (one,))
        conn.commit()
        conn.close()
        assert decide(client, change).status_code == 409
    elif then == "declined":
        decide(client, change, approve=False)
    else:
        conn = get_connection()
        conn.execute("UPDATE change_sets SET status = 'cancelled', error = 'No.' WHERE id = ?", (change,))
        conn.commit()
        conn.close()
    told(client, conversation, text="What happened?")
    found = results(script.seen[1])[-1]
    assert found["status"] != "approved" and not found["summary"].startswith("Added")
    from finance_copilot.changes import view

    stored = saved(f"SELECT summary FROM change_sets WHERE id = '{change}'")[0][0]
    assert found["summary"] == view.as_request(stored) != stored
    # What a program outside reads by get_change says it the same way.
    from finance_copilot.actions import agent

    conn = get_connection()
    seen = agent.call(conn, "get_change", {"id": change}, actor="chat", origin="chat")
    assert seen["facts"]["summary"] == view.as_request(stored)
    conn.close()


def test_a_correction_in_words_replaces_the_request(client, script):  # noqa: F811
    one, two, _ = payments()
    conversation = new(client)
    script.steps = [asks(call("set_category", {"category": "Shopping", "transaction_ids": [one, two]}))]
    old = the_change(told(client, conversation, text="Sort these"))
    # Two in one reply: neither replaces the other.
    script.steps = [asks(call("set_category", {"category": "Travel", "transaction_ids": [one, two]}, id="c2"), notes(one, id="c3"))]
    changed = changes_of(told(client, conversation, text="No, they are travel"))
    assert len(changed) == 2 and sorted(waiting(client)) == sorted(changed)
    assert client.get(f"/api/changes/{old}").json()["replaced"]


def all_checked() -> None:
    conn = get_connection()
    conn.execute("INSERT INTO annotations (id, transaction_id, category, confidence, source) SELECT 'a' || id, id, "
                 "'Shopping', 1, 'manual' FROM transactions WHERE id NOT IN (SELECT transaction_id FROM annotations)")
    conn.execute("UPDATE annotations SET category = 'Shopping', source = 'manual', confidence = 1")
    conn.commit()
    conn.close()


def guess(tid: str, *label: str) -> None:
    conn = get_connection()
    conn.execute("UPDATE annotations SET category = ?, subcategory = ?, source = 'llm', confidence = 0.3 "
                 "WHERE transaction_id = ?", (*label, tid))
    conn.commit()
    conn.close()


def test_after_an_approval_the_model_is_told_what_still_waits(client, script):  # noqa: F811
    one, two, _ = payments()
    all_checked()
    conn = get_connection()
    conn.execute("UPDATE transactions SET txn_date = '2026-04-10' WHERE id IN (?, ?)", (one, two))
    conn.commit()
    conn.close()
    for tid in (one, two):
        guess(tid, "Miscellaneous", "Unknown")
    conversation = new(client)
    for tid, waits in ((one, True), (two, False)):
        script.steps = [asks(moves(tid)), says("Done.")]
        change = the_change(told(client, conversation, text="Sort it"))
        assert decide(client, change).status_code == 200
        told(client, conversation, after=change)
        found = results(script.seen[-1])[-1]
        assert found["status"] == "approved"
        assert ("2026-04 still wait" in found.get("message", "")) == waits


def test_a_search_for_the_unsorted_says_that_guesses_wait(client):  # noqa: F811
    all_checked()
    conn = get_connection()
    search = {"filter": {"state": "unsorted", "direction": "out"}}
    try:
        assert "note" not in tools.run(conn, "search_payments", search)
        guess(payments(1)[0], "Miscellaneous", "Unknown")
        assert "state guessed" in tools.run(conn, "search_payments", search)["note"]
    finally:
        conn.close()
