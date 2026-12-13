"""Month state (R6 part A): the checklist, close and reopen, the snapshot, and the lock's
triggers. Open, ready and closed are decided here; what a closed month refuses is
test_month_lock.py."""
from __future__ import annotations

import json

import pytest
from test_insights_accounts import add_account, add_statement, make_conn, seed

from finance_copilot.db.queries.insights import summarize_insights
from finance_copilot.db.queries.months import (
    MonthConflict,
    close_month,
    month_state,
    month_states,
    reopen_month,
)


@pytest.fixture(autouse=True)
def today(monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-12-05")


@pytest.fixture
def conn():
    conn = make_conn()
    conn.execute("DELETE FROM statements")
    yield conn
    conn.close()


def statement(conn, account, sid, start, end, *, printed=True, checked=None, consistent=None):
    add_statement(conn, sid, account, start, end, start if printed else None, end if printed else None)
    if checked is not None:
        conn.execute(
            "UPDATE statements SET balance_checked = ?, balance_consistent = ? WHERE id = ?", (checked, consistent, sid)
        )


def ready_october(conn):
    """One account, October printed in full and balanced, every payment sorted."""
    acct = add_account(conn, "a", name="Kotak")
    statement(conn, acct, "k10", "2026-10-01", "2026-10-31", checked=3, consistent=3)
    seed(conn, "k10", "2026-10-02", 40000, "credit", category="Income", counterparty="acme")
    seed(conn, "k10", "2026-10-10", 450, "debit", category="Food & Dining", counterparty="swiggy", merchant="Swiggy")
    seed(conn, "k10", "2026-10-20", 900, "debit", category="Shopping", counterparty="amazon")
    return acct


def step(state, name):
    return state["checklist"][name]


def test_a_month_with_everything_done_is_ready(conn):
    ready_october(conn)
    state = month_state(conn, "2026-10")
    assert state["state"] == "ready"
    assert all(s["done"] for s in state["checklist"].values())
    assert step(state, "statements")["accounts"] == [
        {"account_id": step(state, "statements")["accounts"][0]["account_id"], "name": "Kotak",
         "state": "in", "from": "2026-10-01", "through": "2026-10-31", "balanced": True}
    ]
    assert state["closed_at"] is None and "summary" not in state


def test_no_statements_is_not_ready(conn):
    state = month_state(conn, "2026-10")
    assert state["state"] == "open"
    assert step(state, "statements") == {"done": False, "accounts": []}


def test_a_partial_statement_blocks(conn):
    acct = add_account(conn, "a", name="Kotak")
    statement(conn, acct, "k10", "2026-10-01", "2026-10-15")
    seed(conn, "k10", "2026-10-05", 10, "debit", category="Shopping")
    state = month_state(conn, "2026-10")
    entry = step(state, "statements")["accounts"][0]
    assert (entry["state"], entry["from"], entry["through"]) == ("partial", "2026-10-01", "2026-10-15")
    assert state["state"] == "open"


def test_an_unbalanced_statement_blocks_and_one_without_balances_does_not(conn):
    acct = ready_october(conn)
    conn.execute("UPDATE statements SET balance_checked = 3, balance_consistent = 2 WHERE id = 'k10'")
    state = month_state(conn, "2026-10")
    assert step(state, "statements")["accounts"][0]["balanced"] is False
    assert state["state"] == "open"
    conn.execute("UPDATE statements SET balance_checked = 0, balance_consistent = 0 WHERE id = 'k10'")
    state = month_state(conn, "2026-10")
    assert step(state, "statements")["accounts"][0]["balanced"] is None
    assert state["state"] == "ready"
    assert acct


def test_two_accounts_one_missing_blocks(conn):
    ready_october(conn)
    other = add_account(conn, "b", "sbi", name="SBI")
    statement(conn, other, "s9", "2026-09-01", "2026-09-30")
    seed(conn, "s9", "2026-09-04", 10, "debit", category="Shopping")
    state = month_state(conn, "2026-10")
    by_name = {a["name"]: a for a in step(state, "statements")["accounts"]}
    assert by_name["SBI"]["state"] == "missing" and by_name["SBI"]["through"] is None and by_name["SBI"]["from"] is None
    assert by_name["Kotak"]["state"] == "in"
    assert state["state"] == "open"


def test_an_account_last_used_two_months_ago_is_no_longer_expected(conn):
    ready_october(conn)
    old = add_account(conn, "b", "sbi", name="Old SBI")
    statement(conn, old, "s8", "2026-08-01", "2026-08-31")
    seed(conn, "s8", "2026-08-04", 10, "debit", category="Shopping")
    state = month_state(conn, "2026-10")
    assert [a["name"] for a in step(state, "statements")["accounts"]] == ["Kotak"]
    assert state["state"] == "ready"
    # but September expects it: it had a statement the month before
    assert "Old SBI" not in [a["name"] for a in step(month_state(conn, "2026-10"), "statements")["accounts"]]
    assert "Old SBI" in [a["name"] for a in step(month_state(conn, "2026-09"), "statements")["accounts"]]


def test_an_uncategorised_payment_blocks(conn):
    ready_october(conn)
    seed(conn, "k10", "2026-10-25", 120, "debit")
    seed(conn, "k10", "2026-10-26", 80, "debit", category="Uncategorized")
    state = month_state(conn, "2026-10")
    assert step(state, "uncategorised") == {"done": False, "count": 2, "amount": 200.0}
    assert state["state"] == "open"


def test_a_guess_in_the_queue_blocks_and_a_skipped_one_still_does(conn):
    ready_october(conn)
    guess = seed(conn, "k10", "2026-10-25", 120, "debit", category="Shopping", source="llm")
    conn.execute("UPDATE annotations SET confidence = 0.3 WHERE transaction_id = ?", (guess,))
    state = month_state(conn, "2026-10")
    assert step(state, "to_confirm") == {"done": False, "count": 1}
    assert step(state, "uncategorised")["done"] is True
    conn.execute("UPDATE transactions SET review_snoozed_at = datetime('now') WHERE id = ?", (guess,))
    assert step(month_state(conn, "2026-10"), "to_confirm") == {"done": False, "count": 1}


def test_a_month_with_only_a_skipped_item_is_not_ready(conn):
    acct = add_account(conn, "a", name="Kotak")
    statement(conn, acct, "k10", "2026-10-01", "2026-10-31")
    skipped = seed(conn, "k10", "2026-10-05", 10, "debit")
    conn.execute("UPDATE transactions SET review_snoozed_at = datetime('now') WHERE id = ?", (skipped,))
    state = month_state(conn, "2026-10")
    # it has no category, so it is the uncategorised step's, not counted again as a guess to confirm
    assert step(state, "uncategorised")["count"] == 1 and step(state, "to_confirm")["count"] == 0
    assert state["state"] == "open"


def test_the_two_sort_steps_partition_the_months_queue(conn):
    """To sort holds the month's unsorted payments and its guesses; the checklist counts
    each in exactly one step, so a user does not read 3 and 3 for the same three payments."""
    from finance_copilot.db.queries.annotations import list_review_queue

    ready_october(conn)
    seed(conn, "k10", "2026-10-25", 120, "debit")
    seed(conn, "k10", "2026-10-26", 80, "debit", category="Uncategorized")
    skipped = seed(conn, "k10", "2026-10-27", 80, "debit")
    conn.execute("UPDATE transactions SET review_snoozed_at = datetime('now') WHERE id = ?", (skipped,))
    guess = seed(conn, "k10", "2026-10-28", 120, "debit", category="Shopping", source="llm")
    conn.execute("UPDATE annotations SET confidence = 0.3 WHERE transaction_id = ?", (guess,))
    state = month_state(conn, "2026-10")
    assert (step(state, "uncategorised")["count"], step(state, "to_confirm")["count"]) == (3, 1)
    queue = len([r for r in list_review_queue(conn, 0.85)]) + 1  # the skipped one is not listed
    assert step(state, "uncategorised")["count"] + step(state, "to_confirm")["count"] == queue


def test_the_current_month_is_not_over_and_cannot_be_ready(conn, monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-10-20")
    ready_october(conn)
    state = month_state(conn, "2026-10")
    assert step(state, "month_over") == {"done": False, "days_left": 12}
    assert state["state"] == "open"
    monkeypatch.setenv("FC_TODAY", "2026-11-01")
    assert step(month_state(conn, "2026-10"), "month_over") == {"done": True, "days_left": 0}
    assert month_state(conn, "2026-10")["state"] == "ready"


def test_the_list_has_every_month_with_payments_and_the_current_one(conn):
    ready_october(conn)
    states = month_states(conn)
    assert [(s["month"], s["state"]) for s in states] == [("2026-10", "ready"), ("2026-12", "open")]


def test_closing_stores_the_snapshot_and_logs_it(conn):
    ready_october(conn)
    closed = close_month(conn, "2026-10")
    assert closed["state"] == "closed" and closed["closed_at"]
    assert [e["event"] for e in closed["events"]] == ["close"]
    summary = closed["summary"]
    assert summary["version"] == 1 and summary["month"] == "2026-10"
    assert summary["checklist"]["statements"]["done"] is True
    assert set(summary["figures"]) >= {"verdict", "breakdown", "recurring"}
    assert summary["learned"] == {"count": 0, "names": []}
    # stored as JSON, and the state read back is the same
    stored = json.loads(conn.execute("SELECT summary FROM month_closes").fetchone()[0])
    assert stored == summary
    assert month_state(conn, "2026-10")["state"] == "closed"


def test_close_when_not_ready_or_twice_is_refused(conn):
    ready_october(conn)
    seed(conn, "k10", "2026-10-25", 120, "debit")
    with pytest.raises(MonthConflict) as refused:
        close_month(conn, "2026-10")
    assert refused.value.code == "not_ready"
    assert refused.value.extra["open_steps"] == ["uncategorised", "to_confirm"]
    assert conn.execute("SELECT COUNT(*) FROM month_closes").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM month_events").fetchone()[0] == 0


def test_close_twice_and_reopen_a_month_that_is_not_closed(conn):
    ready_october(conn)
    close_month(conn, "2026-10")
    with pytest.raises(MonthConflict) as twice:
        close_month(conn, "2026-10")
    assert twice.value.code == "already_closed"
    with pytest.raises(MonthConflict) as never:
        reopen_month(conn, "2026-09")
    assert never.value.code == "not_closed"


def test_reopen_deletes_the_snapshot_logs_it_and_close_again_writes_a_new_one(conn):
    ready_october(conn)
    close_month(conn, "2026-10")
    reopened = reopen_month(conn, "2026-10")
    assert reopened["state"] == "ready" and "summary" not in reopened
    assert conn.execute("SELECT COUNT(*) FROM month_closes").fetchone()[0] == 0
    again = close_month(conn, "2026-10")
    assert [e["event"] for e in again["events"]] == ["close", "reopen", "close"]


def test_what_was_learned_names_the_payees_that_now_sort_themselves(conn):
    ready_october(conn)
    # A rule of the user's covers swiggy (raw 'X' is the seeded description, so give it a real one).
    conn.execute("UPDATE transactions SET raw_description = 'UPI/SWIGGY/412/UPI' WHERE counterparty_key = 'swiggy'")
    cat = conn.execute("SELECT id FROM categories WHERE name = 'Food & Dining' AND parent_id IS NULL").fetchone()[0]
    conn.execute(
        "INSERT INTO user_rules (id, pattern, category_id, enabled) VALUES ('r1', 'swiggy', ?, 1)", (cat,)
    )
    learned = close_month(conn, "2026-10")["summary"]["learned"]
    assert learned == {"count": 1, "names": ["Swiggy"]}


def test_after_close_the_live_insights_equal_the_snapshot(conn):
    ready_october(conn)
    closed = close_month(conn, "2026-10")["summary"]["figures"]
    live = summarize_insights(conn, "2026-10")
    for key, value in closed.items():
        assert live[key] == value, key


def test_an_accounts_first_month_counts_from_its_first_day(conn):
    """A card cycle of the 10th to the 9th, or a first statement that starts mid-month, is the
    account's first month in full: nothing before it was ever expected. Later months need every day."""
    acct = add_account(conn, "a", name="Card")
    statement(conn, acct, "c9", "2026-09-10", "2026-10-09")
    statement(conn, acct, "c10", "2026-10-10", "2026-11-09")
    seed(conn, "c9", "2026-09-12", 10, "debit", category="Shopping")
    seed(conn, "c10", "2026-10-12", 10, "debit", category="Shopping")
    september = step(month_state(conn, "2026-09"), "statements")["accounts"][0]
    assert (september["state"], september["from"], september["through"]) == ("in", "2026-09-10", "2026-09-30")
    october = step(month_state(conn, "2026-10"), "statements")["accounts"][0]
    assert (october["state"], october["from"]) == ("in", "2026-10-01")
    assert month_state(conn, "2026-09")["state"] == "ready"


def test_a_first_statement_without_printed_dates_starting_on_the_14th_closes_that_month(conn):
    acct = add_account(conn, "a", name="Kotak")
    statement(conn, acct, "k9", "2026-09-14", "2026-09-30", printed=False)
    seed(conn, "k9", "2026-09-14", 10, "debit", category="Shopping")
    seed(conn, "k9", "2026-09-30", 10, "debit", category="Shopping")
    assert month_state(conn, "2026-09")["state"] == "ready"
    assert close_month(conn, "2026-09")["state"] == "closed"


def test_a_later_month_with_a_hole_at_its_start_is_partial_and_so_is_a_first_month_ending_early(conn):
    acct = add_account(conn, "a", name="Kotak")
    statement(conn, acct, "k9", "2026-09-01", "2026-09-30")
    statement(conn, acct, "k10", "2026-10-05", "2026-10-31")
    seed(conn, "k9", "2026-09-04", 10, "debit", category="Shopping")
    seed(conn, "k10", "2026-10-06", 10, "debit", category="Shopping")
    entry = step(month_state(conn, "2026-10"), "statements")["accounts"][0]
    assert (entry["state"], entry["from"]) == ("partial", "2026-10-05")
    other = add_account(conn, "b", "sbi", name="SBI")
    statement(conn, other, "s11", "2026-11-14", "2026-11-20")
    seed(conn, "s11", "2026-11-15", 10, "debit", category="Shopping")
    assert step(month_state(conn, "2026-11"), "statements")["accounts"][1]["state"] == "partial"


def test_the_lock_triggers_exist_after_every_migration():
    """A later migration that rebuilds transactions, annotations or transaction_links drops
    their triggers with them. This fails the build when that happens."""
    conn = make_conn()
    found = {
        r["name"]: (r["tbl_name"], " ".join(r["sql"].split()))
        for r in conn.execute("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger'")
    }
    expected = {
        "lock_closed_transactions_insert": ("transactions", "BEFORE INSERT ON transactions"),
        "lock_closed_transactions_delete": ("transactions", "BEFORE DELETE ON transactions"),
        "lock_closed_transactions_update": ("transactions", "BEFORE UPDATE OF txn_date, amount, debit_credit ON transactions"),
        "lock_closed_annotations_insert": ("annotations", "BEFORE INSERT ON annotations"),
        "lock_closed_annotations_delete": ("annotations", "BEFORE DELETE ON annotations"),
        "lock_closed_annotations_update": (
            "annotations", "BEFORE UPDATE OF category_id, subcategory_id, source, transaction_id ON annotations"),
        "lock_closed_links_insert": ("transaction_links", "BEFORE INSERT ON transaction_links"),
        "lock_closed_links_delete": ("transaction_links", "BEFORE DELETE ON transaction_links"),
        "lock_closed_links_update": ("transaction_links", "BEFORE UPDATE OF txn_a, txn_b, link_type ON transaction_links"),
        "lock_closed_group_members_insert": ("transaction_group_members", "BEFORE INSERT ON transaction_group_members"),
        "lock_closed_group_members_delete": ("transaction_group_members", "BEFORE DELETE ON transaction_group_members"),
        "lock_closed_group_members_update": (
            "transaction_group_members", "BEFORE UPDATE OF txn_type, transaction_id, group_id ON transaction_group_members"),
    }
    for name, (table, event) in expected.items():
        assert name in found, f"{name} is missing"
        assert found[name][0] == table, name
        assert event in found[name][1], name
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert {"month_closes", "month_events"} <= tables
