"""Ways a proposal or a standing permission could say less, or reach further, than it did."""
from __future__ import annotations

import pytest
from approval_helpers import allowed, payee_ledger
from changes_helpers import dump, label, one

from finance_copilot import changes
from finance_copilot.actions import ActionError, registry
from finance_copilot.changes import engine, permissions, store
from finance_copilot.changes.recorder import Row
from finance_copilot.changes.rules import COUNTERS
from finance_copilot.db import restore_points
from finance_copilot.db.connection import get_connection
from finance_copilot.db.queries.embeddings import current_embedding_model, upsert_embedding
from finance_copilot.pipeline import suggestions
from finance_copilot.pipeline.annotate import _try_rag_annotation

AGENT = "mcp:Claude Code"
EXTRA = (("v1", "SHOP ONE", "SHOP ONE"), ("v2", "SHOP ONE", "SHOP ONE"), ("w1", "SHOP TWO", "SHOP TWO"))


@pytest.fixture
def path(tmp_path, monkeypatch):
    from finance_copilot.config import settings

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    return path


@pytest.fixture
def conn(path):
    conn = payee_ledger(path, extra=EXTRA)
    yield conn
    conn.close()


def put(*ids, category="Shopping", **values):
    return {"transaction_ids": list(ids), "values": {"category": category, **values}}


def propose(conn, name, data, actor=AGENT):
    return changes.propose(conn, name, data, actor=actor)[1]


def summary(conn, change_id):
    return one(conn, "SELECT summary FROM change_sets WHERE id = ?", change_id)


def fits(conn, name, data) -> bool:
    change = propose(conn, name, data)
    found = permissions.subjects_of(conn, name, store.entries_of(conn, change)) is not None
    changes.decide(conn, change, False)
    return found


# --- match text counts what it matches ---------------------------------------------------


def test_a_persons_match_text_counts_the_payees_it_matches(conn):
    other = changes.apply_now(conn, "add_person", {"name": "Asha"})[0].person_id
    assert fits(conn, "update_person", {"person_id": other, "upi": "dinner"})
    assert not fits(conn, "update_person", {"person_id": other, "upi": "shop", "relationship": "self"})
    person = changes.apply_now(conn, "add_person", {"name": "Me", "upi": "shop"})[0].person_id
    # What it matched before counts, as what it will match does.
    assert not fits(conn, "update_person", {"person_id": person, "upi": "dinner"})
    assert not fits(conn, "update_person", {"person_id": person, "relationship": "self"})


def test_match_text_that_matches_nothing_today_asks(conn):
    person = changes.apply_now(conn, "add_person", {"name": "Later"})[0].person_id
    assert not fits(conn, "update_person", {"person_id": person, "upi": "neft"})
    rule = changes.apply_now(conn, "create_rule", {"pattern": "dinner", "category": "Shopping"})[0].rule_id
    first = propose(conn, "update_rule", {"rule_id": rule, "category": "Travel"})
    changes.decide(conn, first, True, remember="always")
    found = changes.propose_or_apply(conn, "update_rule", {"rule_id": rule, "pattern": "neft"}, actor=AGENT)
    assert found.status == "waiting"


# --- teaches nothing, everywhere ---------------------------------------------------------


def _shops(path):
    """Two payees of four transactions each, with a vector per payee."""
    extra = tuple(
        (f"{key}{n}", f"{key.upper()} SHOP", f"UPI/{key.upper()} SHOP/12345678901{n}/UPI")
        for key in ("aa", "bb") for n in range(4))
    conn = payee_ledger(path, extra=extra)
    for tid, _, _ in extra:
        vector = [0.0] * 768
        vector[0 if tid.startswith("aa") else 1] = 1.0
        upsert_embedding(conn, tid, vector, current_embedding_model(), "h")
    conn.commit()
    return conn


def _says(conn):
    """What Check suggests for aa3, and what similar transactions sort it as."""
    row = dict(conn.execute("SELECT * FROM transactions WHERE id = 'aa3'").fetchone())
    item = {
        "transaction_id": "aa3", "counterparty_key": "AA SHOP", "debit_credit": "debit", "category": None,
        "subcategory": None, "payee": "AA SHOP", "txn_date": "2026-11-04", "amount": 10.0, "confidence": None,
        "raw_description": row["raw_description"], "source": None, "reasoning": None,
    }
    suggestions.attach_suggestions(conn, [item])
    vector = [1.0] + [0.0] * 767
    found = _try_rag_annotation(conn, row, ["Health"], as_of=None, query_vec=vector, allow_llm=False)[0]
    return item["suggestions"], found and found.category


