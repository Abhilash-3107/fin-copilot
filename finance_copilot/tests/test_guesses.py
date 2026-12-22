"""Best guesses in a month's figures: how many wait to be checked, the money out they make
up, the part of each breakdown row that is a guess, and the mark on each listed row."""
from __future__ import annotations

import pytest
from test_insights_accounts import add_account, link, make_conn, seed
from test_month_state import guess, statement

from finance_copilot.db.queries.insights import summarize_insights
from finance_copilot.db.queries.months import close_month, month_state
from finance_copilot.db.queries.transactions import list_transactions


@pytest.fixture(autouse=True)
def today(monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-12-05")


@pytest.fixture
def conn():
    conn = make_conn()
    conn.execute("DELETE FROM statements")
    acct = add_account(conn, "a", name="Kotak")
    statement(conn, acct, "k10", "2026-10-01", "2026-10-31")
    yield conn
    conn.close()


def rows(figures):
    return {c["category"]: c for c in figures["categories"]}


def extras(figures):
    return {e["key"]: e for e in figures["breakdown"]["extras"]}


def test_no_guesses(conn):
    seed(conn, "k10", "2026-10-02", 100, "debit", category="Shopping")
    figures = summarize_insights(conn, "2026-10")
    assert figures["guesses"] == {"count": 0, "set_aside": 0, "money_out": 0.0}
    assert rows(figures)["Shopping"]["guess"] == 0.0


def test_guesses_by_row_and_in_total(conn):
    seed(conn, "k10", "2026-10-02", 100, "debit", category="Shopping")
    guess(conn, "k10", "2026-10-03", 40.10)
    skipped = guess(conn, "k10", "2026-10-04", 0.20)
    conn.execute("UPDATE transactions SET review_snoozed_at = datetime('now') WHERE id = ?", (skipped,))
    guess(conn, "k10", "2026-10-05", 500, category="Transfers")
    guess(conn, "k10", "2026-10-06", 60, category="Income")
    guess(conn, "k10", "2026-10-07", 900, category="Investments")
    guess(conn, "k10", "2026-10-08", 70, "credit", category="Income")
    seed(conn, "k10", "2026-10-09", 33, "debit")  # no category: to categorise, not to check
    figures = summarize_insights(conn, "2026-10")
    # six guesses of any kind; the money out they make up leaves out the investment and the credit
    assert figures["guesses"] == {"count": 6, "set_aside": 1, "money_out": 600.30}
    assert figures["guesses"]["count"] == month_state(conn, "2026-10")["checklist"]["to_confirm"]["count"]
    assert rows(figures)["Shopping"]["guess"] == 40.30
    assert rows(figures)["Uncategorized"]["guess"] == 0.0
    assert {k: e["guess"] for k, e in extras(figures).items()} == {"transfers": 500.0, "other": 60.0}


def test_a_refund_comes_off_the_confirmed_part_first_and_a_guess_never_exceeds_its_row(conn):
    seed(conn, "k10", "2026-10-02", 100, "debit", category="Shopping")
    bought = guess(conn, "k10", "2026-10-03", 300)
    refund = seed(conn, "k10", "2026-10-09", 50, "credit", category="Income", subcategory="Refund")
    link(conn, bought, refund)
    figures = summarize_insights(conn, "2026-10")
    assert (rows(figures)["Shopping"]["net"], rows(figures)["Shopping"]["guess"]) == (350.0, 300.0)
    assert extras(figures)["paid_back"]["guess"] == 0.0
    more = seed(conn, "k10", "2026-10-10", 200, "credit", category="Shopping")
    figures = summarize_insights(conn, "2026-10")
    assert (rows(figures)["Shopping"]["net"], rows(figures)["Shopping"]["guess"]) == (150.0, 150.0)
    assert figures["guesses"]["money_out"] == 300.0 and more
    seed(conn, "k10", "2026-10-11", 400, "credit", category="Shopping")
    figures = summarize_insights(conn, "2026-10")
    assert (rows(figures)["Shopping"]["net"], rows(figures)["Shopping"]["guess"]) == (-250.0, 0.0)


def test_guesses_follow_the_account_filter(conn):
    other = add_account(conn, "b", "sbi", name="SBI")
    statement(conn, other, "s10", "2026-10-01", "2026-10-31")
    guess(conn, "k10", "2026-10-03", 40)
    guess(conn, "s10", "2026-10-03", 7)
    assert summarize_insights(conn, "2026-10", account_id=other)["guesses"] == {
        "count": 1, "set_aside": 0, "money_out": 7.0}


def test_listed_rows_say_which_are_guesses_and_a_closed_month_has_none(conn):
    sure = seed(conn, "k10", "2026-10-02", 100, "debit", category="Shopping")
    unsure = guess(conn, "k10", "2026-10-03", 40)
    flags = {r["id"]: r["guess"] for r in list_transactions(conn, month="2026-10", include_annotation=True)}
    assert flags == {sure: False, unsure: True}
    close_month(conn, "2026-10")
    flags = {r["id"]: r["guess"] for r in list_transactions(conn, month="2026-10", include_annotation=True)}
    assert flags == {sure: False, unsure: False}
    figures = summarize_insights(conn, "2026-10")
    assert figures["guesses"] == {"count": 0, "set_aside": 0, "money_out": 0.0}
    assert rows(figures)["Shopping"]["guess"] == 0.0 and rows(figures)["Shopping"]["net"] == 140.0


def test_the_guess_filter_counts_what_the_month_and_its_checklist_count(conn):
    from fastapi.testclient import TestClient

    from finance_copilot.api.deps import get_db
    from finance_copilot.main import app

    seed(conn, "k10", "2026-10-02", 100, "debit", category="Shopping")
    seed(conn, "k10", "2026-10-02", 33, "debit")
    a = guess(conn, "k10", "2026-10-03", 40)
    b = guess(conn, "k10", "2026-10-04", 70, "credit", category="Income")
    conn.execute("UPDATE transactions SET review_snoozed_at = datetime('now') WHERE id = ?", (b,))
    app.dependency_overrides[get_db] = lambda: conn
    try:
        client = TestClient(app)
        listed = client.get("/api/transactions?month=2026-10&guess=true").json()
        assert {r["id"] for r in listed} == {a, b}
        joined = client.get("/api/transactions?month=2026-10&guess=true&include=annotation&limit=1").json()
        assert [(r["id"], r["guess"]) for r in joined] == [(b, True)]
        rest = client.get(f"/api/transactions?month=2026-10&guess=true&include=annotation&after={b}").json()
        assert [r["id"] for r in rest] == [a]
        summary = client.get("/api/transactions/summary?month=2026-10&guess=true").json()
        assert summary == {"count": 2, "money_out": 40.0, "money_in": 70.0}
        assert summary["count"] == summarize_insights(conn, "2026-10")["guesses"]["count"]
        assert summary["count"] == month_state(conn, "2026-10")["checklist"]["to_confirm"]["count"]
        assert client.get("/api/transactions/summary?month=2026-10&guess=false").json()["count"] == 4
        assert client.get("/api/transactions?guess=true&q=nothing").json() == []
    finally:
        app.dependency_overrides.pop(get_db, None)


def test_a_policy_preview_leaves_closed_months_out(conn):
    from finance_copilot.api.routes.policies import PolicyBody, preview

    guess(conn, "k10", "2026-10-03", 40)
    body = PolicyBody(max_amount=100, category="Shopping")
    conn.execute("UPDATE transactions SET raw_description = 'UPI/ROHIT YADAV/123450000001/UPI', counterparty_key = 'rohit yadav'")
    before = preview(body, conn)["matches"]
    close_month(conn, "2026-10")
    assert before == 1 and preview(body, conn) == {"matches": 0}
