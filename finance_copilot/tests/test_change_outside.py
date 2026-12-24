"""Machine labels written outside any change, what an action remembers, and the closed month."""
from __future__ import annotations

from changes_helpers import category_id, edit, label, ledger, one, sql
from changes_helpers import test_actions as test_actions  # noqa: F401  (fixture)
from pydantic import BaseModel

from finance_copilot import changes
from finance_copilot.actions import ActionError, registry
from finance_copilot.changes.restore import record_of
from finance_copilot.db.connection import write_transaction
from finance_copilot.db.queries.transfers import unpair
from finance_copilot.pipeline.annotate import reevaluate_machine_labels
from finance_copilot.pipeline.pairing import pair_transfers_locked

LABEL = "SELECT category, source, merchant, tags, confidence, id FROM annotations WHERE transaction_id = ?"


def outside(conn, *statements) -> None:
    """A write no change records: what an ordinary sort does."""
    with write_transaction(conn):
        sql(*statements)(conn)


def label_of(conn, tid: str):
    row = conn.execute(LABEL, (tid,)).fetchone()
    return None if row is None else tuple(row)


def refusal(conn, change_id) -> ActionError:
    try:
        changes.undo(conn, change_id)
    except ActionError as error:
        return error
    raise AssertionError("the undo went through")


def sorted_after_start_over(conn, source: str = "user_rule") -> str:
    outside(conn, label("t1", "Shopping", "manual", 1.0, merchant="Mine"), label("t3", "Travel", "manual", 1.0))
    change = edit(conn, sql("DELETE FROM annotations"))
    outside(conn, label("t1", "Travel", source, id="new1"), label("t3", "Shopping", source, id="new3"))
    return change


def test_a_label_the_sort_gave_since_is_not_an_edit(test_actions):
    for source in ("user_rule", "rule", "llm", "learned_rule", "rag_direct", "policy"):
        conn = ledger()
        change = sorted_after_start_over(conn, source)
        done = changes.undo(conn, change)
        assert done.left == [], source
        assert label_of(conn, "t1") == ("Shopping", "manual", "Mine", "[]", 1.0, "ann-t1"), source
        assert label_of(conn, "t3")[:2] == ("Travel", "manual")


def test_a_label_of_the_persons_or_of_a_pair_stays(test_actions):
    for source in ("manual", "imported", "pair"):
        conn = ledger()
        change = sorted_after_start_over(conn, source)
        error = refusal(conn, change)
        assert {left["why"] for left in error.extra["left"]} == {"edited since"}, source
        assert label_of(conn, "t1")[:2] == ("Travel", source)


def test_a_later_change_on_the_row_still_stands(test_actions):
    conn = ledger()
    change = sorted_after_start_over(conn)
    edit(conn, sql("UPDATE annotations SET tags = '[\"trip\"]' WHERE transaction_id = 't1'"))
    done = changes.undo(conn, change)
    assert [left["transaction_id"] for left in done.left] == ["t1"]
    assert label_of(conn, "t1")[:4] == ("Travel", "user_rule", None, '["trip"]')
    assert label_of(conn, "t3")[:2] == ("Travel", "manual")


def test_a_later_change_since_undone_does_not_count(test_actions):
    conn = ledger()
    change = sorted_after_start_over(conn)
    later = edit(conn, sql("UPDATE annotations SET tags = '[\"trip\"]' WHERE transaction_id = 't1'"))
    changes.undo(conn, later)
    assert changes.undo(conn, change).left == []
    assert label_of(conn, "t1")[:3] == ("Shopping", "manual", "Mine")


def test_only_what_the_change_holds_is_put_back(test_actions):
    conn = ledger()
    outside(conn, label("t1", "Shopping", merchant="Old"))
    change = edit(conn, sql("UPDATE annotations SET merchant = 'Mine' WHERE transaction_id = 't1'"))
    outside(conn, "UPDATE annotations SET merchant = 'Guess', category = 'Travel', tags = '[\"x\"]'")
    assert changes.undo(conn, change).left == []
    assert label_of(conn, "t1")[:4] == ("Travel", "llm", "Old", '["x"]')


def test_a_label_the_change_added_goes_though_the_sort_rewrote_it(test_actions):
    conn = ledger()
    change = edit(conn, sql(label("t1", "Shopping", "manual", 1.0)))
    outside(conn, "UPDATE annotations SET category = 'Travel', source = 'llm'")
    assert changes.undo(conn, change).left == []
    assert label_of(conn, "t1") is None


