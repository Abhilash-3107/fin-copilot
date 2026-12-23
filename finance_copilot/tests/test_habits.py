"""Money Map over months (GET /api/insights/habits): the same definitions as one month's
insights, on the sample ledger and on the ledgers that are awkward."""
from __future__ import annotations

import calendar
from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient
from test_insights_accounts import add_account, make_conn, seed
from test_month_state import statement

from finance_copilot.clock import today
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.db.queries.habits import _reasons, habits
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
    year = habits(conn, months=12, account_id=account_id)["months"]
    lookback = sum(m["status"] == "complete" for m in year)
    assert result["enough"] == {"complete": lookback, "compare": lookback >= 2, "trends": lookback >= 3}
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
        "history": 0, "compared": None, "accounts_changed": None,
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
    assert result["unusual"] == []


def test_a_month_an_account_does_not_reach_the_end_of_is_partial(conn):
    acct = account(conn)
    statement(conn, acct, "a10", "2026-10-01", "2026-10-20")
    seed(conn, "a10", "2026-10-02", 100, "debit", category="Shopping")
    assert habits(conn)["months"][0]["status"] == "partial"
    account(conn, "b", "sbi", "SBI", months=[10])
    month = habits(conn)["months"][0]
    # One account covering the month is not enough: the other one's share of it is missing.
    assert month["status"] == "partial"
    assert month["short"] == [{"name": "Kotak", "from": "2026-10-01", "through": "2026-10-20"}]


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
    assert result["frequent"] == []  # nowhere gone to three times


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


# ---------------------------------------------------------------------------
# Each rule, on both sides of its line, with figures worked out by hand
# ---------------------------------------------------------------------------


def months_of(conn, categories, *, year=2026, first=5, key="a"):
    """An account with a full printed statement for each month from `first` (May) on, and
    one payment a month in each category of `categories` ({name: [amounts]}, None or 0 for
    none). The payee is the category's name."""
    acct = add_account(conn, key, "kotak", name=key.upper())
    count = max(len(amounts) for amounts in categories.values())
    for n in range(count):
        y, m = divmod(year * 12 + first - 1 + n, 12)
        stmt = f"{key}{y}-{m + 1:02d}"
        last = calendar.monthrange(y, m + 1)[1]
        statement(conn, acct, stmt, f"{y}-{m + 1:02d}-01", f"{y}-{m + 1:02d}-{last}")
        for name, amounts in categories.items():
            if n < len(amounts) and amounts[n]:
                seed(conn, stmt, f"{y}-{m + 1:02d}-03", amounts[n], "debit", category=name, counterparty=name)
    return acct


def by_key(result):
    return {c["key"]: c for c in result["categories"]}


def finding(result, kind):
    return next((f for f in result["findings"] if f["type"] == kind), None)


@pytest.mark.parametrize(("recent", "moved"), [(1100, True), (1099.99, False), (900, True), (900.01, False)])
def test_moved_needs_a_change_of_a_tenth_of_what_it_was(conn, recent, moved):
    months_of(conn, {"Shopping": [1000] * 3 + [recent] * 3})
    assert by_key(habits(conn))["Shopping"]["moved"] is moved


@pytest.mark.parametrize(("rent", "moved"), [(4875, True), (4875.02, False)])
def test_moved_needs_a_change_of_a_hundredth_of_a_months_spending(conn, rent, moved):
    # A month's spending averages rent + 125: 5,000 (50 is a hundredth) or 5,000.02.
    months_of(conn, {"Shopping": [100] * 3 + [150] * 3, "Housing": [rent] * 6})
    assert by_key(habits(conn))["Shopping"]["moved"] is moved


