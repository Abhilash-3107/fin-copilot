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
    assert step(state, "statements") == {"done": False, "accounts": [], "required": True}


def test_an_account_that_stopped_mid_month_is_shown_and_does_not_block(conn):
    acct = add_account(conn, "a", name="Kotak")
    statement(conn, acct, "k10", "2026-10-01", "2026-10-15")
    seed(conn, "k10", "2026-10-05", 10, "debit", category="Shopping")
    state = month_state(conn, "2026-10")
    entry = step(state, "statements")["accounts"][0]
    assert (entry["state"], entry["from"], entry["through"]) == ("partial", "2026-10-01", "2026-10-15")
    assert state["state"] == "ready"
    assert close_month(conn, "2026-10")["state"] == "closed"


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


def test_an_account_with_nothing_in_the_month_is_not_listed_and_does_not_block(conn):
    ready_october(conn)
    other = add_account(conn, "b", "sbi", name="SBI")
    statement(conn, other, "s9", "2026-09-01", "2026-09-30")
    seed(conn, "s9", "2026-09-04", 10, "debit", category="Shopping")
    state = month_state(conn, "2026-10")
    assert [a["name"] for a in step(state, "statements")["accounts"]] == ["Kotak"]
    assert state["state"] == "ready"
    assert "SBI" in [a["name"] for a in step(month_state(conn, "2026-09"), "statements")["accounts"]]


def test_one_failed_balance_among_two_accounts_blocks_the_close(conn):
    ready_october(conn)
    other = add_account(conn, "b", "sbi", name="SBI")
    statement(conn, other, "s10", "2026-10-01", "2026-10-12", checked=2, consistent=1)
    seed(conn, "s10", "2026-10-04", 10, "debit", category="Shopping")
    with pytest.raises(MonthConflict) as refused:
        close_month(conn, "2026-10")
    assert refused.value.extra["open_steps"] == ["statements"]


def test_a_month_no_statement_touches_cannot_close(conn):
    ready_october(conn)
    with pytest.raises(MonthConflict) as refused:
        close_month(conn, "2026-08")
    assert refused.value.extra["open_steps"] == ["statements"]


def test_an_uncategorised_payment_blocks(conn):
    ready_october(conn)
    seed(conn, "k10", "2026-10-25", 120, "debit")
    seed(conn, "k10", "2026-10-26", 80, "debit", category="Uncategorized")
    state = month_state(conn, "2026-10")
    assert step(state, "uncategorised") == {"done": False, "count": 2, "amount": 200.0, "required": True}
    assert state["state"] == "open"


def guess(conn, stmt, date, amount, dc="debit", category="Shopping", **kwargs):
    """A machine label below the review bar."""
    txn = seed(conn, stmt, date, amount, dc, category=category, source="llm", **kwargs)
    conn.execute("UPDATE annotations SET confidence = 0.3 WHERE transaction_id = ?", (txn,))
    return txn


def test_a_guess_is_shown_as_open_and_does_not_block_skipped_or_not(conn):
    ready_october(conn)
    txn = guess(conn, "k10", "2026-10-25", 120)
    state = month_state(conn, "2026-10")
    assert step(state, "to_confirm") == {"done": False, "count": 1, "required": False}
    assert step(state, "uncategorised")["done"] is True
    assert {n: s["required"] for n, s in state["checklist"].items()} == {
        "statements": True, "uncategorised": True, "to_confirm": False, "month_over": True}
    assert state["state"] == "ready"
    conn.execute("UPDATE transactions SET review_snoozed_at = datetime('now') WHERE id = ?", (txn,))
    assert step(month_state(conn, "2026-10"), "to_confirm")["count"] == 1


def test_open_steps_of_a_refusal_list_required_steps_only(conn):
    ready_october(conn)
    guess(conn, "k10", "2026-10-25", 120)
    seed(conn, "k10", "2026-10-26", 80, "debit")
    with pytest.raises(MonthConflict) as refused:
        close_month(conn, "2026-10")
    assert refused.value.extra["open_steps"] == ["uncategorised"]