def test_the_whole_label_goes_back_not_only_the_columns_that_differed(test_actions):
    conn = ledger()
    outside(conn, label("t1", "Shopping", "learned_rule", 1.0))
    change = edit(conn, sql(("UPDATE annotations SET category = 'Travel', category_id = ?, source = 'manual'",
                             (category_id(conn, "Travel"),))))
    outside(conn, "UPDATE annotations SET category = 'Groceries', category_id = NULL, source = 'llm', "
                  "confidence = 0.4")
    assert changes.undo(conn, change).left == []
    assert label_of(conn, "t1")[:2] == ("Shopping", "learned_rule")
    assert label_of(conn, "t1")[4] == 1.0


def test_unpair_sort_undo_makes_the_transfer_again(test_actions):
    conn = ledger()
    with write_transaction(conn):
        pair_transfers_locked(conn)
    before = [label_of(conn, tid) for tid in ("t2", "u1")]
    change = edit(conn, lambda c: unpair(c, "t2"))
    outside(conn, label("t2", "Shopping", id="new2"), label("u1", "Travel", "rule", id="new4"))
    assert changes.undo(conn, change).left == []
    assert [label_of(conn, tid) for tid in ("t2", "u1")] == before
    assert one(conn, "SELECT COUNT(*) FROM transaction_links WHERE link_type = 'transfer'") == 1
    assert one(conn, "SELECT COUNT(*) FROM transfer_unpaired") == 0


def test_a_sorted_label_in_a_closed_month_is_refused_with_its_own_code(test_actions):
    conn = ledger()
    change = sorted_after_start_over(conn)
    outside(conn, "INSERT INTO month_closes (month, summary) VALUES ('2026-10', '{}')")
    error = refusal(conn, change)
    assert error.code == "month_closed" and error.extra["month"] == "2026-10"
    assert "October 2026" in error.message
    assert label_of(conn, "t1")[:2] == ("Travel", "user_rule")


# --- what an action remembers -----------------------------------------------------------

SEEN: list = []


class _Remembering:
    class Input(registry.ActionInput):
        tid: str

    class Output(BaseModel):
        pass

    @staticmethod
    def apply(conn, inp, change):
        sql(label(inp.tid, "Shopping", "manual", 1.0))(conn)
        change.remember = {"tried": change.proposing, "ids": [inp.tid]}
        change.summary = "Test"
        return _Remembering.Output()

    @staticmethod
    def follow_up(conn, inp, out, change):
        with write_transaction(conn), change.extend(conn):
            conn.execute("UPDATE annotations SET merchant = 'M' WHERE transaction_id = ?", (inp.tid,))
            change.remember["followed"] = True

    @staticmethod
    def check_undo(conn, record):
        SEEN.append((record.remember, record.input))


def test_what_an_action_remembers_reaches_check_undo():
    registry.action(name="test_remember", effect="write", summary="Test")(_Remembering)
    try:
        SEEN.clear()
        conn = ledger()
        change = changes.apply_now(conn, "test_remember", {"tid": "t1"})[1]
        changes.undo(conn, change)
        assert SEEN == [({"tried": False, "ids": ["t1"], "followed": True}, {"tid": "t1"})]

        proposed = changes.propose(conn, "test_remember", {"tid": "t3"})[1]
        assert one(conn, "SELECT remember_json FROM change_sets WHERE id = ?", proposed) is None
        changes.decide(conn, proposed, True)
        changes.undo(conn, proposed)
        assert SEEN[-1] == ({"tried": False, "ids": ["t3"], "followed": True}, {"tid": "t3"})
    finally:
        del registry._registry["test_remember"]


def test_an_action_that_remembers_nothing_hands_over_an_empty_dict(test_actions):
    conn = ledger()
    change = edit(conn, sql(label("t1", "Shopping")))
    row = conn.execute("SELECT * FROM change_sets WHERE id = ?", (change,)).fetchone()
    assert row["remember_json"] is None
    assert record_of(row).remember == {}


def test_start_over_then_the_real_sort_then_undo(test_actions):
    conn = ledger()
    outside(conn, ("INSERT INTO user_rules (id, pattern, category_id) VALUES ('r1', "
                   "'SHOP', ?)", (category_id(conn, "Travel"),)),
            label("t1", "Shopping", "manual", 1.0))
    change = edit(conn, sql("DELETE FROM annotations"))
    reevaluate_machine_labels(conn, ["t1"], reason="rescore")
    assert label_of(conn, "t1")[:2] == ("Travel", "user_rule")
    assert changes.undo(conn, change).left == []
    assert label_of(conn, "t1")[:2] == ("Shopping", "manual")