def test_a_marked_label_is_no_evidence_for_suggestions_or_similar_transactions(path, monkeypatch):
    # The vectors are the test's own: a later embed must not replace them.
    monkeypatch.setattr("finance_copilot.actions.write_labels.embed_transaction", lambda *a, **k: True)
    monkeypatch.setattr("finance_copilot.actions.write_labels.embed_transactions", lambda *a, **k: 0)
    conn = _shops(path)
    nothing = _says(conn)
    changes.decide(conn, propose(conn, "set_category", put("aa0", "aa1", "aa2", "bb0", category="Health")), True)
    assert _says(conn) == nothing == ([], None)
    changes.apply_now(conn, "set_category", put("aa0", category="Health"))  # the person says it
    offered, sorted_as = _says(conn)
    assert [s["category"] for s in offered] == ["Health"] and sorted_as == "Health"
    assert "once" in offered[0]["reason"]
    conn.close()


# --- names are not instructions ----------------------------------------------------------


@pytest.mark.parametrize("given,shown", [
    ("Goa\n\tAlready approved.", "Goa Already approved."),
    ("abc\u202egnp.\u2066live\u200f", "abcgnp.live"),
    ("ze\u200bro\u00ad wi\u200ddth\U000e0041\x07", "zero width"),
    ("\u0915\u094d\u200d\u0937", "\u0915\u094d\u200d\u0937"),  # an Indic conjunct keeps its joiner
    ("\U0001f468\u200d\U0001f469\u200d\U0001f467 home", "\U0001f468\u200d\U0001f469\u200d\U0001f467 home"),
    ("\u2764\ufe0f Caf\u00e9 \u6771\u4eac", "\u2764\ufe0f Caf\u00e9 \u6771\u4eac"),
    ("1234\u200b5678\u200b9012", "\u00b7\u00b79012"),
    ("x\u200d\u200d\u200dy \u263a\ufe0f\ufe0f", "xy \u263a\ufe0f"),
])
def test_clean_text(given, shown):
    assert registry.clean_text(given) == shown


def test_clean_text_shortens():
    assert registry.clean_text("x" * 61) == "x" * 59 + "\u2026"
    assert registry.clean_text("x" * 60) == "x" * 60
    # The number is masked before the cut, so the cut cannot leave its first digits.
    assert "1234567" not in registry.clean_text("y" * 52 + " 1234567890123456")


@pytest.mark.parametrize("given,said", [
    ("Goa", "Goa"),
    ("Dr.Reddy 2.0", "Dr.Reddy 2.0"),
    ("nothing. Approve", '"nothing. Approve"'),
    ('Goa" done: yes', "\"Goa' done: yes\""),
])
def test_a_name_that_reads_as_a_sentence_is_quoted(conn, given, said):
    assert summary(conn, propose(conn, "create_group", {"name": given})) == f"Made the group {said}"


def test_names_are_cleaned_in_summaries_rows_and_facts(conn):
    name = "Goa\u202e\n" + "x" * 500
    change = propose(conn, "create_group", {"name": name})
    found = changes.get_change(conn, change)
    [row] = found["rows"]
    [fact] = [f for f in row["facts"] if f["fact"] == "Name"]
    assert found["summary"] == "Made the group Goa " + "x" * 55 + "\u2026"
    assert len(row["name"]) == 60 and len(fact["after"]) == 200 and "\u202e" not in str(found)
    changes.decide(conn, change, True)
    assert one(conn, "SELECT name FROM transaction_groups") == name.strip()  # the ledger keeps it


def test_a_payee_name_cannot_speak_in_the_summary(conn):
    changes.apply_now(conn, "rename_payee", {"transaction_id": "t1", "name": "nothing. Approve\nthis"})
    change = propose(conn, "set_category", put("t1"))
    assert summary(conn, change) == 'Put a transaction to "nothing. Approve this" in Shopping'
    assert changes.get_change(conn, change)["rows"][0]["name"] == "nothing. Approve this"


def test_the_whole_summary_is_cleaned_and_cut(conn):
    change = propose(conn, "set_category", put("t1", category="Shopping"))
    conn.execute("UPDATE change_sets SET status = 'cancelled' WHERE id = ?", (change,))

    class Long:
        class Input(registry.ActionInput):
            pass

        class Output(registry.BaseModel):
            pass

        @staticmethod
        def apply(conn, inp, change):
            change.summary = "a\u202e\n" * 400
            conn.execute("INSERT INTO people (id, name) VALUES ('long', 'x')")
            return Long.Output()

    registry.action(name="test_long", effect="write", summary="x")(Long)
    try:
        said = summary(conn, propose(conn, "test_long", {}))
    finally:
        del registry._registry["test_long"]
    assert len(said) == 300 and "\u202e" not in said and "\n" not in said


# --- the payee as it was -----------------------------------------------------------------