@pytest.mark.parametrize("window", [6, 12])
def test_both_windows_measure_a_change_against_the_last_twelve_months(conn, window):
    # January to October: large rent until April. Over twelve months a month's spending is
    # about 41,000, over the last six (May on) about 1,100. 33 is not a hundredth of the first.
    months_of(conn, {"Housing": [100000] * 4 + [1000] * 6, "Shopping": [100] * 8 + [150] * 2}, first=1)
    result = habits(conn, months=window)
    shopping = by_key(result)["Shopping"]
    assert (shopping["change"], shopping["moved"]) == (33.33, False)
    assert finding(result, "rising") is None
    assert result["enough"] == {"complete": 10, "compare": True, "trends": True}


def test_enough_counts_the_last_twelve_months_so_no_trend_appears_without_it(conn):
    # Four months early in the year and two now: six complete months in the last twelve.
    acct = months_of(conn, {"Shopping": [100] * 4}, first=1)
    for month in (10,):
        statement(conn, acct, "late", f"2026-{month}-01", f"2026-{month}-31")
        seed(conn, "late", f"2026-{month}-03", 500, "debit", category="Shopping")
    for window in (6, 12):
        result = habits(conn, months=window)
        assert result["enough"] == {"complete": 5, "compare": True, "trends": True}
        assert by_key(result)["Shopping"]["moved"] is True


@pytest.mark.parametrize(("count", "trends"), [(2, False), (3, True)])
def test_trends_need_three_complete_months_and_moved_needs_a_fourth(conn, count, trends):
    months_of(conn, {"Shopping": [100, 500, 900][:count]})
    result = habits(conn)
    assert result["enough"] == {"complete": count, "compare": True, "trends": trends}
    # Three months set the latest against the two before; "rising" waits for a fourth.
    assert by_key(result)["Shopping"]["moved"] is (True if trends else None) and finding(result, "rising") is None


def test_recent_is_the_last_three_months_and_earlier_the_ones_before(conn):
    months_of(conn, {"Shopping": [10, 20, 30, 40, 50, 70]})
    shopping = by_key(habits(conn))["Shopping"]
    assert (shopping["recent"], shopping["earlier"], shopping["change"], shopping["average"]) == (
        53.33, 20.0, 33.33, 36.67)


def test_earlier_stops_at_twelve_months_and_the_window_is_the_latest_ones(conn):
    # September 2025 to October 2026: the two oldest months are outside the lookback.
    months_of(conn, {"Shopping": [9000, 9000] + [100] * 9 + [200] * 3}, year=2025, first=9)
    for window in (6, 12):
        result = habits(conn, months=window)
        assert [m["month"] for m in result["months"]][-1] == "2026-10" and len(result["months"]) == window
        assert by_key(result)["Shopping"]["earlier"] == 100.0
    assert [m["month"] for m in habits(conn)["months"]][0] == "2026-05"


def test_rising_is_the_largest_upward_move(conn):
    months_of(conn, {
        "Shopping": [100] * 3 + [200] * 3,       # up 100
        "Travel": [100] * 3 + [400] * 3,         # up 300
        "Health": [900] * 3 + [100] * 3,         # down 800
    })
    assert finding(habits(conn), "rising")["key"] == "Travel"


def test_a_fall_an_unsorted_row_and_a_row_outside_the_categories_are_never_rising(conn):
    months_of(conn, {
        "Health": [900] * 3 + [100] * 3,
        "Transfers": [100] * 3 + [900] * 3,
        "Uncategorized": [100] * 3 + [900] * 3,
    })
    result = habits(conn)
    assert by_key(result)["transfers"]["moved"] and by_key(result)["Uncategorized"]["change"] == 800
    assert finding(result, "rising") is None


@pytest.mark.parametrize(("amounts", "month"), [
    ([98] * 5 + [110], "2026-10"),                       # exactly a tenth above an average of 100
    ([98] * 4 + [98.06, 109.94], None),                  # just under it
    ([100, 100, 200, 100, 200, 100], "2026-09"),         # the latest of the two
])
def test_the_unusual_month_is_the_latest_one_a_tenth_above_average(conn, amounts, month):
    months_of(conn, {"Shopping": amounts})
    found = finding(habits(conn), "unusual_month")
    assert (found and found["month"]) == month


