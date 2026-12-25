"""An agent's answer over several payees sets categories and teaches nothing."""
from __future__ import annotations

import pytest
from approval_helpers import payee_ledger
from changes_helpers import label, one

from finance_copilot import changes
from finance_copilot.db.queries.learned_rules import list_learned_rules, lookup_learned_rule
from finance_copilot.pipeline.counterparty import counterparty_history

AGENT = "mcp:Claude Code"
EXTRA = (("v1", "SHOP ONE", "SHOP ONE"), ("v2", "SHOP ONE", "SHOP ONE"), ("x1", "DINNER", "DINNER"), ("w1", "OTHER", "SHOP TWO"))


@pytest.fixture
def conn(tmp_path, monkeypatch):
    from finance_copilot.config import settings

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    conn = payee_ledger(path, extra=EXTRA)
    yield conn
    conn.close()


@pytest.fixture
def decided_again(monkeypatch):
    calls = []
    for module in ("finance_copilot.actions.write_labels", "finance_copilot.pipeline.annotate"):
        monkeypatch.setattr(f"{module}.reevaluate_after_teaching", lambda c, ids, *a, **k: calls.append(ids) or [])
    return calls


def put(*ids, category="Shopping"):
    return {"transaction_ids": list(ids), "values": {"category": category}}


def approve(conn, name, data, actor=AGENT, **more):
    change = changes.propose(conn, name, data, actor=actor)[1]
    assert changes.decide(conn, change, True, **more).status == "applied"
    return change


def marks(conn):
    return dict(conn.execute("SELECT transaction_id, no_teach FROM annotations"))


def taught(conn, key):
    return [r["category"] for r in counterparty_history(conn, key, "debit", before_txn_date=None)]


MANY = ("t1", "v1", "v2", "t3", "x1")


def test_several_payees_teach_nothing(conn, decided_again):
    change = approve(conn, "set_category", put(*MANY))
    assert set(marks(conn).values()) == {1} and len(marks(conn)) == 5
    assert lookup_learned_rule(conn, "SHOP ONE", "debit", before_txn_date=None) is None
    assert list_learned_rules(conn) == [] and taught(conn, "SHOP ONE") == []
    assert decided_again == []
    assert one(conn, "SELECT DISTINCT source FROM annotations") == "manual"
    changes.undo(conn, change)
    assert marks(conn) == {}


def test_one_payee_or_the_person_teach_as_before(conn, decided_again):
    approve(conn, "set_category", put("t1", "v1", "v2"))
    assert set(marks(conn).values()) == {0} and len(decided_again) == 1
    assert lookup_learned_rule(conn, "SHOP ONE", "debit", before_txn_date=None).category == "Shopping"
    changes.apply_now(conn, "set_category", put("t3", "u2"))
    assert marks(conn)["t3"] == 0 and len(decided_again) == 2
    approve(conn, "set_category", put("t2", "u1"), actor="ui")
    assert marks(conn)["t2"] == 0


def test_a_later_answer_from_the_person_clears_the_marker(conn, decided_again):
    approve(conn, "set_category", put(*MANY))
    changes.apply_now(conn, "set_category", {**put("t1"), "how": "edit"})
    changes.apply_now(conn, "confirm_guess", {
        "items": [{"transaction_id": "v1", "category": "Shopping"}], "guesses_only": False})
    changes.apply_now(conn, "set_category", put("v2"))
    changes.apply_now(conn, "set_tags", {"transaction_id": "t3", "tags": ["a"]})
    found = marks(conn)
    assert (found["t1"], found["v1"], found["v2"], found["t3"]) == (0, 0, 0, 1)
    assert taught(conn, "SHOP ONE") == ["Shopping"] * 3


def test_it_does_not_take_back_what_the_person_taught(conn, decided_again):
    changes.apply_now(conn, "set_category", put("t1", "v1"))
    # t1 and v1 are so already and are not written; what changes is two payees.
    approve(conn, "set_category", put("t1", "v1", "t3", "w1"))
    assert marks(conn) == {"t1": 0, "v1": 0, "t3": 1, "w1": 1}


def test_unticking_down_to_one_payee_still_teaches_nothing(conn, decided_again):
    approve(conn, "set_category", put("t1", "v1", "t3"), without=["t3"])
    assert marks(conn) == {"t1": 1, "v1": 1} and decided_again == []


def test_the_other_ways_to_answer(conn, decided_again):
    for tid in ("t1", "t3"):
        conn.execute(*label(tid, "Travel"))
    conn.execute(*label("v1", "Health", source="manual", confidence=1.0))
    conn.commit()
    approve(conn, "confirm_guess", {"items": [{"transaction_id": t, "category": "Travel"} for t in ("t1", "t3")]})
    assert (marks(conn)["t1"], marks(conn)["t3"]) == (1, 1)
    for tid in ("v2", "x1"):
        conn.execute(*label(tid, "Travel"))
    conn.commit()
    approve(conn, "apply_to_similar", {"annotation_id": "ann-v1", "transaction_ids": ["v2", "x1"]})
    assert (marks(conn)["v2"], marks(conn)["x1"]) == (1, 1) and decided_again == []


def test_a_rule_applied_by_an_agent_over_several_payees(conn, decided_again):
    rule = changes.apply_now(conn, "create_rule", {"pattern": "shop", "category": "Shopping"})[0].rule_id
    approve(conn, "apply_rule", {"rule_id": rule})
    assert set(marks(conn).values()) == {1} and decided_again == []


def test_with_no_marker_the_learned_rules_are_what_they_were(tmp_path):
    """Over the demo ledger: the guard's column changes nothing until something sets it."""
    from datetime import date

    from finance_copilot.db.connection import get_migrated_db
    from finance_copilot.db.queries import learned_rules
    from finance_copilot.demo_seed import seed

    conn = get_migrated_db(str(tmp_path / "demo.db"))
    seed(conn, date(2026, 11, 15))
    before = {(r.counterparty_key, r.direction): r for r in learned_rules.list_learned_rules(conn)}
    verified = conn.execute(
        "SELECT COUNT(*) FROM annotations WHERE source IN ('manual', 'imported')").fetchone()[0]
    assert before and verified
    # The query as it was before the marker.
    rows = conn.execute(
        "SELECT t.counterparty_key, t.debit_credit, a.category, a.subcategory, a.merchant, a.tags, a.annotated_at "
        "FROM annotations a JOIN transactions t ON t.id = a.transaction_id "
        "WHERE t.counterparty_key IS NOT NULL AND a.source IN ('imported', 'manual')").fetchall()
    groups: dict = {}
    for row in rows:
        groups.setdefault((row["counterparty_key"], row["debit_credit"]), []).append(dict(row))
    old = {k: r for k, g in groups.items() if (r := learned_rules._promote(*k, g)) is not None}
    assert before == old