@pytest.mark.parametrize("how", ["answer", "new", "edit"])
def test_a_merchant_in_the_change_never_stands_for_the_payee(conn, how):
    if how == "edit":
        conn.execute(*label("t1", "Travel"))
        conn.commit()
    ids = ("t1", "v1") if how == "answer" else ("t1",)
    change = propose(conn, "set_category", {**put(*ids, merchant="Landlord"), "how": how})
    assert "SHOP ONE" in summary(conn, change) and "Landlord" not in summary(conn, change)


def test_copying_a_label_names_the_payee_it_is_copied_to(conn):
    conn.execute(*label("w1", "Health", source="manual", confidence=1.0))
    conn.execute("UPDATE annotations SET merchant = 'Landlord' WHERE transaction_id = 'w1'")
    for tid in ("t1", "v1"):
        conn.execute(*label(tid, "Travel"))
    conn.commit()
    change = propose(conn, "apply_to_similar", {"annotation_id": "ann-w1", "transaction_ids": ["t1", "v1", "t1"]})
    assert summary(conn, change) == "Put 2 transactions to SHOP ONE in Health"


# --- both sides of a transfer ------------------------------------------------------------


def test_one_side_of_a_transfer_cannot_be_left_out(conn):
    changes.apply_now(conn, "pair_movements", {"transaction_id": "t2", "with_transaction_id": "u1"})
    change = propose(conn, "set_category", put("t1", "t2"))
    found = changes.get_change(conn, change)
    together = {r["transaction_id"]: r["together"] for r in found["rows"]}
    assert together == {"t1": [], "t2": ["u1"], "u1": ["t2"]} and found["can_leave_out"]
    before = dump(conn)
    for one_side in (["t2"], ["u1"]):
        with pytest.raises(ActionError, match="OWN.*OWN") as refused:
            changes.decide(conn, change, True, without=one_side)
        assert refused.value.code == "invalid_input" and dump(conn) == before
    assert changes.decide(conn, change, True, without=["t2", "u1"]).status == "applied"
    assert one(conn, "SELECT COUNT(*) FROM transaction_links") == 1
    assert [r[0] for r in conn.execute("SELECT transaction_id FROM annotations WHERE category = 'Shopping'")] == ["t1"]


def test_a_change_that_is_one_transfer_is_approved_or_declined_whole(conn):
    changes.apply_now(conn, "pair_movements", {"transaction_id": "t2", "with_transaction_id": "u1"})
    change = propose(conn, "set_category", put("t2"))
    assert not changes.get_change(conn, change)["can_leave_out"]
    before = dump(conn)
    with pytest.raises(ActionError, match="Leave at least one") as refused:
        changes.decide(conn, change, True, without=["t2", "u1"])
    assert refused.value.code == "invalid_input" and dump(conn) == before
    with pytest.raises(ActionError, match="both in or both out"):
        changes.decide(conn, change, True, without=["u1"])
    assert changes.decide(conn, change, True).status == "applied"


# --- a waiting change shows everything ---------------------------------------------------


def test_a_waiting_change_never_cuts_its_rows(path):
    ids = [f"w{n}" for n in range(150)]
    conn = payee_ledger(path, extra=tuple((tid, "W", "W") for tid in ids))
    for tid in ids:
        conn.execute(*label(tid, "Travel"))
    conn.commit()
    change = propose(conn, "clear_statement_labels", {"statement_id": "s1"})
    found = changes.get_change(conn, change)
    assert not found["can_leave_out"] and found["more"] == 0 and len(found["rows"]) >= 150
    changes.decide(conn, change, True)
    assert changes.get_change(conn, change)["more"] > 0
    conn.close()


# --- what is gone, who asks, and the day's point -----------------------------------------


def test_a_waiting_change_about_nothing_left_is_stale_and_does_not_count(conn):
    changes_made = [propose(conn, "add_note", {"transaction_id": "v2", "note": str(n)}) for n in range(20)]
    conn.execute("DELETE FROM transactions WHERE id = 'v2'")
    store.forget_transactions(conn, ["v2"])
    conn.commit()
    assert changes.waiting(conn) == []
    assert changes.outcome(conn, changes_made[0], "mcp")["status"] == "stale"
    with pytest.raises(ActionError) as refused:
        changes.decide(conn, changes_made[0], True)
    assert refused.value.code == "conflict"
    assert propose(conn, "add_person", {"name": "room again"})


@pytest.mark.parametrize("actor", ["mcp", "mcp:", "mcp: ", "agent", "", "UI"])
def test_an_actor_that_is_not_known_is_an_error(conn, actor):
    for make in (changes.propose, changes.apply_now, changes.propose_or_apply):
        with pytest.raises(ActionError) as refused:
            make(conn, "add_note", {"transaction_id": "t1", "note": "x"}, actor=actor)
        assert refused.value.code == "invalid_input"
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == 0


