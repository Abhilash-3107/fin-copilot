"""Money Map over months (GET /api/insights/habits): the same definitions as one month's
insights, on the sample ledger and on the ledgers that are awkward."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from test_insights_accounts import add_account, make_conn, seed
from test_month_state import statement

from finance_copilot.clock import today
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.db.queries.habits import habits
from finance_copilot.db.queries.insights import summarize_insights
from finance_copilot.demo_seed import seed as seed_demo


@pytest.fixture(autouse=True)
def pinned_today(monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-11-15")


@pytest.fixture
def conn():
    conn = make_conn()
    conn.execute("DELETE FROM statements")
    yield conn
    conn.close()


def account(conn, key="a", bank="kotak", name="Kotak", months=()):
    """An account with one printed statement for each of `months` (of 2026)."""
    acct = add_account(conn, key, bank, name=name)
    for m in months:
        end = {2: 28, 4: 30, 6: 30, 9: 30, 11: 30}.get(m, 31)
        statement(conn, acct, f"{key}{m}", f"2026-{m:02d}-01", f"2026-{m:02d}-{end}")
    return acct


def cents(value):
    return round(value * 100)


def check(conn, result, account_id=None):
    """The identities that hold on any ledger."""
    for month in result["months"]:
        assert cents(sum(r["total"] for r in month["rows"])) == cents(month["money_out"]), month["month"]
        if month["status"] == "missing":
            assert (month["money_in"], month["money_out"], month["invested"], month["rows"]) == (0, 0, 0, [])
            continue
        one = summarize_insights(conn, month["month"], account_id=account_id)
        if one["month"] != month["month"]:  # a month with a statement and no payment
            continue
        for key in ("money_in", "money_out", "invested"):
            assert month[key] == one["verdict"][key], (month["month"], key)
        expected = {c["category"]: c["net"] for c in one["categories"] if c["net"]}
        expected.update({e["key"]: e["total"] for e in one["breakdown"]["extras"]})
        assert {r["key"]: r["total"] for r in month["rows"]} == expected, month["month"]
    complete = [m for m in result["months"] if m["status"] == "complete"]
    assert result["enough"] == {
        "complete": len(complete), "compare": len(complete) >= 2, "trends": len(complete) >= 3}
    average = result["average"]
    if not complete:
        assert average is None
        return
    for key in ("money_in", "money_out"):
        assert abs(cents(average[key]) - sum(cents(m[key]) for m in complete) / len(complete)) <= 0.5 + 1e-6
    assert cents(sum(r["total"] for r in average["rows"])) == cents(average["money_out"])
    assert cents(average["not_spent"]) == cents(average["money_in"]) - cents(average["money_out"])
    assert len(result["findings"]) <= 3
    assert not {"Self Transfers", "Investments"} & (
        {r["key"] for m in result["months"] for r in m["rows"]} | {c["key"] for c in result["categories"]})


def test_an_empty_ledger(conn):
    result = habits(conn)
    assert result == {
        "months": [], "average": None, "categories": [], "unusual": [], "recurring": [], "frequent": [],
        "findings": [], "enough": {"complete": 0, "compare": False, "trends": False},
    }


def test_one_month(conn):
    account(conn, months=[10])
    seed(conn, "a10", "2026-10-02", 500, "debit", category="Shopping", counterparty="amazon")
    result = habits(conn)
    check(conn, result)
    assert [(m["month"], m["status"]) for m in result["months"]] == [("2026-10", "complete")]
    assert result["unusual"] == [] and result["findings"] == []
    shopping = result["categories"][0]
    assert (shopping["average"], shopping["recent"], shopping["moved"]) == (500.0, None, None)
    assert shopping["payees"] == [{"label": "X", "keys": ["AMAZON"], "count": 1, "total": 500.0}]


def test_a_gap_month_and_an_unfinished_one(conn):
    account(conn, months=[8, 10])
    statement(conn, conn.execute("SELECT id FROM accounts").fetchone()[0], "a11", "2026-11-01", "2026-11-12")
    seed(conn, "a8", "2026-08-02", 100, "debit", category="Shopping")
    seed(conn, "a10", "2026-10-02", 300, "debit", category="Shopping")
    seed(conn, "a11", "2026-11-03", 900, "debit", category="Shopping")
    result = habits(conn)
    check(conn, result)
    assert [(m["month"], m["status"]) for m in result["months"]] == [
        ("2026-08", "complete"), ("2026-09", "missing"), ("2026-10", "complete"), ("2026-11", "partial")]
    assert result["average"]["money_out"] == 200.0
    assert [u["month"] for u in result["unusual"]] == ["2026-08", "2026-10"]
    assert result["unusual"][1]["difference"] == 100.0
    assert [r["key"] for r in result["unusual"][1]["rows"]] == ["Shopping"]


def test_a_month_no_account_reaches_the_end_of_is_partial(conn):
    acct = account(conn)
    statement(conn, acct, "a10", "2026-10-01", "2026-10-20")
    seed(conn, "a10", "2026-10-02", 100, "debit", category="Shopping")
    assert habits(conn)["months"][0]["status"] == "partial"
    other = account(conn, "b", "sbi", "SBI", months=[10])
    assert other and habits(conn)["months"][0]["status"] == "complete"


def test_the_current_month_is_partial_however_far_the_statement_reaches(conn):
    account(conn, months=[11])
    seed(conn, "a11", "2026-11-02", 100, "debit", category="Shopping")
    result = habits(conn)
    assert result["months"][0]["status"] == "partial" and result["average"] is None
    assert result["categories"][0]["average"] is None


def test_refunds_landing_in_a_later_month_a_month_of_zero_income_and_uneven_averages(conn):
    account(conn, months=[8, 9, 10])
    bought = seed(conn, "a8", "2026-08-05", 100, "debit", category="Shopping", counterparty="amazon")
    seed(conn, "a8", "2026-08-01", 1000, "credit", category="Income")
    seed(conn, "a9", "2026-09-05", 100.01, "debit", category="Food & Dining")
    seed(conn, "a9", "2026-09-06", 40, "credit", category="Shopping", counterparty="amazon")
    seed(conn, "a10", "2026-10-05", 100, "debit", category="Food & Dining")
    seed(conn, "a10", "2026-10-06", 100, "debit", category="Transfers", counterparty="ravi")
    seed(conn, "a10", "2026-10-07", 5000, "debit", category="Investments")
    result = habits(conn)
    check(conn, result)
    september = result["months"][1]
    assert september["money_in"] == 40.0 and bought
    assert {r["key"]: r["total"] for r in september["rows"]} == {
        "Food & Dining": 100.01, "Shopping": -40.0, "paid_back": 40.0}
    assert result["average"]["money_out"] == 133.34
    transfers = next(c for c in result["categories"] if c["key"] == "transfers")
    assert transfers["payees"][0]["keys"] == ["RAVI"]
    assert [p["keys"] for p in result["frequent"]] == [["AMAZON"]]


def test_two_accounts_and_the_account_filter(conn):
    one = account(conn, months=[8, 9, 10])
    two = account(conn, "b", "sbi", "SBI", months=[9])
    for stmt, month, amount in (("a8", 8, 10), ("a9", 9, 20), ("a10", 10, 30), ("b9", 9, 5)):
        seed(conn, stmt, f"2026-{month:02d}-03", amount, "debit", category="Shopping")
    check(conn, habits(conn))
    for acct, months in ((one, ["2026-08", "2026-09", "2026-10"]), (two, ["2026-09"])):
        result = habits(conn, account_id=acct)
        check(conn, result, account_id=acct)
        assert [m["month"] for m in result["months"]] == months


def six_months(conn, shopping):
    account(conn, months=[5, 6, 7, 8, 9, 10])
    for month, amount in zip(range(5, 11), shopping, strict=True):
        seed(conn, f"a{month}", f"2026-{month:02d}-03", 1000, "debit", category="Housing", counterparty="landlord")
        seed(conn, f"a{month}", f"2026-{month:02d}-04", amount, "debit", category="Shopping")


def test_change_moved_and_the_findings(conn):
    six_months(conn, [100, 101, 102, 200, 201, 202])
    result = habits(conn)
    check(conn, result)
    by_key = {c["key"]: c for c in result["categories"]}
    assert {k: by_key["Shopping"][k] for k in ("average", "recent", "earlier", "change", "moved")} == {
        "average": 151.0, "recent": 201.0, "earlier": 101.0, "change": 100.0, "moved": True}
    assert by_key["Housing"]["moved"] is False
    assert result["findings"] == [
        {"type": "rising", "key": "Shopping", "label": "Shopping", "recent": 201.0, "earlier": 101.0,
         "change": 100.0},
        {"type": "recurring_total", "monthly": 1000, "yearly": 12000, "count": 1},
    ]
    assert result["recurring"][0]["yearly"] == 12000 and result["recurring"][0]["spending"] is True


def test_a_change_under_a_tenth_has_not_moved(conn):
    six_months(conn, [100, 101, 102, 106, 107, 108])
    result = habits(conn)
    assert not any(c["moved"] for c in result["categories"])
    assert [f["type"] for f in result["findings"]] == ["recurring_total"]


def test_an_unusual_month_is_a_finding(conn):
    six_months(conn, [100, 100, 100, 105, 105, 900])
    result = habits(conn)
    check(conn, result)
    finding = next(f for f in result["findings"] if f["type"] == "unusual_month")
    assert (finding["month"], finding["money_out"]) == ("2026-10", 1900.0)
    assert finding["difference"] == round(1900.0 - result["average"]["money_out"], 2)
    assert [r["key"] for r in finding["rows"]] == ["Shopping"]
    six = habits(conn, months=6)["categories"]
    assert six == habits(conn, months=12)["categories"]


def test_the_window_is_six_or_twelve_months_and_earlier_looks_back_twelve(conn):
    six_months(conn, [100, 100, 100, 200, 200, 200])
    for month in (3, 4):
        statement(conn, conn.execute("SELECT id FROM accounts").fetchone()[0], f"a{month}",
                  f"2026-{month:02d}-01", f"2026-{month:02d}-{31 if month == 3 else 30}")
        seed(conn, f"a{month}", f"2026-{month:02d}-04", 40, "debit", category="Shopping")
    six, twelve = habits(conn, months=6), habits(conn, months=12)
    assert len(six["months"]) == 6 and len(twelve["months"]) == 8
    earlier = {c["key"]: c["earlier"] for c in six["categories"]}
    assert earlier["Shopping"] == 76.0  # (40 + 40 + 100 + 100 + 100) / 5


def test_the_sample_ledger(monkeypatch):
    from finance_copilot.main import app

    conn = get_connection()
    init_db(conn)
    seed_demo(conn, today())
    conn.commit()
    client = TestClient(app)
    for months in (6, 12):
        result = client.get(f"/api/insights/habits?months={months}").json()
        check(conn, result)
        assert result == habits(conn, months=months)
        assert result["enough"]["trends"] and result["findings"] and result["recurring"]
    for row in conn.execute("SELECT id FROM accounts").fetchall():
        check(conn, client.get(f"/api/insights/habits?account_id={row['id']}").json(), account_id=row["id"])
    assert client.get("/api/insights/habits?account_id=nope").status_code == 404
    assert client.get("/api/insights/habits?months=7").status_code == 422
    assert len(client.get("/api/insights/habits").json()["months"]) <= 6
    conn.close()
