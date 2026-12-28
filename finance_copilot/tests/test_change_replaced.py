"""A request that a later one, or a change made meanwhile, leaves with nothing to approve."""
from __future__ import annotations

import pytest
from changes_helpers import one
from test_change_approval import AGENT, conn, path, propose, put, status  # noqa: F401

from finance_copilot import changes
from finance_copilot.actions import ActionError
from finance_copilot.changes import view


def ask(conn, name, data, actor="chat", conversation="c1"):  # noqa: F811
    return propose(conn, name, data, actor=actor, conversation_id=conversation if actor == "chat" else None)


def correct(conn, old, name, data):  # noqa: F811
    """A request made after the person wrote again, while `old` waits."""
    new = ask(conn, name, data)
    changes.replace_earlier(conn, new, [old])
    return new


def waits(conn):  # noqa: F811
    return [w["id"] for w in view.waiting(conn)]


def test_a_corrected_request_gives_way_to_the_new_one(conn):  # noqa: F811
    old = ask(conn, "set_category", put(["t1", "t2"], "Shopping"))
    new = correct(conn, old, "set_category", put(["t1", "t2"], "Travel"))
    assert waits(conn) == [new]
    found = view.get_change(conn, old)
    assert found["status"] == "stale" and found["replaced"] and found["reason"].startswith("Replaced")
    assert view.outcome(conn, old, "chat")["status"] == "stale"
    with pytest.raises(ActionError):
        changes.decide(conn, old, True)
    # A no to the new one brings nothing back.
    changes.decide(conn, new, False)
    assert waits(conn) == []


@pytest.mark.parametrize("name,data", [
    ("set_category", put(["t1"], "Travel")),  # only part of it
    ("set_category", put(["v1", "v2"], "Travel")),  # others
    ("add_note", {"transaction_id": "t1", "note": "lunch"}),  # another matter
])
def test_a_request_about_something_else_leaves_it_waiting(conn, name, data):  # noqa: F811
    old = ask(conn, "set_category", put(["t1", "t2"], "Shopping"))
    new = correct(conn, old, name, data)
    assert set(waits(conn)) == {old, new}


@pytest.mark.parametrize("actor", ["chat", AGENT])
def test_requests_nobody_corrected_wait_together(conn, actor):  # noqa: F811
    both = {ask(conn, "set_category", put(["t1"], c), actor=actor) for c in ("Shopping", "Travel")}
    assert set(waits(conn)) == both


@pytest.mark.parametrize("by", ["the person", "an approval"])
def test_a_request_the_ledger_has_moved_on_from_stops_waiting(conn, by):  # noqa: F811
    old = ask(conn, "set_category", put(["t1", "t2"], "Shopping"))
    other = ask(conn, "set_category", put(["t3"], "Shopping"))  # another payee
    if by == "the person":
        changes.apply_now(conn, "set_category", put(["t1"], "Travel"))
    else:
        changes.decide(conn, ask(conn, "set_category", put(["t1"], "Travel"), conversation="c2"), True)
    assert waits(conn) == [other]
    found = view.get_change(conn, old)
    assert found["status"] == "stale" and not found["replaced"] and "have changed since" in found["reason"]
    assert one(conn, "SELECT COUNT(*) FROM change_log WHERE change_set_id = ?", old) == 0


def test_a_change_to_another_part_of_the_transaction_leaves_it_waiting(conn):  # noqa: F811
    old = ask(conn, "set_category", put(["t1"], "Shopping"))
    changes.apply_now(conn, "add_note", {"transaction_id": "t1", "note": "lunch"})
    assert waits(conn) == [old]
    assert changes.decide(conn, old, True).status == "applied"