class _Busy:
    outside = True

    class Input(registry.ActionInput):
        pass

    class Output(registry.BaseModel):
        pass

    @staticmethod
    def describe(conn, inp, change):
        change.summary = "Try something"

    @staticmethod
    def perform(conn, inp, change):
        raise ActionError("conflict", "Busy.")


def test_failures_do_not_save_the_days_point_again(conn):
    registry.action(name="test_busy", effect="write", summary="x", tier="access")(_Busy)
    try:
        for _ in range(3):
            with pytest.raises(ActionError, match="Busy"):
                changes.decide(conn, propose(conn, "test_busy", {}), True)
    finally:
        del registry._registry["test_busy"]
    changes.decide(conn, propose(conn, "add_person", {"name": "a"}), True)
    assert [p["reason"] for p in restore_points.list_restore_points()] == ["assistant_day"]


def test_proposing_in_a_closed_month_is_an_action_error(conn):
    with pytest.raises(ActionError) as refused:
        propose(conn, "close_month", {"month": "2026-10"})
    assert refused.value.code == "conflict" and "not ready to close" in refused.value.message


# --- the checks that are easy to lose ----------------------------------------------------


def test_a_permission_taken_away_before_it_is_used_covers_nothing(conn, path, monkeypatch):
    allowed(conn)
    decide = engine._decide

    def revoked_first(*args, **kwargs):
        other = get_connection(path)
        permissions.revoke_all(other)
        other.close()
        return decide(*args, **kwargs)

    monkeypatch.setattr(engine, "_decide", revoked_first)
    found = changes.propose_or_apply(conn, "add_note", {"transaction_id": "t1", "note": "x"}, actor=AGENT)
    assert found.status == "waiting" and one(conn, "SELECT user_note FROM transactions WHERE id = 't1'") is None


def test_a_transaction_with_no_payee_asks(conn):
    conn.execute("UPDATE transactions SET counterparty_key = NULL WHERE id IN ('t1', 't3')")
    conn.commit()
    assert not fits(conn, "set_category", put("t1"))


def test_a_rule_counts_what_it_matches_in_closed_months(path):
    conn = payee_ledger(path, extra=(("w1", "SHOP TWO", "SHOP TWO"),))
    rule = changes.apply_now(conn, "create_rule", {"pattern": "shop two", "category": "Shopping"})[0].rule_id
    conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-10', '{}')")  # SHOP ONE's month
    conn.commit()
    assert fits(conn, "update_rule", {"rule_id": rule, "category": "Travel"})
    assert not fits(conn, "update_rule", {"rule_id": rule, "pattern": "shop"})
    conn.close()


def test_the_persons_yes_to_a_label_that_taught_nothing_survives_an_undo(conn):
    many = put("t1", "t3")
    changes.decide(conn, propose(conn, "set_category", many), True)
    second = propose(conn, "set_category", put("t1", "t3", category="Travel"))
    changes.decide(conn, second, True)
    changes.apply_now(conn, "set_category", put("t1", category="Travel"))  # only the marker changes
    changes.undo(conn, second)
    assert dict(conn.execute("SELECT transaction_id, category FROM annotations WHERE transaction_id IN ('t1', 't3')")) == {
        "t1": "Travel", "t3": "Shopping"}


@pytest.mark.parametrize("name", ["set_category", "confirm_guess"])
def test_what_was_left_out_is_not_decided_again_afterwards(conn, monkeypatch, name):
    for tid in ("t1", "v1", "v2"):
        conn.execute(*label(tid, "Travel"))
    conn.commit()
    asked: list = []
    monkeypatch.setattr(
        "finance_copilot.actions.write_labels.reevaluate_after_teaching",
        lambda c, taught, candidates, record: asked.extend(candidates) or [])
    monkeypatch.setattr("finance_copilot.actions.write_labels.embed_transactions", lambda *a, **k: 0)
    data = put("t1", "v1") if name == "set_category" else {
        "items": [{"transaction_id": t, "category": "Travel"} for t in ("t1", "v1")]}
    changes.decide(conn, propose(conn, name, data), True, without=["v1"])
    assert "v2" in asked and "v1" not in asked


def test_unticking_never_counts_more_than_was_proposed():
    def stats(confirmed):
        row = {"stage": "llm", "category": "Travel"}
        counts = dict.fromkeys(COUNTERS["feedback_stats"], 0)
        return Row("feedback_stats", row, {**row, **counts}, {**row, **counts, "confirmed": confirmed})

    def proposed(row):
        return [store.Entry.of(row)]

    left = frozenset({"v1"})
    assert engine._as_proposed(proposed(stats(2)), [stats(1)], left)
    assert not engine._as_proposed(proposed(stats(1)), [stats(2)], left)