def adds_up(result):
    for item in result["unusual"]:
        assert cents(sum(r["difference"] for r in item["rows"])) == cents(item["difference"]), item["month"]


def test_unusual_rows_are_the_largest_five_and_the_rest(conn):
    names = ["Shopping", "Travel", "Health", "Utilities", "Education", "Entertainment", "Subscriptions"]
    steps = dict(zip(names, [700, 600, 500, -400, 300, 20, -10], strict=True))
    months_of(conn, {name: [2000, 2000, 2000 + 3 * step] for name, step in steps.items()})
    result = habits(conn)
    adds_up(result)
    later = result["unusual"][-1]
    assert later["difference"] == 3420.0
    assert [(r["key"], r["difference"]) for r in later["rows"]] == [
        ("Shopping", 1400.0), ("Travel", 1200.0), ("Health", 1000.0), ("Utilities", -800.0),
        ("Education", 600.0), ("rest", 20.0)]
    rest = later["rows"][-1]
    assert (rest["kind"], rest["label"], rest["total"] - rest["average"]) == ("rest", "Everything else", 20.0)
    assert [r["key"] for r in finding(result, "unusual_month")["rows"]] == ["Shopping", "Travel"]


def test_a_refund_in_the_month_is_a_row_of_it_and_no_row_is_dropped(conn):
    acct = months_of(conn, {"Food & Dining": [1000] * 6})
    seed(conn, "a2026-10", "2026-10-05", 5000, "debit", category="Shopping", counterparty="amazon")
    seed(conn, "a2026-10", "2026-10-07", 5000, "credit", category="Shopping", counterparty="amazon")
    result = habits(conn)
    check(conn, result)
    adds_up(result)
    october = result["unusual"][-1]
    # Nothing of Shopping is left, and the line that takes the refund off is what moved.
    assert [(r["key"], r["difference"]) for r in october["rows"]] == [("paid_back", 4166.67)]
    # A refund is why, and no kind of spending, so nothing is named.
    assert finding(result, "unusual_month")["rows"] == []
    assert "paid_back" not in by_key(result) and acct


def test_the_finding_names_only_rows_that_moved_the_same_way_as_the_month(conn):
    months_of(conn, {
        "Shopping": [1000] * 5 + [1600], "Health": [5000] * 5 + [1000], "Travel": [1000] * 5 + [9000]})
    result = habits(conn)
    adds_up(result)
    assert [r["key"] for r in finding(result, "unusual_month")["rows"]] == ["Travel", "Shopping"]


def test_yearly_is_for_active_monthly_charges_at_the_amount_last_charged(conn):
    months_of(conn, {"Shopping": [1] * 10}, first=1)
    for month in range(5, 11):
        for name, amount in (("icloud", 0.49), ("netflix", 9.99)):
            seed(conn, f"a2026-{month:02d}", f"2026-{month:02d}-04", amount, "debit",
                 category="Subscriptions", counterparty=name)
        seed(conn, f"a2026-{month:02d}", f"2026-{month:02d}-05", 777, "debit",
             category="Investments", counterparty="sip")
    for month in (6, 8, 10):
        seed(conn, f"a2026-{month:02d}", f"2026-{month:02d}-06", 300, "debit",
             category="Subscriptions", counterparty="alternate")
    for month in (2, 3, 4):
        seed(conn, f"a2026-{month:02d}", f"2026-{month:02d}-07", 50, "debit",
             category="Subscriptions", counterparty="stopped")
    result = habits(conn)
    assert {i["keys"][0]: (i["amount"], i["yearly"], i["spending"]) for i in result["recurring"]
            if i["keys"][0] != "Shopping"} == {
        "icloud": (0.49, 5.88, True), "netflix": (9.99, 119.88, True), "sip": (777.0, 9324.0, False),
        "alternate": (300.0, None, True), "stopped": (50.0, None, True),
    }
    # icloud, netflix and the Shopping payment of 1 a month; not the investment.
    assert finding(result, "recurring_total") == {
        "type": "recurring_total", "monthly": 11.48, "yearly": 137.76, "count": 3}


