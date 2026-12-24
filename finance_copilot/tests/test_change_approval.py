"""Proposing, approving, unticking and the actions that live outside the ledger."""
from __future__ import annotations

import json
import threading
from datetime import timedelta

import pytest
from approval_helpers import payee_ledger
from changes_helpers import category_id, dump, label, one
from pydantic import BaseModel

from finance_copilot import changes
from finance_copilot.actions import ActionError, actions, registry
from finance_copilot.db import restore_points
from finance_copilot.db.connection import get_connection

SHOPPING = {"category": "Shopping"}
AGENT = "mcp:Claude Code"


@pytest.fixture
def path(tmp_path, monkeypatch):
    from finance_copilot.config import settings

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    return path


@pytest.fixture
def conn(path):
    conn = payee_ledger(path, extra=(("v1", "SHOP ONE", "SHOP ONE"), ("v2", "SHOP ONE", "SHOP ONE")))
    yield conn
    conn.close()


def put(ids, category="Shopping", how="answer"):
    return {"transaction_ids": ids, "values": {"category": category}, "how": how}


def status(conn, change_id):
    return one(conn, "SELECT status FROM change_sets WHERE id = ?", change_id)


def propose(conn, name, data, actor=AGENT, **more):
    return changes.propose(conn, name, data, actor=actor, **more)[1]


def labelled(conn):
    return sorted(r[0] for r in conn.execute("SELECT transaction_id FROM annotations"))


# --- every write says what it is -------------------------------------------------------

ALWAYS = {
    "set_category", "set_tags", "add_note", "confirm_guess", "skip_item", "rename_transaction", "rename_payee",
    "forget_payee", "pair_movements", "unpair_movements", "add_person", "update_person", "delete_person",
    "create_group", "update_group", "delete_group", "add_to_group", "update_group_member", "remove_from_group",
    "create_rule", "update_rule", "delete_rule", "create_category", "create_subcategory", "rename_subcategory",
    "rename_account",
}


def test_every_write_declares_a_tier_and_hints():
    writes = [a for a in actions() if a.effect == "write"]
    for found in writes:
        assert found.tier in ("change", "heavy", "access"), found.name
        assert isinstance(found.destructive, bool) and isinstance(found.idempotent, bool), found.name
    assert ALWAYS <= {a.name for a in writes}
    assert {a.name for a in writes if a.always} == ALWAYS
    assert {a.name for a in writes if a.tier == "heavy"} >= {"delete_statement"}
    assert {a.name for a in writes if a.can_leave_out} == {
        "set_category", "confirm_guess", "apply_to_similar", "apply_rule"}


def test_only_a_plain_change_can_be_allowed_for_good():
    class Bad:
        class Input(registry.ActionInput):
            pass

        Output = BaseModel

        @staticmethod
        def apply(conn, inp, change):
            pass

    with pytest.raises(TypeError):
        registry.action(name="test_bad", effect="write", summary="x", tier="heavy", always=True)(Bad)
    assert "test_bad" not in registry._registry


# --- what is approved is what was shown ------------------------------------------------


def test_apply_keeps_the_output_and_who_decided(conn):
    change = propose(conn, "create_group", {"name": "Goa"}, conversation_id="c1")
    assert one(conn, "SELECT conversation_id FROM change_sets WHERE id = ?", change) == "c1"
    done = changes.decide(conn, change, True)
    assert done.status == "applied"
    group = one(conn, "SELECT id FROM transaction_groups")
    row = conn.execute("SELECT * FROM change_sets WHERE id = ?", (change,)).fetchone()
    assert row["decided_by"] == "person" and json.loads(row["result_json"]) == {"group_id": group}


@pytest.mark.parametrize("name,data", [
    ("create_group", {"name": "Goa"}),
    ("add_person", {"name": "Asha"}),
    ("create_category", {"name": "Pets"}),
    ("create_rule", {"pattern": "shop", "category": "Shopping"}),
    ("skip_item", {"transaction_id": "t1"}),
    ("pair_movements", {"transaction_id": "t2", "with_transaction_id": "u1"}),
    ("set_category", put(["t1"])),
])
def test_new_ids_and_times_do_not_make_a_proposal_stale(conn, name, data):
    change = propose(conn, name, data)
    # A second later, so that anything stamped "now" differs.
    conn.execute(
        "UPDATE change_log SET after_json = json_set(after_json, '$.review_snoozed_at', '2000-01-01 00:00:00') "
        "WHERE json_extract(after_json, '$.review_snoozed_at') IS NOT NULL")
    conn.commit()
    assert changes.decide(conn, change, True).status == "applied"


