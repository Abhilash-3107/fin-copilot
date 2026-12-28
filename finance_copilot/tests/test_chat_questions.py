"""Solon asks what a transaction was for, when it has no real guess.

`confirm_guess` refuses an unknown from an assistant, `ask_about_transactions` puts a
questions block on the answer, and the block is read from the ledger each time.
"""
from __future__ import annotations

import pytest
from agent_helpers import ask
from chat_helpers import asks, call, ledger, says, snapshot
from test_chat_changes import (  # noqa: F401
    category,
    client,
    decide,
    model,
    new,
    payments,
    relabel,
    results,
    saved,
    script,
    send,
    shown_of,
    told,
)

from finance_copilot.actions import ActionError, agent
from finance_copilot.chat import shown, tools
from finance_copilot.db.connection import get_connection

TOOL = "ask_about_transactions"


def write(query: str, *params) -> None:
    conn = get_connection()
    conn.execute(query, params)
    conn.commit()
    conn.close()


def _close(conn, month: str) -> None:
    """Close a month as it stands: whether it is ready is test_month_state.py's to check."""
    conn.execute("INSERT INTO month_closes (month, summary) VALUES (?, '{}')", (month,))
    conn.commit()


def unknown(tid: str, category_name: str = "Miscellaneous", subcategory: str | None = "Unknown") -> None:
    relabel(tid, category_name, "llm", 0.04)
    write("UPDATE annotations SET subcategory = ?, subcategory_id = NULL WHERE transaction_id = ?", subcategory, tid)


def guess(tid: str, category_name: str = "Shopping") -> None:
    relabel(tid, category_name, "llm", 0.4)


def sorted_(tid: str, category_name: str = "Shopping") -> None:
    relabel(tid, category_name)


def the_questions(message: dict) -> dict:
    (block,) = [b for b in message["blocks"] if b["kind"] == "questions"]
    assert set(block) == {"kind", "id", "transaction_ids"}
    return block


def read(client, conversation, block):  # noqa: F811
    response = client.get(f"/api/chat/conversations/{conversation}/questions/{block['id']}")
    assert response.status_code == 200, response.text
    return response.json()


def asking(*ids, id="c1"):
    return call(TOOL, {"transaction_ids": list(ids)}, id=id)


def asked_about(client, script, *calls):  # noqa: F811
    conversation = new(client)
    script.steps = [asks(*calls)]
    message = told(client, conversation, text="Help me sort these")
    return conversation, message


# --- confirm_guess -------------------------------------------------------------------------


@pytest.mark.parametrize("how", [
    ("Miscellaneous", "Unknown"), ("Unknown", None), ("Uncategorized", None)])
def test_confirm_guess_refuses_an_unknown_in_a_mixed_call(client, how):  # noqa: F811
    one, two, _ = payments()
    guess(one)
    unknown(two)
    write("UPDATE annotations SET category = ?, category_id = NULL, subcategory = ? WHERE transaction_id = ?",
          *how, two)
    conn = get_connection()
    with pytest.raises(ActionError) as refused:
        tools.run(conn, "confirm_guess", {"transaction_ids": [one, two]})
    words = refused.value.message
    assert two in words and one not in words
    assert TOOL in words and "separate" in words
    conn.close()


def test_confirm_guess_refuses_all_unknown(client):  # noqa: F811
    one, two, _ = payments()
    unknown(one)
    unknown(two)
    write("DELETE FROM annotations WHERE transaction_id = ?", two)
    conn = get_connection()
    with pytest.raises(ActionError) as refused:
        tools.run(conn, "confirm_guess", {"transaction_ids": [one, two]})
    words = refused.value.message
    assert one in words and two in words and TOOL in words
    assert "separate" not in words
    conn.close()


def test_an_outside_assistant_is_not_told_of_a_tool_it_lacks(client):  # noqa: F811
    one, two, _ = payments()
    guess(one)
    unknown(two)
    conn = get_connection()
    with pytest.raises(ActionError) as refused:
        ask(conn, "confirm_guess", {"transaction_ids": [one, two]})
    words = refused.value.message
    assert two in words and TOOL not in words and "Ask the person" in words
    assert ask(conn, "confirm_guess", {"transaction_ids": [one]})["status"] == "waiting"
    conn.close()