def test_frequent_is_ranked_by_how_often(conn):
    months_of(conn, {"Shopping": [1000]}, first=10)
    for name, visits in (("chai", 4), ("tea", 3), ("twice", 2)):
        for day in range(4, 4 + visits):
            seed(conn, "a2026-10", f"2026-10-0{day}", 2, "debit", category="Food & Dining", counterparty=name)
    assert [(p["keys"], p["count"]) for p in habits(conn)["frequent"]] == [(["CHAI"], 4), (["TEA"], 3)]


def test_one_place_gone_to_often_is_no_list(conn):
    months_of(conn, {"Shopping": [1000]}, first=10)
    for day in (4, 5, 6):
        seed(conn, "a2026-10", f"2026-10-0{day}", 2, "debit", category="Food & Dining", counterparty="chai")
    assert habits(conn)["frequent"] == []


def test_payees_and_recurring_follow_the_account(conn):
    one = months_of(conn, {"Shopping": [100] * 4}, first=7)
    other = months_of(conn, {"Shopping": [900] * 4}, first=7, key="b")
    for account_id, amount in ((one, 100.0), (other, 900.0)):
        result = habits(conn, account_id=account_id)
        assert [p["total"] for p in by_key(result)["Shopping"]["payees"]] == [amount * 4]
        assert [i["amount"] for i in result["recurring"]] == [amount]


def test_a_month_with_a_statement_and_no_payment_is_not_missing(conn):
    months_of(conn, {"Shopping": [100, None, 100]}, first=8)
    result = habits(conn)
    assert [(m["month"], m["status"], m["money_out"]) for m in result["months"]] == [
        ("2026-08", "complete", 100.0), ("2026-09", "complete", 0.0), ("2026-10", "complete", 100.0)]


def test_the_share_not_spent_is_of_money_in(conn):
    months_of(conn, {"Shopping": [250]}, first=10)
    seed(conn, "a2026-10", "2026-10-01", 1000, "credit", category="Income")
    average = habits(conn)["average"]
    assert (average["not_spent"], average["not_spent_share"]) == (750.0, 0.75)


@pytest.mark.parametrize(("spans", "status"), [
    ([("2026-09-28", "2026-09-30")], "partial"),                                  # starts on the 28th
    ([("2026-09-02", "2026-09-30")], "partial"),
    ([("2026-09-01", "2026-09-29")], "partial"),
    ([("2026-09-01", "2026-09-30")], "complete"),
    ([("2026-09-01", "2026-09-15"), ("2026-09-16", "2026-09-30")], "complete"),
    ([("2026-09-01", "2026-09-10"), ("2026-09-20", "2026-09-30")], "partial"),    # a hole
])
def test_a_month_is_complete_when_its_statements_reach_from_end_to_end(conn, spans, status):
    acct = add_account(conn, "a", name="Kotak")
    for n, (start, end) in enumerate(spans):
        statement(conn, acct, f"s{n}", start, end)
    seed(conn, "s0", spans[0][0], 100, "debit", category="Shopping")
    assert habits(conn)["months"][0]["status"] == status


def test_two_accounts_that_each_cover_half_do_not_make_a_month_complete(conn):
    for key, bank, start, end in (("a", "kotak", "01", "15"), ("b", "sbi", "16", "30")):
        acct = add_account(conn, key, bank, name=key)
        statement(conn, acct, key, f"2026-09-{start}", f"2026-09-{end}")
    seed(conn, "a", "2026-09-02", 100, "debit", category="Shopping")
    assert habits(conn)["months"][0]["status"] == "partial"