def queue_readings(conn, txn):
    """What every reader of the queue condition says about one payment."""
    from finance_copilot.db.queries.annotations import (
        count_in_review_queue,
        list_review_queue,
        queue_counts,
        sorted_counts_by_statement,
        sorted_payment_coverage,
    )

    return {
        "listed": txn in {i["transaction_id"] for i in list_review_queue(conn, 0.85)},
        "counted": count_in_review_queue(conn, 0.85, [txn]),
        "counts": queue_counts(conn, 0.85),
        "sorted": sorted_counts_by_statement(conn, 0.85)["k10"],
        "coverage": sorted_payment_coverage(conn, 0.85, "m")[1],
    }


def test_closing_with_open_guesses_takes_them_out_of_the_queue_until_reopened(conn):
    ready_october(conn)
    txn = guess(conn, "k10", "2026-10-25", 120)
    before = queue_readings(conn, txn)
    assert (before["listed"], before["counted"], before["counts"]["guesses"]) == (True, 1, 1)
    assert (before["sorted"], before["coverage"]) == (3, 3)
    figures_before = summarize_insights(conn, "2026-10")

    closed = close_month(conn, "2026-10")
    assert step(closed, "to_confirm") == {"done": False, "count": 1, "required": False}
    after = queue_readings(conn, txn)
    assert (after["listed"], after["counted"], after["counts"]["guesses"]) == (False, 0, 0)
    assert (after["sorted"], after["coverage"]) == (4, 4)
    # the guess counts under its guessed category before and after
    live = summarize_insights(conn, "2026-10")
    assert live["verdict"] == figures_before["verdict"]
    assert [(c["category"], c["net"]) for c in live["categories"]] == [
        (c["category"], c["net"]) for c in figures_before["categories"]]
    for key, value in closed["summary"]["figures"].items():
        assert live[key] == value, key

    reopen_month(conn, "2026-10")
    assert queue_readings(conn, txn) == before


def test_no_background_writer_touches_a_closed_months_guesses(conn):
    from finance_copilot.db.queries.annotations import count_snoozed, unsnooze_all
    from finance_copilot.pipeline.annotate import (
        reevaluate_after_policy_change,
        rescore_review_queue,
    )

    ready_october(conn)
    txn = guess(conn, "k10", "2026-10-25", 120)
    conn.execute("UPDATE transactions SET review_snoozed_at = '2026-11-01' WHERE id = ?", (txn,))
    close_month(conn, "2026-10")
    row = "SELECT * FROM annotations WHERE transaction_id = ?"
    before = dict(conn.execute(row, (txn,)).fetchone())
    assert rescore_review_queue(conn) == [] and reevaluate_after_policy_change(conn) == []
    assert dict(conn.execute(row, (txn,)).fetchone()) == before
    # Bring back skipped: a closed month's skip is left as it was.
    assert count_snoozed(conn, 0.85) == 0 and unsnooze_all(conn, 0.85) == 0
    assert conn.execute("SELECT review_snoozed_at FROM transactions WHERE id = ?", (txn,)).fetchone()[0]


def test_a_snapshot_from_before_required_reads_the_same(conn):
    ready_october(conn)
    close_month(conn, "2026-10")
    summary = json.loads(conn.execute("SELECT summary FROM month_closes").fetchone()[0])
    for item in summary["checklist"].values():
        del item["required"]
    conn.execute("UPDATE month_closes SET summary = ?", (json.dumps(summary),))
    state = month_state(conn, "2026-10")
    assert state["state"] == "closed" and state["checklist"] == summary["checklist"]
    assert state["summary"] == summary
    assert [s["state"] for s in month_states(conn)] == ["closed", "open"]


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
    assert step(state, "month_over") == {"done": False, "days_left": 12, "required": True}
    assert state["state"] == "open"
    monkeypatch.setenv("FC_TODAY", "2026-11-01")
    assert step(month_state(conn, "2026-10"), "month_over") == {"done": True, "days_left": 0, "required": True}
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
    assert summary["learned"]["count"] == 3  # one answer for each payee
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
    assert refused.value.extra["open_steps"] == ["uncategorised"]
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
    # The others were answered too, and then forgotten in Settings.
    conn.execute(
        "INSERT INTO learned_rule_suppressions (counterparty_key, direction) "
        "SELECT DISTINCT counterparty_key, debit_credit FROM transactions")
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
    assert step(month_state(conn, "2026-11"), "statements")["accounts"][0]["state"] == "partial"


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


