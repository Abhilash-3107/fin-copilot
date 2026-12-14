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
    assert pace["days"] == 31
    assert pace["through"] == 9
    assert pace["current"] == [0, 0, 10, 10, 10, 10, 10, 10, 15]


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
    _statement(conn, "j", "a", "2026-01-01", "2026-01-31")
    _statement(conn, "f", "a", "2026-02-01", "2026-02-28")
    _spend(conn, "j", "2026-01", [30], 100)
    _spend(conn, "f", "2026-02", [3], 50)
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


def _statement(conn, sid, account, start, end):
    conn.execute("INSERT OR IGNORE INTO accounts (id, bank_name) VALUES (?, 'b')", (account,))
    conn.execute(
        "INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id,"
        " printed_start, printed_end) VALUES (?, 'b', '1', ?, ?, ?, ?)",
        (sid, start[:7], account, start, end),
    )


def _spend(conn, sid, month, days, amount):
    import ulid

    from finance_copilot.db.queries.annotations import insert_annotation
    from finance_copilot.models.annotation import Annotation

    for d in days:
        txn = str(ulid.ULID())
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)"
            " VALUES (?, ?, ?, ?, 'debit', 'x')",
            (txn, sid, f"{month}-{d:02d}", amount),
        )
        insert_annotation(conn, Annotation(
            id=str(ulid.ULID()), transaction_id=txn, category="Food & Dining", subcategory=None,
            merchant=None, tags="", confidence=1, source="manual"))


def test_the_previous_line_is_the_strips_comparison_when_accounts_are_covered_to_different_days(conn):
    _statement(conn, "k10", "kotak", "2026-10-01", "2026-10-31")
    _statement(conn, "s10", "sbi", "2026-10-01", "2026-10-31")
    _statement(conn, "k11", "kotak", "2026-11-01", "2026-11-15")
    _statement(conn, "s11", "sbi", "2026-11-01", "2026-11-05")
    _spend(conn, "k10", "2026-10", range(1, 32), 100)
    _spend(conn, "s10", "2026-10", range(1, 32), 10)
    _spend(conn, "k11", "2026-11", range(1, 16), 100)
    _spend(conn, "s11", "2026-11", range(1, 6), 10)
    s = summarize_insights(conn, "2026-11")
    pace = s["pace"]
    assert s["comparison"]["uniform"] is False
    # Each account is compared over the days it is covered, so the grey line ends where the strip's
    # previous Went out does: Kotak days 1-15 and SBI days 1-5 of October.
    assert pace["previous"][pace["through"] - 1] == s["verdict"]["prev"]["money_out"] == 1550
    assert pace["current"][-1] == s["verdict"]["money_out"] == 1550


def test_a_new_account_leaves_the_pace_with_no_previous_line(conn):
    _statement(conn, "k10", "kotak", "2026-10-01", "2026-10-31")
    _statement(conn, "k11", "kotak", "2026-11-01", "2026-11-30")
    _statement(conn, "h11", "hdfc", "2026-11-01", "2026-11-30")
    _spend(conn, "k10", "2026-10", range(1, 31), 100)
    _spend(conn, "k11", "2026-11", range(1, 31), 100)
    _spend(conn, "h11", "2026-11", [10], 5000)
    s = summarize_insights(conn, "2026-11")
    assert s["comparison"] is None and s["verdict"]["prev"] is None
    assert s["pace"]["previous"] is None


def test_a_missing_statement_for_one_account_leaves_the_pace_with_no_previous_line(conn):
    for sid, account, month, end in [
        ("k9", "kotak", "2026-09", "30"), ("k11", "kotak", "2026-11", "30"),
        ("s9", "sbi", "2026-09", "30"), ("s10", "sbi", "2026-10", "31"), ("s11", "sbi", "2026-11", "30"),
    ]:
        _statement(conn, sid, account, f"{month}-01", f"{month}-{end}")
        _spend(conn, sid, month, range(1, 29), 100 if account == "kotak" else 10)
    s = summarize_insights(conn, "2026-11")
    assert s["comparison"] is None
    assert s["pace"]["previous"] is None


def test_the_kept_trend_marks_the_month_the_statements_have_not_finished(conn):
    _statement(conn, "o", "a", "2026-10-01", "2026-10-31")
    _statement(conn, "n", "a", "2026-11-01", "2026-11-15")
    _spend(conn, "o", "2026-10", [3], 100)
    _spend(conn, "n", "2026-11", [3], 100)
    trend = summarize_insights(conn, "2026-11")["kept_trend"]
    assert [(t["month"], t["partial"]) for t in trend] == [("2026-10", False), ("2026-11", True)]