def test_this_month_and_money_map_say_the_same_recurring_amounts(conn):
    months_of(conn, {"Shopping": [1] * 3}, first=8)
    for month in (8, 9, 10):
        for name, amount in (("netflix", 9.99), ("icloud", 0.49)):
            seed(conn, f"a2026-{month:02d}", f"2026-{month:02d}-04", amount, "debit",
                 category="Subscriptions", counterparty=name)
    month = summarize_insights(conn, "2026-10")
    def amounts(rows):
        return {r["keys"][0]: r["amount"] for r in rows}
    assert amounts(month["recurring"]) == amounts(habits(conn)["recurring"]) == {
        "netflix": 9.99, "icloud": 0.49, "Shopping": 1.0}
    assert month["recurring_summary"] == {"monthly_total": 11.48, "count": 3}


def test_the_recurring_amount_is_the_last_charge_not_the_first(conn):
    months_of(conn, {"Shopping": [1] * 3}, first=8)
    for month, amount in ((8, 9.93), (9, 9.99), (10, 10.02)):   # one unit: within 1% of each other
        seed(conn, f"a2026-{month:02d}", f"2026-{month:02d}-04", amount, "debit",
             category="Subscriptions", counterparty="netflix")
    for rows in (habits(conn)["recurring"], summarize_insights(conn, "2026-10")["recurring"]):
        assert [r["amount"] for r in rows if r["keys"] == ["netflix"]] == [10.02]


# ---------------------------------------------------------------------------
# What may be compared with what, and what a change is allowed to claim
# ---------------------------------------------------------------------------


def test_a_change_is_sustained_only_when_every_recent_month_is_on_one_side(conn):
    months_of(conn, {
        "Shopping": [1000] * 3 + [1100, 1200, 1300],  # all above
        "Travel": [0] * 3 + [0, 0, 3200],             # one trip
        "Health": [900] * 3 + [100, 1000, 100],       # down, but not every month
        "Education": [500] * 3 + [100, 100, 100],     # all below
    })
    found = by_key(habits(conn))
    assert {k: found[k]["sustained"] for k in found} == {
        "Shopping": True, "Travel": False, "Health": False, "Education": True}
    assert found["Travel"]["stood_out"] == {"month": "2026-10", "total": 3200.0}
    assert found["Health"]["stood_out"] == {"month": "2026-08", "total": 100.0}  # the first of the lowest
    assert found["Shopping"]["stood_out"] is None
    rising = finding(habits(conn), "rising")
    assert rising["key"] == "Shopping"  # not Travel, which moved further in one month


def test_nothing_rises_after_one_purchase(conn):
    months_of(conn, {"Housing": [1000] * 6, "Shopping": [0] * 5 + [9200]})
    assert finding(habits(conn), "rising") is None


def test_three_months_compare_the_latest_with_the_two_before(conn):
    months_of(conn, {"Shopping": [100, 300, 900]}, first=8)
    result = habits(conn)
    assert result["compared"] == {"recent": ["2026-10"], "earlier": ["2026-08", "2026-09"]}
    shopping = by_key(result)["Shopping"]
    assert (shopping["recent"], shopping["earlier"], shopping["change"], shopping["moved"]) == (900.0, 200.0, 700.0, True)
    assert shopping["sustained"] is None and finding(result, "rising") is None


@pytest.mark.parametrize(("count", "compared"), [
    (1, None),
    (2, {"recent": ["2026-10"], "earlier": ["2026-09"]}),
    (5, {"recent": ["2026-08", "2026-09", "2026-10"], "earlier": ["2026-06", "2026-07"]}),
])
def test_which_months_are_compared(conn, count, compared):
    months_of(conn, {"Shopping": [100] * count}, first=11 - count)
    result = habits(conn)
    assert result["compared"] == compared and result["accounts_changed"] is None


