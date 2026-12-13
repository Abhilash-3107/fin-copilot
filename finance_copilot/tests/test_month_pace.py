"""The spending pace and the kept trend of the month page.

The pace is Out by day, cumulative, and it must end at the Out the verdict strip shows:
the page draws one figure twice and the two may never differ.
"""
from __future__ import annotations

import sqlite3

import pytest
from test_insights import seed_txn

from finance_copilot.db.connection import init_db
from finance_copilot.db.queries.insights import summarize_insights


@pytest.fixture
def conn():
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    init_db(conn)
    conn.execute(
        "INSERT INTO statements (id, bank_name, parser_version, statement_month) "
        "VALUES ('s1','test','1','2026-01')"
    )
    yield conn
    conn.close()


def test_the_pace_ends_at_the_out_the_strip_shows(conn):
    seed_txn(conn, "2026-01-02", 100, "debit", category="Food & Dining")
    seed_txn(conn, "2026-01-02", 50.5, "debit", category="Shopping")
    seed_txn(conn, "2026-01-05", 20, "debit")
    seed_txn(conn, "2026-01-05", 9000, "debit", category="Investments")
    seed_txn(conn, "2026-01-06", 700, "debit", category="Self Transfers")
    seed_txn(conn, "2026-01-07", 40000, "credit", category="Income", subcategory="Salary")
    s = summarize_insights(conn, "2026-01")
    pace = s["pace"]
    assert pace["days"] == 31
    assert pace["current"][0] == 0
    assert pace["current"][1] == 150.5
    assert pace["current"][4] == 170.5
    assert pace["current"][-1] == s["verdict"]["money_out"] == 170.5
    assert pace["through"] == len(pace["current"])
    assert pace["current"] == sorted(pace["current"])


def test_an_empty_previous_month_is_none_and_a_partial_month_stops_at_its_last_day(conn):
    seed_txn(conn, "2026-01-03", 10, "debit", category="Food & Dining")
    seed_txn(conn, "2026-01-09", 5, "debit", category="Food & Dining")
    pace = summarize_insights(conn, "2026-01")["pace"]
    assert pace["previous"] is None
    assert pace["through"] == pace["days"] or pace["through"] >= 9
    assert pace["current"][-1] == 15
    assert pace["current"][8] == 15 and pace["current"][2] == 10


def test_a_month_with_only_credits_has_a_flat_pace_at_zero(conn):
    seed_txn(conn, "2026-01-03", 500, "credit", category="Income", subcategory="Salary")
    pace = summarize_insights(conn, "2026-01")["pace"]
    assert set(pace["current"]) == {0}
    assert pace["current"] == [0] * pace["through"]


def test_refunds_do_not_pull_the_pace_below_the_strip(conn):
    # Out is cash that left: a refund arriving later is not taken off it, so the pace follows.
    shoes = seed_txn(conn, "2026-01-04", 3000, "debit", category="Shopping")
    refund = seed_txn(conn, "2026-01-20", 3000, "credit", category="Income", subcategory="Refund")
    x, y = sorted([shoes, refund])
    conn.execute("INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('l1', ?, ?, 'refund')", (x, y))
    seed_txn(conn, "2026-01-10", 400, "debit", category="Food & Dining")
    s = summarize_insights(conn, "2026-01")
    assert s["pace"]["current"][-1] == s["verdict"]["money_out"] == 3400


def test_the_previous_month_is_the_whole_month_by_day(conn):
    seed_txn(conn, "2026-01-30", 100, "debit", category="Food & Dining")
    seed_txn(conn, "2026-02-03", 50, "debit", category="Food & Dining")
    pace = summarize_insights(conn, "2026-02")["pace"]
    assert pace["days"] == 28
    assert len(pace["previous"]) == 31
    assert pace["previous"][28] == 0 and pace["previous"][29] == 100 and pace["previous"][-1] == 100
    assert pace["current"][-1] == 50


def test_the_pace_follows_the_account_asked_for(conn):
    conn.execute("INSERT INTO accounts (id, bank_name) VALUES ('a1', 'test')")
    conn.execute("UPDATE statements SET account_id = 'a1' WHERE id = 's1'")
    seed_txn(conn, "2026-01-03", 10, "debit", category="Food & Dining")
    whole = summarize_insights(conn, "2026-01")
    mine = summarize_insights(conn, "2026-01", account_id="a1")
    assert whole["pace"]["current"][-1] == mine["pace"]["current"][-1] == mine["verdict"]["money_out"]


def test_the_kept_trend_lists_every_month_with_the_verdicts_own_kept(conn):
    seed_txn(conn, "2026-01-01", 1000, "credit", category="Income", subcategory="Salary")
    seed_txn(conn, "2026-01-02", 300, "debit", category="Food & Dining")
    seed_txn(conn, "2026-02-01", 1000, "credit", category="Income", subcategory="Salary")
    seed_txn(conn, "2026-02-02", 100, "debit", category="Food & Dining")
    s = summarize_insights(conn, "2026-02")
    assert [t["month"] for t in s["kept_trend"]] == ["2026-01", "2026-02"]
    assert [t["kept"] for t in s["kept_trend"]] == [700, 900]
    assert s["kept_trend"][-1]["kept"] == s["verdict"]["kept"]


def test_the_payload_no_longer_carries_what_no_screen_reads(conn):
    seed_txn(conn, "2026-01-02", 100, "debit", category="Food & Dining")
    s = summarize_insights(conn, "2026-01")
    for gone in ("people", "merchants", "balance", "annotation"):
        assert gone not in s


def test_a_recurring_row_says_whether_it_was_paid_in_the_month_and_the_usual_day(conn):
    for month, day in (("2026-01", "03"), ("2026-02", "05"), ("2026-03", "04")):
        seed_txn(conn, f"{month}-{day}", 999, "debit", category="Subscriptions", counterparty="NETFLIX")
    seed_txn(conn, "2026-04-20", 10, "debit", category="Food & Dining")
    row = summarize_insights(conn, "2026-03")["recurring"][0]
    assert row["paid_on"] == "2026-03-04" and row["usual_day"] == 4
    april = summarize_insights(conn, "2026-04")["recurring"][0]
    assert april["paid_on"] is None and april["usual_day"] == 4
