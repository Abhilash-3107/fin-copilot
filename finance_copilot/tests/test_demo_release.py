"""What the sample ledger shows of the month's changes and of the tax evidence (R10)."""
from __future__ import annotations

from datetime import date

import pytest
from test_insights_accounts import make_conn

from finance_copilot.db.queries.changes import month_changes
from finance_copilot.db.queries.transactions import payment_months
from finance_copilot.db.queries.years import evidence, list_years
from finance_copilot.demo_seed import seed

# The 1st, a mid-month day, the end of February (and a leap day), the two ends of a financial year.
DAYS = [
    "2026-11-15", "2026-12-01", "2027-01-05", "2027-02-28", "2027-03-31", "2027-04-01",
    "2027-06-10", "2028-02-29",
]


@pytest.fixture(params=DAYS)
def seeded(request, monkeypatch):
    monkeypatch.setenv("FC_TODAY", request.param)
    conn = make_conn()
    seed(conn, date.fromisoformat(request.param))
    yield conn, date.fromisoformat(request.param)
    conn.close()


def _months(conn):
    return payment_months(conn)


def test_the_latest_complete_month_has_each_kind_of_finding(seeded):
    conn, today = seeded
    month = [m for m in _months(conn) if m < today.isoformat()[:7]][-1]
    found = month_changes(conn, month)
    assert [(c["type"], c["name"], c.get("before"), c.get("after", c.get("amount"))) for c in found["commitments"]] == [
        ("price", "Netflix", 649, 799), ("new", "YouTube Premium", None, 149),
    ]
    assert [(p["name"], p["amount"], p["extra"]) for p in found["paid_twice"]] == [("BigBasket", 346.5, 1)]
    assert len({p["ref"] for p in found["paid_twice"][0]["payments"]}) == 2
    assert [f["amount"] for f in found["fees"]["items"]] == [199, 35.82]


def test_no_other_month_says_anything_of_them(seeded):
    conn, today = seeded
    latest = [m for m in _months(conn) if m < today.isoformat()[:7]][-1]
    for month in _months(conn):
        if month == latest:
            continue
        found = month_changes(conn, month)
        assert (month, found["commitments"], found["paid_twice"], found["fees"]["items"]) == (month, [], [], [])


def test_the_double_payment_that_was_paid_back_is_in_the_month_before(seeded):
    conn, today = seeded
    latest = [m for m in _months(conn) if m < today.isoformat()[:7]][-1]
    before = _months(conn)[_months(conn).index(latest) - 1]
    rows = conn.execute(
        "SELECT debit_credit, COUNT(*) FROM transactions WHERE raw_description LIKE 'UPI/NYKAA/%' "
        "AND substr(txn_date, 1, 7) = ? GROUP BY debit_credit ORDER BY debit_credit", (before,)).fetchall()
    assert [tuple(r) for r in rows] == [("credit", 1), ("debit", 2)]


def test_the_current_financial_year_has_evidence(seeded):
    conn, today = seeded
    year = next(y for y in list_years(conn) if y["kind"] == "financial")
    assert year["start"] <= today.isoformat() <= year["end"]
    groups = {g["key"] for g in evidence(conn, year)}
    assert {"rent", "health_insurance", "donations", "tax"} <= groups


def test_balances_run_on_from_row_to_row(seeded):
    conn, _today = seeded
    rows = conn.execute(
        "SELECT s.account_id, t.amount, t.debit_credit, t.running_balance FROM transactions t "
        "JOIN statements s ON s.id = t.statement_id ORDER BY s.account_id, date(t.txn_date), t.id"
    ).fetchall()
    last = {}
    for account, amount, way, balance in rows:
        if account in last:
            assert balance == pytest.approx(last[account] + (amount if way == "credit" else -amount), abs=0.005)
        assert balance > 0
        last[account] = balance