def open_pair_question(conn):
    """A guess of Transfers on 31 October that may be the other side of a credit in another
    account on 1 November: the question of whether they are one transfer is open."""
    a, b = add_account(conn, "a", name="Kotak"), add_account(conn, "b", "sbi", name="SBI")
    statement(conn, a, "k10", "2026-10-01", "2026-10-31")
    statement(conn, b, "s11", "2026-11-01", "2026-11-30")
    asked = guess(conn, "k10", "2026-10-31", 500, category="Transfers")
    other = guess(conn, "s11", "2026-11-01", 500, "credit", category="Income")
    return asked, other


def test_an_open_transfer_question_holds_the_months_of_both_payments_open(conn):
    open_pair_question(conn)
    before = summarize_insights(conn, "2026-10")["categories"]
    assert step(month_state(conn, "2026-10"), "uncategorised") == {
        "done": False, "count": 1, "amount": 500.0, "required": True}
    assert step(month_state(conn, "2026-11"), "uncategorised") == {
        "done": False, "count": 1, "amount": 500.0, "required": True, "other_months": ["2026-10"], "elsewhere": 1}
    for month in ("2026-10", "2026-11"):
        with pytest.raises(MonthConflict) as refused:
            close_month(conn, month)
        assert refused.value.extra["open_steps"] == ["uncategorised"]
    assert summarize_insights(conn, "2026-10")["categories"] == before


def test_answering_the_transfer_question_lets_the_later_month_close(conn):
    asked, _other = open_pair_question(conn)
    conn.execute("UPDATE annotations SET source = 'manual' WHERE transaction_id = ?", (asked,))
    assert close_month(conn, "2026-11")["state"] == "closed"


def test_a_transfer_question_inside_one_month_is_counted_once(conn):
    a, b = add_account(conn, "a", name="Kotak"), add_account(conn, "b", "sbi", name="SBI")
    statement(conn, a, "k10", "2026-10-01", "2026-10-31")
    statement(conn, b, "s10", "2026-10-01", "2026-10-31")
    guess(conn, "k10", "2026-10-10", 500, category="Transfers")
    guess(conn, "s10", "2026-10-11", 500, "credit", category="Income")
    assert step(month_state(conn, "2026-10"), "uncategorised") == {
        "done": False, "count": 1, "amount": 500.0, "required": True}


def test_closing_a_month_is_seen_by_the_cached_offsets(tmp_path):
    """A close can end a transfer question, which changes what a refund comes off."""
    from finance_copilot.db.connection import get_connection, init_db

    conn = get_connection(str(tmp_path / "offsets.db"))
    init_db(conn)
    a, b = add_account(conn, "a", name="Kotak"), add_account(conn, "b", "sbi", name="SBI")
    statement(conn, a, "k10", "2026-10-01", "2026-10-31")
    statement(conn, b, "s11", "2026-11-01", "2026-11-30")
    seed(conn, "k10", "2026-10-05", 500, "debit", category="Shopping", counterparty="shop")
    guess(conn, "k10", "2026-10-30", 500, category="Transfers", counterparty="ravi")
    seed(conn, "k10", "2026-10-31", 500, "credit", category="Income", subcategory="Refund", counterparty="ravi")
    guess(conn, "s11", "2026-11-01", 500, "credit", category="Income")
    conn.commit()

    def rows():
        return {c["category"]: c["net"] for c in summarize_insights(conn, "2026-10")["categories"]}

    assert rows() == {"Shopping": 500.0, "Uncategorized": 500.0}
    # Closed by hand: the app now refuses this close, but ledgers already closed exist.
    conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-11', '{}')")
    conn.commit()
    assert rows() == {"Shopping": 0.0}
    conn.close()
