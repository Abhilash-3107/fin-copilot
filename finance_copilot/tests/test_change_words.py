"""What the person reads before saying yes: the request as an instruction, what each row is
in for, whether more will be decided again, and why something did not happen."""
from __future__ import annotations

import ast
from pathlib import Path

import pytest
from approval_helpers import payee_ledger
from changes_helpers import label, one

from finance_copilot import actions as actions_package
from finance_copilot import changes
from finance_copilot.actions import ActionError, actions
from finance_copilot.changes import engine, view

AGENT = "mcp:Claude Code"
EXTRA = (("v1", "SHOP ONE", "SHOP ONE"), ("v2", "SHOP ONE", "SHOP ONE"), ("w1", "SHOP TWO", "SHOP TWO"))


@pytest.fixture
def conn(tmp_path, monkeypatch):
    from finance_copilot.config import settings

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    monkeypatch.setattr(settings, "embedding_provider", "none")
    conn = payee_ledger(path, extra=EXTRA)
    yield conn
    conn.close()


def propose(conn, name, data):
    return changes.propose(conn, name, data, actor=AGENT)[1]


def detail(conn, name, data):
    return changes.get_change(conn, propose(conn, name, data))


def put(*ids, category="Shopping", **values):
    return {"transaction_ids": list(ids), "values": {"category": category, **values}}


# --- the request is an instruction -------------------------------------------------------


def _first_words(only: str | None = None) -> set[str]:
    """The first word of every summary an action can write, read off the code. A summary
    written some way this cannot read fails the test."""
    found: set[str] = set()
    for path in Path(actions_package.__file__).parent.glob("*.py"):
        if path.name == "registry.py":  # it cleans the summaries, and writes none
            continue
        # The changes outside the ledger are written as requests to begin with (below).
        if path.name != only if only else path.name == "write_outside.py":
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        functions = {f.name: f for f in ast.walk(tree) if isinstance(f, ast.FunctionDef)}

        def read(node, where, functions=functions, tree=tree):
            if isinstance(node, ast.IfExp):
                read(node.body, where)
                read(node.orelse, where)
            elif isinstance(node, ast.JoinedStr):
                read(node.values[0], where)
            elif isinstance(node, ast.FormattedValue) and isinstance(node.value, ast.Name):
                # A verb chosen first, then put at the head of the sentence.
                for inner in ast.walk(tree):
                    if isinstance(inner, ast.Assign) and any(
                            getattr(t, "id", "") == node.value.id for t in inner.targets):
                        read(inner.value, where)
            elif isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value.split():
                found.add(node.value.split()[0])
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "format":
                read(node.func.value, where)
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in functions:
                for inner in ast.walk(functions[node.func.id]):
                    if isinstance(inner, ast.Return):
                        read(inner.value, where)
            else:
                raise AssertionError(f"cannot read the summary at {where}: {ast.dump(node)[:80]}")

        for node in ast.walk(tree):
            if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Attribute) and t.attr == "summary" and getattr(t.value, "id", "") == "change"
                for t in node.targets
            ):
                read(node.value, f"{path.name}:{node.lineno}")
    return found


def test_every_summary_an_action_writes_has_its_instruction():
    words = _first_words()
    assert {"Deleted", "Made", "Put", "Tagged", "Brought", "Set", "Paired"} <= words
    assert words - set(view.INSTRUCTIONS) - set(view.INSTRUCTIONS.values()) == set()
    # The words an action stands under when it writes none are instructions already.
    for found in actions():
        if found.effect == "write":
            assert view.as_request(found.summary) == found.summary, found.name


def test_an_outside_change_is_written_as_an_instruction():
    words = _first_words("write_outside.py") - {"Added"}  # what add_statement says once it has
    assert {"Delete", "Save", "Go"} <= words
    assert {w for w in words if view.as_request(w) != w} == set()


@pytest.mark.parametrize("summary,request_", [
    ("Deleted Kotak savings (Dec 2025), 36 transactions", "Delete Kotak savings (Dec 2025), 36 transactions"),
    ("Made the group Made", "Make the group Made"),
    ("Put a transaction to SHOP in Shopping", "Put a transaction to SHOP in Shopping"),
    ("Brought back 2 transactions set aside", "Bring back 2 transactions set aside"),
    ("Delete all data", "Delete all data"),
    ("Something unforeseen", "Something unforeseen"),
    ("", ""),
])
def test_as_request(summary, request_):
    assert view.as_request(summary) == request_


def test_a_waiting_change_is_read_as_a_request(conn):
    found = changes.propose_or_apply(conn, "create_group", {"name": "Goa"}, actor=AGENT)
    assert (found.status, found.summary, found.request) == ("waiting", "Made the group Goa", "Make the group Goa")
    [item] = changes.waiting(conn)
    assert item["request"] == "Make the group Goa" and item["summary"] == "Made the group Goa"
    assert changes.get_change(conn, found.change_id)["request"] == "Make the group Goa"
    assert changes.outcome(conn, found.change_id, "mcp")["request"] == "Make the group Goa"
    assert one(conn, "SELECT summary FROM change_sets") == "Made the group Goa"
    changes.decide(conn, found.change_id, True)
    assert changes.outcome(conn, found.change_id, "mcp")["request"] is None
    assert "request" not in changes.get_change(conn, found.change_id)


# --- what a row is in for ----------------------------------------------------------------


def _row(found, name):
    [row] = [r for r in found["rows"] if r["name"] == name]
    return row