def test_the_person_can_still_confirm_an_unknown(client):  # noqa: F811
    one, *_ = payments()
    unknown(one)
    response = client.post("/api/annotations/confirm-guesses", json={"items": [
        {"transaction_id": one, "category": "Miscellaneous", "subcategory": "Unknown"}]})
    assert response.status_code == 200, response.text


# --- the tool ------------------------------------------------------------------------------


def test_it_keeps_only_what_waits_and_writes_nothing(client):  # noqa: F811
    ids = payments(5)
    waiting, done, aside, closed, guessed = ids
    unknown(waiting)
    sorted_(done)
    unknown(aside)
    write("UPDATE transactions SET review_snoozed_at = datetime('now') WHERE id = ?", aside)
    unknown(closed)
    write("UPDATE transactions SET txn_date = '2025-01-10' WHERE id = ?", closed)
    guess(guessed)
    conn = get_connection()
    _close(conn, "2025-01")
    before = snapshot(conn)
    kept: list[str] = []
    out = tools.run(conn, TOOL, {"transaction_ids": [*ids, waiting, "nope"]}, asked=kept)
    assert sorted(kept) == sorted([waiting, aside, guessed])
    assert set(out) == {"status", "transactions", "payees", "message"}
    assert (out["status"], out["transactions"], out["payees"]) == ("asked", 3, 3)
    assert "without you" in out["message"]
    assert snapshot(conn) == before
    with pytest.raises(ActionError) as refused:
        tools.run(conn, TOOL, {"transaction_ids": [done, closed]})
    assert "nothing to ask" in refused.value.message
    for wrong in ([], ["x"] * 101):
        with pytest.raises(ActionError):
            tools.run(conn, TOOL, {"transaction_ids": wrong})
    conn.close()


def test_it_is_not_offered_to_an_outside_assistant():
    conn = ledger()
    for mode in ("read", "change"):
        assert TOOL not in [t.name for t in agent.tools("mcp", mode)]
    assert TOOL in [t.name for t in tools.chat_tools(conn)]
    with pytest.raises(ActionError) as refused:
        ask(conn, TOOL, {"transaction_ids": ["x"]})
    assert refused.value.code == "unknown_action"


def test_it_is_barred_in_only_answers(client, script):  # noqa: F811
    one, *_ = payments()
    unknown(one)
    conversation = new(client, mode="answer")
    script.steps = [asks(asking(one)), says("I may only answer.")]
    message = told(client, conversation, text="Help me sort it")
    assert message["blocks"] == [] and "error" in results(script.seen[1])[0]


# --- the turn ------------------------------------------------------------------------------


def test_the_turn_ends_once_it_is_asked(client, script):  # noqa: F811
    one, two, _ = payments()
    unknown(one)
    unknown(two)
    conversation, message = asked_about(client, script, asking(one, two))
    block = the_questions(message)
    assert sorted(block["transaction_ids"]) == sorted([one, two]) and message["blocks"] == [block]
    assert (message["text"], message["stopped"]) == ("", None) and not script.steps
    assert [s["label"] for s in message["steps"]] == ["Asked about 2 transactions"]
    stored = shown_of(client, conversation)
    assert stored["messages"][-1]["blocks"] == [block] and stored["go_on"] is None and not stored["running"]
    # The model hears of it with the next question, with no ids beyond those it sent.
    script.steps = [says("All right.")]
    told(client, conversation, text="Thanks")
    assert results(script.seen[1])[-1]["status"] == "asked"
    assert "transaction_ids" not in results(script.seen[1])[-1]


def test_one_is_said_in_the_singular():
    assert shown.step_label(TOOL, {}, {"transactions": 1}) == "Asked about 1 transaction"


def test_two_calls_make_one_block(client, script):  # noqa: F811
    one, two, three = payments()
    for tid in (one, two, three):
        unknown(tid)
    _, message = asked_about(client, script, asking(one, two), asking(two, three, id="c2"))
    ids = the_questions(message)["transaction_ids"]
    assert sorted(ids) == sorted([one, two, three]) and len(ids) == 3