def test_an_account_added_lately_is_not_reported_as_a_habit(conn):
    months_of(conn, {"Shopping": [100] * 5}, first=6)
    months_of(conn, {"Travel": [9000]}, first=10, key="b")
    for window in (6, 12):
        result = habits(conn, months=window)
        check(conn, result)
        assert result["compared"] is None
        assert result["accounts_changed"] == changed(month="2026-10", added=[{"name": "B", "month": "2026-10"}])
        assert all(c["change"] is None and c["moved"] is None for c in result["categories"])
        assert finding(result, "rising") is None and finding(result, "unusual_month") is None
        assert "2026-10" not in [u["month"] for u in result["unusual"]]
        assert result["average"]["money_out"] == 1900.0  # averages stay


def test_an_account_with_no_statement_lately_is_named(conn):
    months_of(conn, {"Shopping": [100] * 5}, first=6)
    months_of(conn, {"Travel": [900] * 4}, first=6, key="b")
    assert habits(conn)["accounts_changed"] == changed(month="2026-10", without=["B"])


def test_with_one_account_chosen_its_months_are_all_comparable(conn):
    one = months_of(conn, {"Shopping": [100] * 5}, first=6)
    months_of(conn, {"Travel": [9000]}, first=10, key="b")
    result = habits(conn, account_id=one)
    assert result["accounts_changed"] is None and len(result["compared"]["recent"]) == 3


def test_an_unusual_month_is_judged_against_months_with_the_same_accounts(conn):
    months_of(conn, {"Shopping": [1000, 1000, 1000, 1000, 1000, 1600]}, first=5)
    months_of(conn, {"Travel": [5000] * 3}, first=8, key="b")
    result = habits(conn)
    # May to July have one account, August to October two: each is judged within its own.
    assert [u["month"] for u in result["unusual"]] == [
        "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"]
    october = result["unusual"][-1]
    assert (october["average"], october["difference"]) == (6200.0, 400.0)
    adds_up(result)
    assert finding(result, "unusual_month") is None


def test_an_unusual_month_needs_two_others(conn):
    months_of(conn, {"Shopping": [100, 900]}, first=9)
    assert habits(conn)["unusual"] == []


def test_an_unusual_month_names_only_what_was_spent_in_it(conn):
    months_of(conn, {"Shopping": [1000] * 5 + [3000], "Travel": [500] * 5 + [0]})
    seed(conn, "a2026-10", "2026-10-09", 10, "debit", category="Health")
    rows = finding(habits(conn), "unusual_month")["rows"]
    assert [r["key"] for r in rows] == ["Shopping", "Health"] and all(r["total"] > 0 for r in rows)


def test_the_history_says_how_many_months_there_are_to_look_at(conn):
    months_of(conn, {"Shopping": [100] * 8}, first=3)
    assert habits(conn, months=6)["history"] == 8 == habits(conn, months=12)["history"]


def test_repeating_charges_are_not_places_you_go(conn):
    months_of(conn, {"Housing": [20000] * 6, "Shopping": [100] * 6})
    for n in range(12):   # a subscription's payee that is also shopped at often
        seed(conn, f"a2026-{5 + n % 6:02d}", f"2026-{5 + n % 6:02d}-1{n // 6}", 40 + n * 7, "debit",
             category="Shopping", counterparty="bazaar")
    for month in range(5, 11):
        seed(conn, f"a2026-{month:02d}", f"2026-{month:02d}-07", 199, "debit",
             category="Subscriptions", counterparty="bazaar")
    for day in (20, 21, 22):
        seed(conn, "a2026-10", f"2026-10-{day}", 30, "debit", category="Food & Dining", counterparty="chai")
    keys = [p["keys"][0] for p in habits(conn)["frequent"]]
    assert "Housing" not in keys and "HOUSING" not in keys and "SHOPPING" not in keys
    assert keys == ["BAZAAR", "CHAI"]


def changed(month, added=(), returned=(), without=(), missed=()):
    return {"month": month, "added": list(added), "returned": list(returned), "without": list(without), "missed": list(missed)}