def _stale(conn, change):
    before = dump(conn)
    with pytest.raises(ActionError) as refused:
        changes.decide(conn, change, True)
    assert refused.value.code == "conflict"
    assert status(conn, change) == "stale" and dump(conn) == before
    assert one(conn, "SELECT COUNT(*) FROM change_log WHERE change_set_id = ?", change) == 0


def test_a_rule_changed_since_the_proposal(conn):
    rule = changes.apply_now(conn, "create_rule", {"pattern": "shop", "category": "Shopping"})[0].rule_id
    change = propose(conn, "apply_rule", {"rule_id": rule})
    changes.apply_now(conn, "update_rule", {"rule_id": rule, "category": "Food & Dining"})
    _stale(conn, change)


def test_a_category_renamed_since_the_proposal(conn):
    parent = category_id(conn, "Shopping")
    sub = changes.apply_now(conn, "create_subcategory", {"parent_id": parent, "name": "Toys"})[0].id
    change = propose(conn, "set_category", {
        "transaction_ids": ["t1"], "values": {"category": "Shopping", "subcategory": "Toys"}})
    changes.apply_now(conn, "rename_subcategory", {"category_id": sub, "name": "Games"})
    _stale(conn, change)


def test_a_donor_label_changed_since_the_proposal(conn):
    conn.execute(*label("v1", "Travel", source="manual", confidence=1.0))
    conn.execute(*label("t1", "Shopping"))
    conn.commit()
    change = propose(conn, "apply_to_similar", {"annotation_id": "ann-v1", "transaction_ids": ["t1"]})
    conn.execute("UPDATE annotations SET category = 'Health' WHERE id = 'ann-v1'")
    conn.commit()
    _stale(conn, change)


def test_a_name_in_the_summary_changed_since_the_proposal(conn):
    group = changes.apply_now(conn, "create_group", {"name": "Goa"})[0].group_id
    change = propose(conn, "add_to_group", {"group_id": group, "transaction_id": "t1"})
    changes.apply_now(conn, "update_group", {"group_id": group, "name": "Manali"})
    _stale(conn, change)


def test_a_month_closed_since_the_proposal(conn):
    change = propose(conn, "set_category", put(["t1"]))
    conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-10', '{}')")
    conn.commit()
    _stale(conn, change)


def test_a_statement_edited_since_its_delete_was_proposed(conn):
    change = propose(conn, "delete_statement", {"statement_id": "s1"})
    conn.execute("UPDATE transactions SET user_note = 'keep me' WHERE id = 't1'")
    conn.commit()
    _stale(conn, change)


def test_an_approved_statement_delete_logs_no_rows(conn):
    change = propose(conn, "delete_statement", {"statement_id": "s1"})
    assert restore_points.list_restore_points() == []
    assert changes.decide(conn, change, True).status == "applied"
    assert one(conn, "SELECT COUNT(*) FROM statement_bin") == 1
    assert one(conn, "SELECT COUNT(*) FROM change_log") == 0
    # Its own restore point, and no second one from the engine.
    [point] = restore_points.list_restore_points()
    assert point["reason"] == "delete_statement" and point["payments"] == 7 and point["change_id"] == change