def test_beside_a_change_and_the_change_is_still_gone_on_from(client, script):  # noqa: F811
    one, two, _ = payments()
    guess(one)
    unknown(two)
    conversation, message = asked_about(
        client, script, asking(two), call("confirm_guess", {"transaction_ids": [one]}, id="c2"))
    change, questions = message["blocks"]
    assert (change["kind"], questions["kind"]) == ("change", "questions")
    assert send(client, conversation, retry=True).status_code == 409
    assert client.post(f"/api/changes/{change['id']}/decide", json={"approve": True}).status_code == 200
    assert shown_of(client, conversation)["go_on"] == change["id"]
    script.steps = [says("Confirmed.")]
    assert told(client, conversation, after=change["id"])["text"].strip() == "Confirmed."
    assert shown_of(client, conversation)["messages"][-2]["blocks"][-1] == questions


def test_an_answer_with_only_questions_is_asked_again_and_deleted(client, script):  # noqa: F811
    one, *_ = payments()
    unknown(one)
    conversation, message = asked_about(client, script, asking(one))
    old = the_questions(message)
    script.steps = [asks(asking(one))]
    again = told(client, conversation, retry=True)
    assert the_questions(again)["id"] != old["id"]
    assert client.get(f"/api/chat/conversations/{conversation}/questions/{old['id']}").status_code == 404
    assert client.delete(f"/api/chat/conversations/{conversation}").status_code == 200


# --- the endpoint --------------------------------------------------------------------------


def test_the_questions_as_the_screen_gets_them(client, script):  # noqa: F811
    one, two, three = payments()
    for tid in (one, two, three):
        unknown(tid)
    write("UPDATE transactions SET counterparty_key = 'PAYEE A' WHERE id = ?", two)
    write("UPDATE transactions SET user_note = 'for the trip' WHERE id = ?", one)
    conversation, message = asked_about(client, script, asking(one, two, three))
    block = the_questions(message)
    found = read(client, conversation, block)
    assert found["total"] == 3 and len(found["groups"]) == 2
    assert [t["id"] for g in found["groups"] for t in g["transactions"]] == block["transaction_ids"]
    group = next(g for g in found["groups"] if len(g["transactions"]) == 2)
    assert set(group) == {"key", "name", "direction", "answered", "transactions", "options"}
    assert group["name"] and group["direction"] == "debit" and group["answered"] is None
    first = next(t for t in group["transactions"] if t["id"] == one)
    assert set(first) == {"id", "date", "amount", "note"} and first["note"] == "for the trip"
    assert first["amount"] > 0 and len(first["date"]) == 10
    for g in found["groups"]:
        labels = [(o["category"], o["subcategory"]) for o in g["options"]]
        assert 0 < len(labels) <= 4 and len(set(labels)) == len(labels)
        assert not any("Unknown" in pair or "Uncategorized" in pair for pair in labels)


def test_a_person_is_offered_a_transfer_to_a_peer(client, script):  # noqa: F811
    one, *_ = payments()
    unknown(one)
    write("UPDATE transactions SET counterparty_key = 'MOHAMMAD IRFAN', "
          "raw_description = 'UPI/MOHAMMAD IRFAN/123456789012/Payment' WHERE id = ?", one)
    write("UPDATE annotations SET merchant = NULL WHERE transaction_id = ?", one)
    conversation, message = asked_about(client, script, asking(one))
    (group,) = read(client, conversation, the_questions(message))["groups"]
    assert {"category": "Transfers", "subcategory": "Peer Transfer"} in group["options"]
    assert len(group["options"]) <= 4