def test_accounts_that_leave_a_month_out_are_named_while_others_are_compared(conn):
    months_of(conn, {"Shopping": [100] * 8}, first=3)
    months_of(conn, {"Travel": [900] * 2}, first=9, key="b")
    result = habits(conn)
    assert result["compared"] == {"recent": ["2026-10"], "earlier": ["2026-09"]}
    assert result["accounts_changed"] == changed(month="2026-09", added=[{"name": "B", "month": "2026-09"}])


def test_an_account_that_has_statements_again_is_not_called_added(conn):
    months_of(conn, {"Shopping": [100] * 6}, first=5)
    other = months_of(conn, {"Travel": [900] * 2}, first=5, key="b")
    for m in (9, 10):
        statement(conn, other, f"again{m}", f"2026-{m:02d}-01", f"2026-{m:02d}-30")
    statement(conn, other, "again31", "2026-10-31", "2026-10-31")
    assert habits(conn)["accounts_changed"] == changed(month="2026-09", returned=["B"])


def test_an_account_with_statements_again_later_is_not_said_to_have_none_since(conn):
    months_of(conn, {"Shopping": [100] * 6}, first=5)
    other = months_of(conn, {"Travel": [900] * 4}, first=5, key="b")
    statement(conn, other, "nov", "2026-11-01", "2026-11-10")
    assert habits(conn)["accounts_changed"] == changed(month="2026-09", missed=["B"])


def card(conn, months, day, amount=600):
    """A card whose statements run from `day` of each of `months` to the day before it in the
    next, with a payment every third day: perfectly even spending."""
    acct = add_account(conn, "c", "icici", name="Card")
    for month in months:
        start, end = date(2026, month, day), date(2026, month + 1, day - 1)
        statement(conn, acct, f"c{month}", start.isoformat(), end.isoformat())
        paid = start
        while paid <= end:
            seed(conn, f"c{month}", paid.isoformat(), amount, "debit", category="Shopping", counterparty="market")
            paid += timedelta(days=3)
    return acct


def test_a_card_billed_from_the_28th_makes_no_habit_of_its_first_month(conn):
    months_of(conn, {"Housing": [22000] * 4}, first=7)
    card(conn, (7, 8, 9), 28)
    result = habits(conn)
    check(conn, result)
    assert [(m["month"], m["status"]) for m in result["months"]] == [
        ("2026-07", "partial"), ("2026-08", "complete"), ("2026-09", "complete"), ("2026-10", "partial")]
    assert result["months"][0]["short"] == [{"name": "Card", "from": "2026-07-28", "through": "2026-07-31"}]
    assert result["months"][3]["short"] == [{"name": "Card", "from": "2026-10-01", "through": "2026-10-27"}]
    assert result["compared"] == {"recent": ["2026-09"], "earlier": ["2026-08"]}
    assert finding(result, "rising") is None and result["unusual"] == []


def test_a_card_billed_from_the_5th_does_not_make_the_latest_month_look_cheap(conn):
    months_of(conn, {"Housing": [22000] * 7}, first=4)
    card(conn, range(4, 10), 5)
    result = habits(conn)
    check(conn, result)
    october = result["months"][-1]
    assert october["status"] == "partial"
    assert october["short"] == [{"name": "Card", "from": "2026-10-01", "through": "2026-10-04"}]
    assert [u["month"] for u in result["unusual"]] == ["2026-05", "2026-06", "2026-07", "2026-08", "2026-09"]
    assert finding(result, "unusual_month") is None


def test_a_month_not_over_and_a_complete_one_name_no_account_as_short(conn):
    account(conn, months=[10])
    statement(conn, conn.execute("SELECT id FROM accounts").fetchone()[0], "a11", "2026-11-01", "2026-11-10")
    seed(conn, "a10", "2026-10-02", 100, "debit", category="Shopping")
    seed(conn, "a11", "2026-11-02", 100, "debit", category="Shopping")
    assert [m["short"] for m in habits(conn)["months"]] == [[], []]