def test_two_approvals_at_once_apply_once(conn, path):
    change = propose(conn, "add_person", {"name": "Asha"})
    results, barrier = [], threading.Barrier(2)

    def approve():
        own = get_connection(path)
        barrier.wait()
        try:
            results.append(changes.decide(own, change, True).status)
        except ActionError as e:
            results.append(e.code)
        finally:
            own.close()

    threads = [threading.Thread(target=approve) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(results) == ["applied", "conflict"]
    assert one(conn, "SELECT COUNT(*) FROM people") == 1


# --- unticking -------------------------------------------------------------------------


def test_unticked_transactions_stay_as_they_were(conn):
    change = propose(conn, "set_category", put(["t1", "v1", "v2"]))
    assert changes.decide(conn, change, True, without=["v1"]).status == "applied"
    assert labelled(conn) == ["t1", "v2"]
    stored = json.loads(one(conn, "SELECT input_json FROM change_sets WHERE id = ?", change))
    assert stored["transaction_ids"] == ["t1", "v2"]
    assert one(conn, "SELECT transactions FROM change_sets WHERE id = ?", change) == 2
    assert one(conn, "SELECT summary FROM change_sets WHERE id = ?", change).startswith("Put 2 transactions")


@pytest.mark.parametrize("without", [["t1", "v1"], ["t1", "v1", "t3"], ["t3"], ["nope"]])
def test_unticking_everything_or_what_was_not_proposed_is_refused(conn, without):
    change = propose(conn, "set_category", put(["t1", "v1"]))
    with pytest.raises(ActionError) as refused:
        changes.decide(conn, change, True, without=without)
    assert refused.value.code == "invalid_input"
    assert status(conn, change) == "pending" and labelled(conn) == []
    assert changes.decide(conn, change, True).status == "applied"


def test_unticking_is_refused_for_an_action_that_cannot(conn):
    change = propose(conn, "add_note", {"transaction_id": "t1", "note": "x"})
    with pytest.raises(ActionError):
        changes.decide(conn, change, True, without=["t1"])
    assert status(conn, change) == "pending"


def test_unticked_guesses_are_not_confirmed(conn):
    for tid in ("t1", "v1"):
        conn.execute(*label(tid, "Shopping"))
    conn.commit()
    change = propose(conn, "confirm_guess", {
        "items": [{"transaction_id": t, "category": "Shopping"} for t in ("t1", "v1")]})
    changes.decide(conn, change, True, without=["v1"])
    assert dict(conn.execute("SELECT transaction_id, source FROM annotations")) == {"t1": "manual", "v1": "llm"}


def test_an_unticked_match_of_a_rule_is_left_alone_and_not_decided_again(conn, monkeypatch):
    seen = []
    monkeypatch.setattr(
        "finance_copilot.pipeline.annotate.reevaluation_candidates", lambda c, ids: ["v1", "t3"])
    monkeypatch.setattr(
        "finance_copilot.pipeline.annotate.reevaluate_after_teaching",
        lambda c, ids, candidates, record: seen.extend(candidates) or [])
    rule = changes.apply_now(conn, "create_rule", {"pattern": "shop one", "category": "Shopping"})[0].rule_id
    change = propose(conn, "apply_rule", {"rule_id": rule})
    changes.decide(conn, change, True, without=["v1"])
    assert labelled(conn) == ["t1", "v2"] and seen == ["t3"]


# --- limits and restore points ---------------------------------------------------------


def test_at_most_twenty_wait_per_origin(conn):
    for n in range(20):
        propose(conn, "add_person", {"name": f"P{n}"})
    with pytest.raises(ActionError, match="waiting"):
        propose(conn, "add_person", {"name": "one more"}, actor="mcp:Codex")
    assert propose(conn, "add_person", {"name": "chat's own"}, actor="chat")
    conn.execute("UPDATE change_sets SET expires_at = datetime('now', '-1 minute') WHERE actor = ?", (AGENT,))
    conn.commit()
    assert propose(conn, "add_person", {"name": "room again"})


def test_one_agent_change_has_at_most_five_hundred_transactions(path):
    conn = payee_ledger(path, extra=tuple((f"w{n}", "W", "W") for n in range(501)))
    ids = [f"w{n}" for n in range(501)]
    with pytest.raises(ActionError, match="500"):
        propose(conn, "set_category", put(ids))
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == 0
    assert propose(conn, "set_category", put(ids[:500]))
    assert changes.propose(conn, "set_category", put(ids))[1]  # the interface has no limit
    conn.close()


def test_one_restore_point_before_the_days_first_agent_change(conn, monkeypatch):
    now = restore_points._now
    monkeypatch.setattr(restore_points, "_now", lambda: now() - timedelta(days=2))
    changes.apply_now(conn, "add_person", {"name": "mine"})
    for name in ("a", "b"):
        changes.decide(conn, propose(conn, "add_person", {"name": name}), True)
    [point] = restore_points.list_restore_points()
    assert point["reason"] == "assistant_day"
    copy = get_connection(str(restore_points.restore_point_path(point["id"])))
    assert [r[0] for r in copy.execute("SELECT name FROM people")] == ["mine"]
    # Nothing waiting goes into a copy: going back must not ask again.
    assert copy.execute("SELECT COUNT(*) FROM change_sets WHERE status = 'pending'").fetchone()[0] == 0
    copy.close()
    conn.execute("UPDATE change_sets SET decided_at = datetime('now', '-2 days')")
    conn.commit()
    monkeypatch.setattr(restore_points, "_now", now)
    changes.decide(conn, propose(conn, "add_person", {"name": "c"}), True)
    assert len(restore_points.list_restore_points()) == 2


def test_no_restore_point_means_nothing_is_written(conn, monkeypatch):
    change = propose(conn, "add_person", {"name": "a"})

    def full(*_args, **_kwargs):
        raise restore_points.RestorePointError("the disk is full")

    monkeypatch.setattr("finance_copilot.changes.engine.create_restore_point", full)
    with pytest.raises(restore_points.RestorePointError):
        changes.decide(conn, change, True)
    assert status(conn, change) == "pending" and one(conn, "SELECT COUNT(*) FROM people") == 0


# --- actions outside the ledger --------------------------------------------------------

RAN: list = []


class _Outside:
    outside = True

    class Input(registry.ActionInput):
        mode: str = "ok"

    class Output(BaseModel):
        done: str

    @staticmethod
    def describe(conn, inp, change):
        if inp.mode == "refuse":
            raise ActionError("conflict", "Not now.")
        change.summary = "Delete everything of Asha 123456789012"
        change.consequence = "Everything goes."
        conn.execute("INSERT INTO people (id, name) VALUES ('described', 'x')")

    @staticmethod
    def perform(conn, inp, change):
        RAN.append(inp.mode)
        if inp.mode == "boom":
            conn.execute("INSERT INTO people (id, name) VALUES ('half', 'x')")
            conn.commit()
            raise RuntimeError("/secret/path exploded")
        if inp.mode == "busy":
            raise ActionError("conflict", "Busy categorising.")
        if inp.mode == "wipe":
            conn.execute("DELETE FROM change_log")
            conn.execute("DELETE FROM change_sets")
            conn.commit()
        if inp.mode == "slow":
            SLOW.wait()
            SLOW.wait()
        change.summary = "Did it for Asha"
        return _Outside.Output(done=inp.mode)


SLOW = threading.Barrier(2, timeout=10)  # a failure must not hang the run


@pytest.fixture
def outside_action():
    registry.action(
        name="test_outside", effect="write", summary="Delete all data", tier="heavy",
        destructive=True, idempotent=False)(_Outside)
    RAN.clear()
    yield
    del registry._registry["test_outside"]


@pytest.mark.usefixtures("outside_action")
def test_an_outside_action_is_only_described_until_approved(conn):
    change = propose(conn, "test_outside", {})
    row = conn.execute("SELECT * FROM change_sets WHERE id = ?", (change,)).fetchone()
    assert (row["status"], row["consequence"]) == ("pending", "Everything goes.")
    assert row["summary"].endswith("9012") and "123456789012" not in row["summary"]
    assert RAN == [] and one(conn, "SELECT COUNT(*) FROM people") == 0
    with pytest.raises(TypeError):
        changes.apply_now(conn, "test_outside", {})
    assert changes.decide(conn, change, True).status == "applied"
    assert RAN == ["ok"]
    assert changes.outcome(conn, change, "mcp")["result"] == {"done": "ok"}
    [point] = restore_points.list_restore_points()
    assert point["reason"] == "heavy" and point["change_id"] == change
    [listed] = changes.list_changes(conn)
    assert listed["can_undo"] is False and listed["asked_by"] == "Claude Code"
    with pytest.raises(ActionError):
        changes.undo(conn, change)


@pytest.mark.usefixtures("outside_action")
def test_an_outside_action_refused_when_proposed(conn):
    with pytest.raises(ActionError, match="Not now"):
        propose(conn, "test_outside", {"mode": "refuse"})
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == 0


@pytest.mark.usefixtures("outside_action")
@pytest.mark.parametrize("mode,says", [("boom", "partly"), ("busy", "Busy categorising.")])
def test_an_outside_action_that_fails_says_so_and_does_not_run_again(conn, mode, says):
    change = propose(conn, "test_outside", {"mode": mode})
    with pytest.raises(ActionError, match=says):
        changes.decide(conn, change, True)
    found = changes.outcome(conn, change, "mcp")
    assert found["status"] == "failed" and says in found["reason"] and "/secret" not in found["reason"]
    with pytest.raises(ActionError):
        changes.decide(conn, change, True)
    assert RAN == [mode]


@pytest.mark.usefixtures("outside_action")
def test_two_clicks_run_an_outside_action_once(conn, path):
    change = propose(conn, "test_outside", {"mode": "slow"})

    def approve():
        own = get_connection(path)
        changes.decide(own, change, True)
        own.close()

    thread = threading.Thread(target=approve, daemon=True)
    thread.start()
    SLOW.wait()
    assert changes.outcome(conn, change, "mcp")["status"] == "waiting"
    assert changes.waiting(conn) == []
    with pytest.raises(ActionError):
        changes.decide(conn, change, True)
    with pytest.raises(ActionError):
        changes.decide(conn, change, False)
    # The refused clicks left the first one's claim alone: it is still being made.
    assert changes.outcome(conn, change, "mcp")["status"] == "waiting"
    with pytest.raises(ActionError, match="being made now"):
        changes.decide(conn, change, True)
    SLOW.wait()
    thread.join(timeout=10)
    assert RAN == ["slow"] and status(conn, change) == "applied"


@pytest.mark.usefixtures("outside_action")
def test_the_record_outlives_a_wiped_ledger_without_personal_data(conn):
    change = propose(conn, "test_outside", {"mode": "wipe"}, conversation_id="c")
    assert changes.decide(conn, change, True).status == "applied"
    row = conn.execute("SELECT * FROM change_sets WHERE id = ?", (change,)).fetchone()
    assert (row["status"], row["actor"], row["action"]) == ("applied", AGENT, "test_outside")
    assert (row["summary"], row["input_json"], row["result_json"], row["consequence"]) == (
        "Delete all data", "{}", None, None)


# --- the outcome an agent reads --------------------------------------------------------


def test_outcome_is_only_for_the_origin_that_asked(conn):
    change = propose(conn, "add_person", {"name": "Asha"})
    assert changes.outcome(conn, change, "mcp")["status"] == "waiting"
    with pytest.raises(ActionError) as refused:
        changes.outcome(conn, change, "chat")
    assert refused.value.code == "not_found"
    conn.execute("UPDATE change_sets SET expires_at = datetime('now', '-1 minute')")
    conn.commit()
    assert changes.outcome(conn, change, "mcp")["status"] == "lapsed"
    assert changes.waiting(conn) == []


def test_outcome_after_declining_and_undoing(conn):
    declined = propose(conn, "add_person", {"name": "A"})
    changes.decide(conn, declined, False)
    assert changes.outcome(conn, declined, "mcp")["status"] == "declined"
    done = propose(conn, "add_person", {"name": "B"})
    changes.decide(conn, done, True)
    changes.undo(conn, done)
    assert changes.outcome(conn, done, "mcp")["status"] == "undone"


def test_what_is_gone_for_good_leaves_the_stored_results(conn):
    from finance_copilot.changes import store

    change = propose(conn, "add_note", {"transaction_id": "t1", "note": "x"})
    changes.decide(conn, change, True)
    assert one(conn, "SELECT result_json FROM change_sets WHERE id = ?", change)
    conn.execute("DELETE FROM transactions WHERE id = 't1'")
    store.forget_transactions(conn, ["t1"])
    conn.commit()
    assert one(conn, "SELECT result_json FROM change_sets WHERE id = ?", change) is None


# --- an edit recorded before this release ----------------------------------------------


def test_a_log_written_before_the_marker_can_still_be_undone(conn):
    conn.execute(*label("t1", "Shopping"))
    conn.commit()
    first = changes.apply_now(conn, "set_category", put(["t1"], "Travel"))[1]
    conn.execute(
        "UPDATE change_log SET before_json = json_remove(before_json, '$.no_teach'), "
        "after_json = json_remove(after_json, '$.no_teach') WHERE table_name = 'annotations'")
    conn.commit()
    assert changes.undo(conn, first).restored == 1
    assert one(conn, "SELECT category FROM annotations") == "Shopping"


# --- what only looks like a big change, and what only looks like history ----------------


def test_renaming_a_much_used_subcategory_is_not_a_big_change(path):
    conn = payee_ledger(path, extra=tuple((f"w{n}", "W", "W") for n in range(501)))
    parent = category_id(conn, "Shopping")
    sub = changes.apply_now(conn, "create_subcategory", {"parent_id": parent, "name": "Toys"})[0].id
    changes.apply_now(conn, "set_category", {
        "transaction_ids": [f"w{n}" for n in range(501)],
        "values": {"category": "Shopping", "subcategory": "Toys"}})
    assert propose(conn, "rename_subcategory", {"category_id": sub, "name": "Games"})
    conn.close()


def test_an_interrupted_outside_action_is_not_running_any_more(conn, outside_action):
    class Stop(BaseException):
        pass

    def stop(conn, inp, change):
        raise Stop

    change = propose(conn, "test_outside", {})
    handler = registry.get_action("test_outside").handler
    was, handler.perform = handler.perform, staticmethod(stop)
    try:
        with pytest.raises(Stop):
            changes.decide(conn, change, True)
    finally:
        handler.perform = was
    found = changes.outcome(conn, change, "mcp")
    assert found["status"] == "failed" and "partly" in found["reason"]