def test_answering_and_undoing_show_on_the_block(client, script):  # noqa: F811
    one, two, _ = payments()
    unknown(one)
    unknown(two)
    write("UPDATE transactions SET counterparty_key = 'PAYEE A' WHERE id = ?", two)
    conversation, message = asked_about(client, script, asking(one, two))
    block = the_questions(message)

    def answer(ids):
        response = client.post("/api/annotations/bulk-label", json={
            "transaction_ids": ids, "label": {"category": "Food & Dining", "subcategory": "Restaurants"}})
        assert response.status_code == 200, response.text
        return response.json()["change_id"]

    answer([one])
    (group,) = read(client, conversation, block)["groups"]
    assert group["answered"] is None and [t["id"] for t in group["transactions"]] == [two]
    change = answer([two])
    found = read(client, conversation, block)
    (group,) = found["groups"]
    assert group["answered"] == {"category": "Food & Dining", "subcategory": "Restaurants"}
    assert sorted(t["id"] for t in group["transactions"]) == sorted([one, two]) and found["total"] == 2
    assert client.post(f"/api/changes/{change}/undo").status_code == 200
    (group,) = read(client, conversation, block)["groups"]
    assert group["answered"] is None and [t["id"] for t in group["transactions"]] == [two]
    assert category(one) == "Food & Dining"


def test_a_closed_month_and_a_deleted_transaction(client, script):  # noqa: F811
    one, two, three = payments()
    for tid in (one, two, three):
        unknown(tid)
    conversation, message = asked_about(client, script, asking(one, two, three))
    block = the_questions(message)
    write("DELETE FROM annotations WHERE transaction_id = ?", three)
    write("DELETE FROM transactions WHERE id = ?", three)
    # Closed with an answer it is told as answered; closed with none it cannot be asked.
    write("UPDATE transactions SET txn_date = '2025-01-10' WHERE id IN (?, ?)", one, two)
    sorted_(one)
    write("DELETE FROM annotations WHERE transaction_id = ?", two)
    conn = get_connection()
    _close(conn, "2025-01")
    conn.close()
    found = read(client, conversation, block)
    # Of the two left, only the answered one can be accounted for.
    assert found["total"] == 1
    (group,) = found["groups"]
    assert [t["id"] for t in group["transactions"]] == [one]
    assert group["answered"] == {"category": "Shopping", "subcategory": None}


def test_what_is_not_there_is_404(client, script):  # noqa: F811
    one, *_ = payments()
    unknown(one)
    conversation, message = asked_about(client, script, asking(one))
    block = the_questions(message)["id"]
    for path in (f"conv_nope/questions/{block}", f"{conversation}/questions/nope"):
        assert client.get(f"/api/chat/conversations/{path}").status_code == 404
    assert saved("SELECT COUNT(*) FROM chat_messages")[0][0] == 2


# --- a refused change beside a question ----------------------------------------------------


def confirming(*ids, id="c2"):
    return call("confirm_guess", {"transaction_ids": list(ids)}, id=id)


@pytest.mark.parametrize("confirm_first", [True, False])
def test_a_question_does_not_end_the_turn_on_a_refused_change(client, script, confirm_first):  # noqa: F811
    one, two, _ = payments()
    guess(one)
    unknown(two)
    calls = [confirming(one, two), asking(two)]
    conversation = new(client)
    script.steps = [asks(*(calls if confirm_first else calls[::-1])),
                    asks(confirming(one, id="c3"), asking(two, id="c4"))]
    message = told(client, conversation, text="Help me sort these")
    change, questions = message["blocks"]
    assert (change["kind"], questions["kind"]) == ("change", "questions")
    assert questions["transaction_ids"] == [two] and not script.steps
    assert (message["text"], message["stopped"]) == ("", None)


def test_the_questions_stay_when_the_model_then_gives_up(client, script):  # noqa: F811
    one, two, _ = payments()
    guess(one)
    unknown(two)
    conversation = new(client)
    script.steps = [asks(confirming(one, two), asking(two)), says("I could not confirm the rest.")]
    message = told(client, conversation, text="Help me sort these")
    assert the_questions(message)["transaction_ids"] == [two] and len(message["blocks"]) == 1
    assert message["text"].strip() == "I could not confirm the rest." and message["stopped"] is None


def test_a_set_aside_one_is_asked_about_when_named(client, script):  # noqa: F811
    one, *_ = payments()
    unknown(one)
    write("UPDATE transactions SET review_snoozed_at = datetime('now') WHERE id = ?", one)
    conversation = new(client)
    script.steps = [asks(confirming(one)), asks(asking(one))]
    message = told(client, conversation, text="Sort that one")
    (group,) = read(client, conversation, the_questions(message))["groups"]
    assert group["answered"] is None and [t["id"] for t in group["transactions"]] == [one]