def test_the_month_that_stood_out_is_the_highest_of_all_those_drawn(conn):
    months_of(conn, {"Food & Dining": [2500, 14000, 2500, 11000, 100, 10000]})
    food = by_key(habits(conn))["Food & Dining"]
    assert food["change"] > 0 and food["sustained"] is False
    assert food["stood_out"] == {"month": "2026-06", "total": 14000.0}


def row(key, difference, total, kind="category"):
    return {"key": key, "kind": kind, "difference": difference, "total": total}


def test_a_month_is_put_down_only_to_rows_with_spending_in_it():
    assert [r["key"] for r in _reasons([row("Health", 500, 0), row("Travel", 400, 400), row("Fuel", 300, -20)])] == ["Travel"]


def test_a_month_that_refunds_moved_most_is_put_down_to_nothing():
    assert _reasons([row("paid_back", 900, -100, "extra"), row("Travel", 400, 400)]) == []
    assert [r["key"] for r in _reasons([row("Travel", 400, 400), row("paid_back", 300, -100, "extra")])] == ["Travel"]


def test_a_payee_paid_one_and_a_half_times_as_often_as_it_repeats_is_not_a_place(conn):
    months_of(conn, {"Housing": [20000] * 6})
    for name, extra in (("atmost", 3), ("beyond", 4)):
        for month in range(5, 11):
            seed(conn, f"a2026-{month:02d}", f"2026-{month:02d}-07", 199, "debit",
                 category="Subscriptions", counterparty=name)
        for n in range(extra):
            seed(conn, f"a2026-{5 + n:02d}", f"2026-{5 + n:02d}-2{n}", 40 + n * 71, "debit",
                 category="Shopping", counterparty=name)
    for name in ("chai", "tea"):
        for day in (20, 21, 22):
            seed(conn, "a2026-10", f"2026-10-{day}", 30, "debit", category="Food & Dining", counterparty=name)
    keys = [p["keys"][0] for p in habits(conn)["frequent"]]
    assert "BEYOND" in keys and "ATMOST" not in keys


@pytest.mark.parametrize(("food", "none"), [
    ([0] * 5 + [2000] * 3, [2000] * 5 + [0] * 3),   # older months were never categorised
    ([2000] * 5 + [0] * 3, [0] * 5 + [2000] * 3),   # the latest ones are not yet
    ([500] * 3 + [900] * 3, [400] * 3 + [20] * 3),  # most of the rise was there, without a category
])
def test_a_change_the_no_category_row_could_explain_is_not_said(conn, food, none):
    months_of(conn, {"Food & Dining": food, "Uncategorized": none})
    result = habits(conn, months=12)
    rows = by_key(result)
    assert finding(result, "rising") is None
    for row in rows.values():
        assert (row["moved"], row["sustained"], row["stood_out"], row["unsaid"]) == (None, None, None, True), row["key"]


def test_a_change_far_beyond_the_no_category_move_is_still_said(conn):
    months_of(conn, {"Food & Dining": [500] * 3 + [900] * 3, "Uncategorized": [130] * 3 + [30] * 3})
    result = habits(conn)
    assert by_key(result)["Food & Dining"]["moved"] is True and by_key(result)["Food & Dining"]["unsaid"] is False
    assert finding(result, "rising")["key"] == "Food & Dining"
    # The row itself never says more or less.
    assert (by_key(result)["Uncategorized"]["moved"], by_key(result)["Uncategorized"]["unsaid"]) == (None, True)


@pytest.mark.parametrize(("none", "unsaid"), [([300, 0], True), ([0, 300], False), ([0, 0], False)])
def test_two_months_side_by_side_are_hedged_the_same_way(conn, none, unsaid):
    months_of(conn, {"Shopping": [100, 400], "Uncategorized": none})
    assert by_key(habits(conn))["Shopping"]["unsaid"] is unsaid