def test_what_is_deleted_says_so_and_nothing_else(conn):
    conn.execute(*label("t1", "Travel"))
    conn.commit()
    change = propose(conn, "delete_statement", {"statement_id": "s1"})
    found = changes.get_change(conn, change)
    gone = [r for r in found["rows"] if r["transaction_id"]]
    assert gone and all(r["removed"] and not r["added"] and r["facts"] == [] for r in gone)
    assert all(r["date"] and r["amount"] is not None and r["name"] != "A deleted transaction" for r in gone)
    statement = _row(found, "Kotak \u00b7\u00b72233 (Oct 2026)")
    assert statement["removed"] and statement["facts"] == []


def test_a_deleted_thing_after_it_is_applied_too(conn):
    group = changes.apply_now(conn, "create_group", {"name": "Goa", "labels": ["trip"]})[0].group_id
    changes.apply_now(conn, "add_to_group", {"group_id": group, "transaction_id": "t1"})
    change = changes.apply_now(conn, "delete_group", {"group_id": group})[1]
    found = changes.get_change(conn, change)
    assert (_row(found, "Goa")["removed"], _row(found, "Goa")["facts"]) == (True, [])
    member = _row(found, "SHOP ONE")  # it left the group, and is still there
    assert (member["removed"], member["added"]) == (False, False) and member["facts"]


def test_what_is_made_anew_keeps_only_what_is_worth_reading(conn):
    person = _row(detail(conn, "add_person", {"name": "Asha", "upi": "dinner"}), "Asha")
    assert (person["added"], person["removed"]) == (True, False)
    assert [(f["fact"], f["after"]) for f in person["facts"]] == [("Match", "dinner")]
    change = changes.apply_now(conn, "create_rule", {"pattern": "dinner", "category": "Shopping"})[1]
    rule = _row(changes.get_change(conn, change), "Rule for dinner")
    assert rule["added"] and [f["fact"] for f in rule["facts"]] == ["Pattern", "Category"]
    renamed = detail(conn, "rename_account", {"account_id": "a1", "name": "Salary"})["rows"][0]
    assert (renamed["added"], renamed["removed"]) == (False, False) and renamed["facts"]


# --- will more be decided again? ---------------------------------------------------------


def _guesses(conn, *ids):
    for tid in ids:
        conn.execute(*label(tid, "Travel"))
    conn.commit()


def test_more_is_decided_again_only_when_something_could_be(conn):
    assert detail(conn, "set_category", put("t1"))["relabels"] is False  # no guess to decide
    _guesses(conn, "v1", "v2")
    assert detail(conn, "set_category", put("t1"))["relabels"] is True
    assert detail(conn, "set_tags", {"transaction_id": "v1", "tags": ["a"]})["relabels"] is True
    assert detail(conn, "confirm_guess", {"items": [{"transaction_id": "v1", "category": "Travel"}]})["relabels"] is True
    assert detail(conn, "add_note", {"transaction_id": "t1", "note": "x"})["relabels"] is False
    assert detail(conn, "set_category", put("t1", "v1", "v2"))["relabels"] is False  # all of the payee's
    assert detail(conn, "set_category", put("t1", "t3"))["relabels"] is False  # several payees teach nothing
    assert detail(conn, "delete_statement", {"statement_id": "s2"})["relabels"] is False


def test_a_payment_not_yet_embedded_may_turn_out_to_have_guesses_near_it(conn, monkeypatch):
    from finance_copilot.config import settings
    from finance_copilot.db.queries.embeddings import current_embedding_model, upsert_embedding

    monkeypatch.setattr(settings, "embedding_provider", "ollama")
    assert detail(conn, "set_category", put("t1"))["relabels"] is False  # no guess anywhere has a vector
    _guesses(conn, "w1")
    upsert_embedding(conn, "w1", [1.0] + [0.0] * 767, current_embedding_model(), "h")
    conn.commit()
    assert detail(conn, "set_category", put("t1"))["relabels"] is True


def test_a_policy_decides_again(conn):
    data = {"max_amount": 100, "category": "Food & Dining"}
    assert detail(conn, "create_policy", data)["relabels"] is True
    policy = changes.apply_now(conn, "create_policy", data)[0].policy_id
    # Deleting one decides again what it sorted.
    assert detail(conn, "delete_policy", {"policy_id": policy})["relabels"] is True


# --- why it did not happen ---------------------------------------------------------------


def test_an_ended_change_says_why(conn):
    change = propose(conn, "add_note", {"transaction_id": "t1", "note": "x"})
    assert changes.get_change(conn, change)["reason"] is None
    changes.apply_now(conn, "add_note", {"transaction_id": "t1", "note": "mine"})
    with pytest.raises(ActionError):
        changes.decide(conn, change, True)
    found = changes.get_change(conn, change)
    assert found["status"] == "stale"
    assert found["reason"] == "The transactions have changed since this was asked for. Ask for it again."
    declined = propose(conn, "add_person", {"name": "A"})
    changes.decide(conn, declined, False)
    assert changes.get_change(conn, declined)["reason"] is None


def test_no_words_for_the_person_speak_of_the_machinery():
    for said in engine._NOT_PENDING.values():
        assert not any(word in said.lower() for word in ("proposal", "proposed", "change set")), said


# --- what a heavy change takes with it ----------------------------------------------------


def test_every_heavy_ledger_change_says_what_it_takes(conn):
    assert [a.name for a in actions() if a.tier == "heavy" and not a.outside] == ["delete_statement"]
    found = detail(conn, "delete_statement", {"statement_id": "s2"})
    said = found["consequence"]
    assert "2 transactions" in said and "Settings > Changes" in said and "30 days" in said
    assert "same file" in said and "closed" in said and "restore point" in said.lower()


def test_a_waiting_change_names_its_kind(conn):
    change = propose(conn, "add_note", {"transaction_id": "t1", "note": "x"})
    kind = next(a.summary for a in actions() if a.name == "add_note")
    assert changes.get_change(conn, change)["kind"] == kind
    assert changes.waiting(conn)[0]["kind"] == kind