def test_an_unknown_subcategory_is_never_an_answer(client, script):  # noqa: F811
    one, two, _ = payments()
    unknown(one)
    unknown(two)
    conversation, message = asked_about(client, script, asking(one, two))
    write("UPDATE transactions SET txn_date = '2025-01-10' WHERE id = ?", one)
    conn = get_connection()
    _close(conn, "2025-01")
    conn.close()
    found = read(client, conversation, the_questions(message))
    assert found["total"] == 1 and [t["id"] for g in found["groups"] for t in g["transactions"]] == [two]
    assert [g["answered"] for g in found["groups"]] == [None]


def test_the_refusal_names_forty_ids_and_no_count(client):  # noqa: F811
    conn = get_connection()
    ids = [r[0] for r in conn.execute("SELECT id FROM transactions WHERE debit_credit = 'debit' LIMIT 45")]
    conn.close()
    write(f"DELETE FROM annotations WHERE transaction_id IN ({','.join('?' * len(ids))})", *ids)
    conn = get_connection()
    with pytest.raises(ActionError) as refused:
        ask(conn, "confirm_guess", {"transaction_ids": ids})
    words = refused.value.message
    assert [i for i in ids if i in words] == ids[:40] and "and more" in words
    assert "45" not in words.split(":")[0]
    with pytest.raises(ActionError) as refused:
        ask(conn, "confirm_guess", {"transaction_ids": ids[:12]})
    assert "and more" not in refused.value.message and "12" not in refused.value.message.split(":")[0]
    conn.close()


# --- the form comes with what waits, whether or not the model asks for it --------------------


def _look(how: str, month: str):
    return {
        "month": call("get_month_status", {"month": month}),
        "search": call("search_payments", {"filter": {"period": {"month": month}, "state": "guessed"}, "limit": 1}),
        "queue": call("get_sort_queue", {}),
    }[how]


def _month_of(tid: str) -> str:
    conn = get_connection()
    found = conn.execute("SELECT substr(txn_date, 1, 7) FROM transactions WHERE id = ?", (tid,)).fetchone()[0]
    conn.close()
    return found


@pytest.mark.parametrize("how", ["month", "search", "queue"])
def test_an_answer_about_what_waits_comes_with_the_form(client, script, how):  # noqa: F811
    one, two, _ = payments()
    guess(one)
    unknown(two)
    conversation = new(client)
    script.steps = [asks(_look(how, _month_of(one))), says("Some still wait."), says("Yes.")]
    message = told(client, conversation, text="Help me complete the month")
    assert message["text"] == "Some still wait."
    assert {one, two} <= set(the_questions(message)["transaction_ids"])
    # The model is told that they were asked about, in a history it can go on from.
    told(client, conversation, text="Go on")
    asked = [m for m in script.seen[-1] if m.role == "tool" and m.tool_name == TOOL]
    assert len(asked) == 1 and script.seen[-1][-2].content == "Some still wait."


def test_an_approval_that_leaves_some_of_the_month_opens_the_form(client, script):  # noqa: F811
    one, two, _ = payments()
    guess(one)
    guess(two)
    write("UPDATE transactions SET txn_date = (SELECT txn_date FROM transactions WHERE id = ?) WHERE id = ?", one, two)
    conversation = new(client)
    script.steps = [asks(call("set_category", {"transaction_ids": [one], "category": "Travel"})), says("Done.")]
    change = told(client, conversation, text="That one is travel")["blocks"][0]["id"]
    assert decide(client, change).status_code == 200
    left = the_questions(told(client, conversation, after=change))["transaction_ids"]
    assert two in left and one not in left


def test_no_form_for_other_answers_nor_in_only_answers(client, script):  # noqa: F811
    one, *_ = payments()
    guess(one)
    conversation = new(client)
    script.steps = [asks(call("search_payments", {"filter": {}})), says("These.")]
    assert all(b["kind"] != "questions" for b in told(client, conversation, text="Show all")["blocks"])
    script.steps = [asks(_look("month", _month_of(one))), says("One waits.")]
    message = told(client, conversation, text="How is the month?", mode="answer")
    assert all(b["kind"] != "questions" for b in message["blocks"])
