"""What changed in a month (R10 part A): commitments since the last close, payments that look
paid twice, and the bank's fees; the route, and the copy the close keeps."""
from __future__ import annotations

import calendar
import itertools
import json
from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient
from test_insights_accounts import add_account, add_statement, link, make_conn

from finance_copilot.api.deps import get_db
from finance_copilot.db.queries.changes import is_bank_fee, month_changes
from finance_copilot.db.queries.insights import summarize_insights
from finance_copilot.db.queries.months import close_month, reopen_month
from finance_copilot.db.queries.payee import set_payee_name
from finance_copilot.db.queries.transactions import payment_months
from finance_copilot.demo_seed import seed as seed_demo
from finance_copilot.main import app
from finance_copilot.parsers.description import parse_description
from finance_copilot.parsers.upi import upi_meta_json

_serial = itertools.count(1)
EMPTY_FEES = {"total": 0.0, "items": []}


@pytest.fixture(autouse=True)
def today(monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2027-03-05")


@pytest.fixture
def conn():
    conn = make_conn()
    conn.execute("DELETE FROM statements")
    yield conn
    conn.close()


def months(first: str, last: str) -> list[str]:
    a, b = (int(m[:4]) * 12 + int(m[5:7]) - 1 for m in (first, last))
    return [f"{i // 12}-{i % 12 + 1:02d}" for i in range(a, b + 1)]


def account(conn, key="a", first="2026-01", last="2026-10", **ends):
    """An account with a printed statement for each month of [first, last]. `ends` cuts a
    month's statement short: m202610=20."""
    account_id = add_account(conn, key, name=key)
    for month in months(first, last):
        day = ends.get("m" + month.replace("-", ""), calendar.monthrange(int(month[:4]), int(month[5:7]))[1])
        start, end = f"{month}-01", f"{month}-{day:02d}"
        add_statement(conn, f"{key}{month}", account_id, start, end, start, end)
    return account_id


def pay(conn, date, amount, payee=None, *, raw=None, ref=None, dc="debit", category="Shopping", acct="a"):
    """One payment on the account's statement of its month. `payee` writes a UPI line."""
    n = next(_serial)
    if raw is None:
        raw = f"UPI/{payee}/{ref or 100000000000 + n}/pay"
    parsed = parse_description(raw)
    key = parsed.counterparty.upper() if parsed.rail == "upi" else None
    txn_id = f"t{n:06d}"
    conn.execute(
        "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, "
        "counterparty_key, upi_meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (txn_id, f"{acct}{date[:7]}", date, amount, dc, raw, key, upi_meta_json(parsed)),
    )
    if category:
        conn.execute(
            "INSERT INTO annotations (id, transaction_id, category, confidence, source) VALUES (?, ?, ?, 0.9, 'manual')",
            (f"a{n:06d}", txn_id, category),
        )
    return txn_id


def monthly(conn, payee, amount, first, last, day=5, **kwargs):
    return [pay(conn, f"{m}-{day:02d}", amount, payee, **kwargs) for m in months(first, last)]


def of_type(changes, kind):
    return [c for c in changes["commitments"] if c["type"] == kind]


# --- since -------------------------------------------------------------------------------


def test_an_empty_ledger(conn):
    assert month_changes(conn, "2026-10") == {
        "available": True, "since": None, "commitments": [], "paid_twice": [], "fees": EMPTY_FEES,
    }


def test_the_first_month_has_nothing_to_compare_with(conn):
    account(conn, first="2026-10", last="2026-10")
    pay(conn, "2026-10-03", 100, "shop")
    assert month_changes(conn, "2026-10")["since"] is None


def test_since_is_the_month_before_when_none_is_closed(conn):
    account(conn)
    pay(conn, "2026-01-03", 100, "shop")
    assert month_changes(conn, "2026-10")["since"] == {"month": "2026-09", "closed": False}


def test_since_is_the_latest_closed_month_however_far_back(conn):
    account(conn)
    pay(conn, "2026-03-03", 100, "shop")
    pay(conn, "2026-05-03", 100, "shop")
    close_month(conn, "2026-03")
    close_month(conn, "2026-05")
    assert month_changes(conn, "2026-10")["since"] == {"month": "2026-05", "closed": True}
    # a closed month after this one is not "since" anything here
    assert month_changes(conn, "2026-04")["since"] == {"month": "2026-03", "closed": True}


def test_a_month_with_no_payments(conn):
    account(conn)
    monthly(conn, "netflix", 499, "2026-01", "2026-08")
    changes = month_changes(conn, "2026-12")
    assert changes["paid_twice"] == [] and changes["fees"] == EMPTY_FEES
    assert changes["commitments"] == []


# --- commitments -------------------------------------------------------------------------


def test_one_charge_at_a_new_price_is_a_price_change(conn):
    account(conn)
    monthly(conn, "netflix", 499, "2026-01", "2026-09")
    new = pay(conn, "2026-10-05", 649, "netflix")
    assert month_changes(conn, "2026-10")["commitments"] == [{
        "type": "price", "name": "netflix", "keys": ["NETFLIX"], "category": "Shopping",
        "before": 499, "after": 649, "difference": 150.0, "date": "2026-10-05",
    }]
    rows = ledger_rows(conn, "NETFLIX", "2026-10")
    assert [(r["id"], r["amount"]) for r in rows] == [(new, 649)]


def test_a_difference_is_exact_to_the_cent(conn):
    account(conn)
    monthly(conn, "cloud", 9.99, "2026-01", "2026-09")
    pay(conn, "2026-10-05", 11.19, "cloud")
    [price] = month_changes(conn, "2026-10")["commitments"]
    assert price["difference"] == 1.2


def test_a_price_within_one_percent_is_no_change(conn):
    account(conn)
    monthly(conn, "cloud", 1000, "2026-01", "2026-09")
    pay(conn, "2026-10-05", 1009, "cloud")
    assert month_changes(conn, "2026-10")["commitments"] == []


def test_a_price_that_changed_between_the_close_and_this_month(conn):
    account(conn)
    pay(conn, "2026-07-01", 1, "shop")
    monthly(conn, "netflix", 499, "2026-01", "2026-07")
    close_month(conn, "2026-07")
    monthly(conn, "netflix", 649, "2026-08", "2026-10")
    assert [(c["type"], c["before"], c["after"], c["date"]) for c in month_changes(conn, "2026-10")["commitments"]] == [
        ("price", 499, 649, "2026-08-05")
    ]


def test_two_other_charges_say_nothing_about_the_price(conn):
    account(conn)
    monthly(conn, "apple", 195, "2026-01", "2026-09")
    pay(conn, "2026-10-05", 75, "apple")
    pay(conn, "2026-10-09", 1200, "apple")
    assert month_changes(conn, "2026-10")["commitments"] == []


def test_the_other_plan_of_a_payee_is_not_a_new_price(conn):
    account(conn)
    monthly(conn, "google", 130, "2026-01", "2026-10")
    monthly(conn, "google", 650, "2026-01", "2026-09", day=20)
    assert [c["type"] for c in month_changes(conn, "2026-10")["commitments"]] == []


def test_a_new_commitment(conn):
    account(conn)
    pay(conn, "2026-01-03", 100, "shop")
    monthly(conn, "gym", 1500, "2026-08", "2026-10")
    assert month_changes(conn, "2026-10")["commitments"] == [{
        "type": "new", "name": "gym", "keys": ["GYM"], "category": "Shopping",
        "amount": 1500, "first_month": "2026-08", "date": "2026-10-05",
    }]


def test_a_commitment_from_the_accounts_first_month_is_not_new(conn):
    account(conn, first="2026-08")
    monthly(conn, "gym", 1500, "2026-08", "2026-10")
    assert month_changes(conn, "2026-10")["commitments"] == []


def test_a_sip_counts_and_new_is_judged_by_its_own_account(conn):
    account(conn)
    account(conn, "b", first="2026-09")
    pay(conn, "2026-01-03", 100, "shop")
    monthly(conn, "fund", 5000, "2026-09", "2026-10", category="Investments", acct="b")
    assert month_changes(conn, "2026-10")["commitments"] == []
    monthly(conn, "ppfas", 2000, "2026-09", "2026-10", category="Investments")
    assert [c["name"] for c in of_type(month_changes(conn, "2026-10"), "new")] == ["ppfas"]


def test_not_paid(conn):
    account(conn)
    monthly(conn, "rent", 20000, "2026-01", "2026-09")
    assert month_changes(conn, "2026-10")["commitments"] == [{
        "type": "not_paid", "name": "rent", "keys": ["RENT"], "category": "Shopping",
        "amount": 20000, "last_date": "2026-09-05",
    }]


@pytest.mark.parametrize("covered, reported", [(10, False), (11, True)])
def test_not_paid_waits_35_days_of_covered_statement(conn, covered, reported):
    account(conn, m202610=covered)
    monthly(conn, "rent", 20000, "2026-01", "2026-09")  # 5 Sep + 35 days = 10 Oct
    assert bool(of_type(month_changes(conn, "2026-10"), "not_paid")) is reported


def test_a_charge_that_slipped_over_the_months_end_is_not_reported(conn):
    account(conn)
    monthly(conn, "rent", 20000, "2026-01", "2026-09", day=28)
    assert month_changes(conn, "2026-10")["commitments"] == []  # 33 days: still on its way
    monthly(conn, "club", 900, "2026-01", "2026-09", day=20)
    assert [c["name"] for c in month_changes(conn, "2026-10")["commitments"]] == ["club"]
    pay(conn, "2026-10-31", 900, "club")
    pay(conn, "2026-10-31", 20000, "rent")
    assert month_changes(conn, "2026-10")["commitments"] == []


def test_without_a_statement_for_the_account_nothing_is_missing(conn):
    account(conn, last="2026-09")
    account(conn, "b")
    monthly(conn, "rent", 20000, "2026-01", "2026-09")
    pay(conn, "2026-10-03", 10, "shop", acct="b")
    assert month_changes(conn, "2026-10")["commitments"] == []


def test_commitments_are_ordered_price_new_not_paid_then_by_amount_and_name(conn):
    account(conn)
    pay(conn, "2026-01-03", 1, "shop")
    for name, amount in (("zeta", 300), ("alpha", 300), ("big", 900)):
        monthly(conn, name, amount, "2026-01", "2026-09")
    monthly(conn, "netflix", 499, "2026-01", "2026-09")
    pay(conn, "2026-10-05", 649, "netflix")
    monthly(conn, "gym", 1500, "2026-08", "2026-10")
    assert [(c["type"], c["name"]) for c in month_changes(conn, "2026-10")["commitments"]] == [
        ("price", "netflix"), ("new", "gym"), ("not_paid", "big"), ("not_paid", "alpha"), ("not_paid", "zeta"),
    ]


def test_commitments_are_the_ones_insights_counts(conn):
    account(conn)
    monthly(conn, "rent", 20000, "2026-01", "2026-09")
    monthly(conn, "netflix", 499, "2026-01", "2026-09")
    counted = summarize_insights(conn, "2026-09")["recurring_summary"]["count"]
    assert len(of_type(month_changes(conn, "2026-10"), "not_paid")) == counted == 2


def said(conn, month):
    return [(c["type"], c["name"], c.get("before"), c.get("after", c.get("amount")))
            for c in month_changes(conn, month)["commitments"]]


@pytest.mark.parametrize("changed, day", [("2026-09", 20), ("2026-08", 5)])
def test_a_price_change_is_said_once_and_never_comes_back_as_new(conn, changed, day):
    account(conn)
    before = months("2026-01", changed)[-2]
    monthly(conn, "netflix", 499, "2026-01", before, day=day)
    monthly(conn, "netflix", 649, changed, "2026-10", day=day)
    assert {m: said(conn, m) for m in months("2026-07", "2026-10")} == {
        m: [("price", "netflix", 499, 649)] if m == changed else [] for m in months("2026-07", "2026-10")
    }


def test_a_price_change_between_an_old_close_and_this_month_is_said_once(conn):
    account(conn)
    monthly(conn, "netflix", 499, "2026-01", "2026-05")
    close_month(conn, "2026-05")
    monthly(conn, "netflix", 649, "2026-06", "2026-10")
    # changed in June; July closed nothing, so August still compares with May
    assert said(conn, "2026-08") == [("price", "netflix", 499, 649)]


def test_a_bill_that_varies_has_no_price_and_is_never_new(conn):
    account(conn)
    amounts = [1420, 1730, 1420, 2260, 1980, 2260, 2260, 2260, 2260, 1420]
    for month, amount in zip(months("2026-01", "2026-10"), amounts, strict=True):
        pay(conn, f"{month}-10", amount, "bescom")
    for month in months("2026-02", "2026-10"):
        assert said(conn, month) == [], month


@pytest.mark.parametrize("paid", [["2026-08", "2026-09"], ["2026-07", "2026-08", "2026-09"]])
def test_a_price_needs_only_the_months_the_payee_has_been_paid_in(conn, paid):
    account(conn)
    pay(conn, "2026-01-03", 1, "shop")
    for month in paid:
        pay(conn, f"{month}-05", 499, "cloud", category="Subscriptions")
    pay(conn, "2026-10-05", 649, "cloud", category="Subscriptions")
    assert of_type(month_changes(conn, "2026-10"), "price")


def test_a_price_is_not_said_when_one_of_the_last_three_months_paid_was_another_amount(conn):
    account(conn)
    monthly(conn, "apple", 195, "2026-01", "2026-09")
    pay(conn, "2026-08-20", 75, "apple")
    pay(conn, "2026-10-05", 250, "apple")
    assert said(conn, "2026-10") == [("price", "apple", 195, 250)]  # 195 was paid in all three
    conn.execute("DELETE FROM annotations WHERE transaction_id IN (SELECT id FROM transactions WHERE date(txn_date) = '2026-08-05')")
    conn.execute("DELETE FROM transactions WHERE date(txn_date) = '2026-08-05'")
    assert said(conn, "2026-10") == []  # August paid only 75


@pytest.mark.parametrize("usual, date, reported", [
    (5, "2026-10-12", True),
    (5, "2026-10-13", False),
    (5, "2026-10-28", False),
    (28, "2026-10-04", True),  # six days after 28 September
    (28, "2026-10-06", False),
    (2, "2026-10-27", True),  # six days before 2 November
    (2, "2026-10-25", False),
])
def test_a_new_price_is_charged_near_the_usual_day(conn, usual, date, reported):
    account(conn)
    monthly(conn, "apple", 195, "2026-01", "2026-09", day=usual)
    pay(conn, date, 99, "apple")
    assert bool(of_type(month_changes(conn, "2026-10"), "price")) is reported


def test_a_second_sip_at_the_same_platform_is_new(conn):
    account(conn)
    monthly(conn, "groww", 5000, "2026-01", "2026-10", category="Investments")
    monthly(conn, "groww", 2000, "2026-09", "2026-10", day=15, category="Investments")
    assert said(conn, "2026-10") == [("new", "groww", None, 2000)]


@pytest.mark.parametrize("start, end, reported", [
    ("2026-10-01", "2026-10-31", True),
    ("2026-10-20", "2026-10-31", False),  # the charge may be in the missing days
])
def test_not_paid_needs_every_day_since_the_last_charge(conn, start, end, reported):
    acct = account(conn, last="2026-09")
    add_statement(conn, "a2026-10", acct, start, end, start, end)
    monthly(conn, "rent", 20000, "2026-01", "2026-09")
    assert bool(of_type(month_changes(conn, "2026-10"), "not_paid")) is reported


def test_not_paid_is_not_said_over_a_hole_in_an_earlier_month(conn):
    acct = account(conn, last="2026-08")
    add_statement(conn, "a2026-09", acct, "2026-09-10", "2026-09-30", "2026-09-10", "2026-09-30")
    add_statement(conn, "a2026-10", acct, "2026-10-01", "2026-10-31", "2026-10-01", "2026-10-31")
    monthly(conn, "rent", 20000, "2026-01", "2026-08")
    assert said(conn, "2026-10") == []


@pytest.mark.parametrize("day", ["2026-03-31", "2026-07-15", "2026-10-02", "2026-12-24", "2027-02-28", "2027-05-10"])
def test_the_demo_electricity_bill_is_never_news(day):
    conn = make_conn()
    seed_demo(conn, date.fromisoformat(day))
    for month in payment_months(conn):
        assert "BESCOM" not in [c["name"] for c in month_changes(conn, month)["commitments"]], month
    conn.close()


@pytest.mark.parametrize("earlier, reported", [(2, True), (97, True), (97.5, False), (2000, False)])
def test_a_small_charge_the_month_before_does_not_hide_a_new_subscription(conn, earlier, reported):
    account(conn)
    pay(conn, "2026-01-02", 1, "shop")
    pay(conn, "2026-06-28", earlier, "apple")
    monthly(conn, "apple", 195, "2026-07", "2026-10")
    assert (("new", "apple", None, 195) in said(conn, "2026-09")) is reported


def test_accepted_miss_a_new_price_billed_on_another_day_is_not_said(conn):
    account(conn)
    monthly(conn, "netflix", 499, "2026-01", "2026-07")
    monthly(conn, "netflix", 649, "2026-08", "2026-10", day=20)
    assert [said(conn, m) for m in months("2026-08", "2026-10")] == [[], [], []]


def test_a_price_that_returns_after_a_long_discount_is_said(conn):
    account(conn)
    monthly(conn, "broadband", 999, "2026-01", "2026-04")
    monthly(conn, "broadband", 799, "2026-05", "2026-07")
    monthly(conn, "broadband", 999, "2026-08", "2026-10")
    assert {m: said(conn, m) for m in months("2026-05", "2026-10")} == {
        "2026-05": [("price", "broadband", 999, 799)], "2026-06": [], "2026-07": [],
        "2026-08": [("price", "broadband", 799, 999)], "2026-09": [], "2026-10": [],
    }


def test_a_price_that_more_than_doubles_does_not_come_back_as_new(conn):
    account(conn)
    pay(conn, "2026-01-02", 1, "shop")
    monthly(conn, "netflix", 199, "2026-01", "2026-07")
    monthly(conn, "netflix", 649, "2026-08", "2026-10")
    assert {m: said(conn, m) for m in months("2026-08", "2026-10")} == {
        "2026-08": [("price", "netflix", 199, 649)], "2026-09": [], "2026-10": [],
    }


def test_a_returning_amount_that_was_never_steady_is_no_price(conn):
    account(conn)
    for month, amount in zip(months("2026-01", "2026-07"), [799, 500, 799, 999, 999, 999, 799], strict=True):
        pay(conn, f"{month}-05", amount, "power")
    assert of_type(month_changes(conn, "2026-07"), "price") == []


def every_month_closed(conn, first="2026-01", last="2026-10"):
    """Each month's findings, closing every month in order: (month, type, payee, amount)."""
    found = []
    for month in months(first, last):
        changes = month_changes(conn, month)
        found += [(month, c["type"], c["name"], c.get("after", c.get("amount"))) for c in changes["commitments"]]
        found += [(month, "paid_twice", f["name"], f["amount"]) for f in changes["paid_twice"]]
        conn.execute("INSERT INTO month_closes (month, summary) VALUES (?, '{}')", (month,))
    return found


def charged_on(conn, payee, day, amounts, *, late: dict | None = None):
    """A payment a month from January on `day` (the month's last when it is shorter); a month
    with no amount is skipped, and `late` puts one so many days later."""
    for month, amount in zip(months("2026-01", "2026-10"), amounts, strict=True):
        if amount:
            last = calendar.monthrange(2026, int(month[5:]))[1]
            paid = date(2026, int(month[5:]), min(day, last)) + timedelta((late or {}).get(month, 0))
            pay(conn, paid.isoformat(), amount, payee)


ROUTINES = {
    "skipped month": lambda conn, day: charged_on(conn, "gym", day, [1500] * 5 + [None] + [1500] * 4),
    "stopped": lambda conn, day: charged_on(conn, "gym", day, [1500] * 6 + [None] * 4),
    "late payment": lambda conn, day: charged_on(conn, "gym", day, [1500] * 10, late={"2026-06": 20}),
    "price change": lambda conn, day: charged_on(conn, "netflix", day, [499] * 5 + [649] * 5),
    "rent in two halves": lambda conn, day: [
        charged_on(conn, "rent", day, [20000] * 7 + [10000] * 3),
        charged_on(conn, "rent", day, [None] * 7 + [10000] * 3),
    ],
}


@pytest.mark.parametrize("routine", ROUTINES)
def test_no_finding_is_said_in_two_months(routine):
    for day in range(1, 32):
        conn = make_conn()
        conn.execute("DELETE FROM statements")
        account(conn, last="2026-11")
        ROUTINES[routine](conn, day)
        for month in months("2026-01", "2026-10"):
            pay(conn, f"{month}-15", 90000 + int(month[5:]), f"filler {month}")
        found = every_month_closed(conn)
        said_once = [f[1:] for f in found]
        assert len(said_once) == len(set(said_once)), (day, found)
        if routine == "price change":
            assert said_once == [("price", "netflix", 649)], (day, found)
        conn.close()


def test_a_ledger_that_starts_on_the_18th_finds_nothing_new(conn):
    account(conn)
    conn.execute("UPDATE statements SET period_start = '2026-01-18', printed_start = '2026-01-18' "
                 "WHERE id = 'a2026-01'")
    pay(conn, "2026-01-20", 30, "shop")
    monthly(conn, "rent", 20000, "2026-02", "2026-10", day=5)
    monthly(conn, "net", 649, "2026-01", "2026-10", day=25)
    for month in months("2026-02", "2026-10"):
        assert said(conn, month) == [], month


def test_two_plans_of_which_one_rises(conn):
    account(conn)
    monthly(conn, "google", 130, "2026-01", "2026-10")
    monthly(conn, "google", 650, "2026-01", "2026-08", day=20)
    monthly(conn, "google", 850, "2026-09", "2026-10", day=20)
    assert {m: said(conn, m) for m in months("2026-08", "2026-10")} == {
        "2026-08": [], "2026-09": [("price", "google", 650, 850)], "2026-10": [],
    }


def test_a_price_is_not_said_before_the_statements_reach_the_usual_day(conn):
    account(conn, m202610=6)
    monthly(conn, "apple", 75, "2026-01", "2026-09", day=10)
    pay(conn, "2026-10-05", 299, "apple")
    assert said(conn, "2026-10") == []


def test_not_paid_needs_a_statement_for_the_month_itself(conn):
    account(conn, last="2026-09")
    account(conn, "b")
    monthly(conn, "rent", 20000, "2026-01", "2026-08")
    close_month(conn, "2026-08")
    pay(conn, "2026-10-03", 10, "shop", acct="b")
    assert said(conn, "2026-10") == []


def test_a_price_change_after_a_skipped_month_is_not_also_new(conn):
    account(conn)
    monthly(conn, "netflix", 499, "2026-01", "2026-05")
    close_month(conn, "2026-05")
    monthly(conn, "netflix", 649, "2026-07", "2026-10")
    assert said(conn, "2026-10") == [("price", "netflix", 499, 649)]


@pytest.mark.parametrize("first", ["2026-01", "2026-08"])
def test_the_banks_monthly_fee_is_no_commitment(conn, first):
    account(conn)
    pay(conn, "2026-01-02", 1, "shop")
    monthly(conn, None, 12, first, "2026-07" if first == "2026-01" else "2026-10", raw="MONTHLY SERVICE FEE")
    for month in months("2026-02", "2026-10"):
        assert said(conn, month) == [], month


def test_three_overdraft_fees_in_a_day_are_fees_only(conn):
    account(conn)
    for _ in range(3):
        pay(conn, "2026-10-05", 35, raw="OVERDRAFT FEE")
    changes = month_changes(conn, "2026-10")
    assert changes["paid_twice"] == [] and changes["fees"]["total"] == 105.0


def test_augusts_fee_and_pair_say_nothing_in_october(conn):
    account(conn)
    spent(conn, date="2026-08-15")
    for _ in range(2):
        pay(conn, "2026-08-07", 850, "cafe")
    pay(conn, "2026-08-03", 17.7, raw="SMS CHARGES")
    changes = month_changes(conn, "2026-10")
    assert changes["paid_twice"] == [] and changes["fees"] == EMPTY_FEES


def test_an_amount_still_charged_lately_is_no_new_price(conn):
    account(conn, last="2026-11")
    monthly(conn, "cloud", 999, "2026-01", "2026-04")
    monthly(conn, "cloud", 799, "2026-05", "2026-10")
    pay(conn, "2026-08-20", 999, "cloud")  # an add-on at the old price
    pay(conn, "2026-11-05", 999, "cloud")
    assert of_type(month_changes(conn, "2026-11"), "price") == []


def test_one_charge_is_the_new_price_of_the_nearest_commitment_only(conn):
    account(conn)
    monthly(conn, "google", 130, "2026-01", "2026-09")
    monthly(conn, "google", 650, "2026-01", "2026-09")
    pay(conn, "2026-10-05", 200, "google")
    assert [c for c in said(conn, "2026-10") if c[0] == "price"] == [("price", "google", 130, 200)]


@pytest.mark.parametrize("category, last", [("Shopping", "2026-04"), ("Subscriptions", "2026-03")])
def test_a_commitment_taken_up_again_is_not_new(conn, category, last):
    account(conn)
    pay(conn, "2026-01-02", 1, "shop")
    monthly(conn, "gym", 1500, "2026-02", last, category=category)
    monthly(conn, "gym", 1500, "2026-08", "2026-10", category=category)
    for month in months("2026-08", "2026-10"):
        assert of_type(month_changes(conn, month), "new") == [], month


def test_two_months_of_a_subscription_were_enough_to_know_it(conn):
    account(conn)
    pay(conn, "2026-01-02", 1, "shop")
    monthly(conn, "cloud", 500, "2026-02", "2026-03", category="Subscriptions")
    pay(conn, "2026-05-30", 1, "shop")  # by then the subscription had lapsed
    close_month(conn, "2026-05")
    monthly(conn, "cloud", 500, "2026-06", "2026-10", category="Subscriptions")
    assert said(conn, "2026-10") == []


def test_not_paid_dates_the_last_charge_after_an_old_close(conn):
    account(conn)
    monthly(conn, "rent", 20000, "2026-01", "2026-05")
    close_month(conn, "2026-05")
    monthly(conn, "rent", 20000, "2026-06", "2026-08")
    assert [c["last_date"] for c in of_type(month_changes(conn, "2026-10"), "not_paid")] == ["2026-08-05"]


def test_a_charge_that_is_not_monthly_is_never_not_paid(conn):
    account(conn)
    for day in ("2026-01-10", "2026-04-10"):
        pay(conn, day, 1200, "domain", category="Subscriptions")
    assert said(conn, "2026-05") == []


@pytest.mark.parametrize("line", ["CASH DEPOSIT", "NEFT TRANSFER", "UPI/BANK/123456789012/REFUND"])
def test_a_credit_that_does_not_say_a_fee_came_back(conn, line):
    account(conn)
    pay(conn, "2026-10-03", 17.70, raw="SMS CHARGES")
    pay(conn, "2026-10-05", 17.70, raw=line, dc="credit")
    assert fees(conn)["total"] == 17.7


def without(conn, key, *missing):
    for month in missing:
        conn.execute("DELETE FROM statements WHERE id = ?", (f"{key}{month}",))


def new_names(conn):
    return {c["name"] for month in months("2026-02", "2026-10") for c in of_type(month_changes(conn, month), "new")}


def test_a_charge_found_again_after_a_hole_is_not_new(conn):
    account(conn)
    without(conn, "a", "2026-04", "2026-05", "2026-06")
    pay(conn, "2026-01-02", 1, "shop")
    monthly(conn, "rent", 20000, "2026-07", "2026-10")
    assert new_names(conn) == set()


def test_a_hole_of_one_day_breaks_the_stretch(conn):
    account(conn, m202606=29)
    pay(conn, "2026-01-02", 1, "shop")
    monthly(conn, "rent", 20000, "2026-07", "2026-10")
    assert new_names(conn) == set()


def test_a_charge_that_began_long_after_a_hole_is_new(conn):
    account(conn)
    without(conn, "a", "2026-04", "2026-05", "2026-06")
    pay(conn, "2026-01-02", 1, "shop")
    monthly(conn, "gym", 1500, "2026-08", "2026-10", day=6)  # 36 days into the stretch
    assert new_names(conn) == {"gym"}


@pytest.mark.parametrize("day, reported", [(5, False), (6, True)])
def test_new_waits_36_days_of_an_unbroken_stretch(conn, day, reported):
    account(conn)
    without(conn, "a", "2026-06")  # the stretch starts on 1 July: 5 Aug is its 35th day on
    monthly(conn, "gym", 1500, "2026-08", "2026-10", day=day)
    assert new_names(conn) == ({"gym"} if reported else set())


def test_each_accounts_own_holes_count(conn):
    account(conn)
    account(conn, "b")
    without(conn, "a", "2026-04")
    without(conn, "b", "2026-02")
    pay(conn, "2026-01-02", 1, "shop")
    monthly(conn, "rent", 20000, "2026-05", "2026-10")
    monthly(conn, "net", 649, "2026-07", "2026-10")
    monthly(conn, "club", 900, "2026-03", "2026-10", acct="b")
    monthly(conn, "gym", 1500, "2026-05", "2026-10", acct="b")
    assert new_names(conn) == {"net", "gym"}


# --- after the second review --------------------------------------------------------------

USD_SUBSCRIPTION = {
    "creeping": [1662.10, 1671.45, 1688.20, 1679.90, 1702.60, 1690.30, 1711.80, 1725.40, 1718.00, 1741.20],
    "two near months": [1662.10, 1671.45, 1668.20, 1679.90, 1702.60, 1720.30, 1711.80, 1725.40, 1738.00, 1741.20],
}


@pytest.mark.parametrize("rates", USD_SUBSCRIPTION)
def test_an_amount_that_follows_an_exchange_rate_says_nothing(conn, rates):
    account(conn)
    for month, amount in zip(months("2026-01", "2026-10"), USD_SUBSCRIPTION[rates], strict=True):
        pay(conn, f"{month}-11", amount, "openai", category="Subscriptions")
    assert every_month_closed(conn) == []


def test_three_months_at_an_exchange_rate_have_no_price(conn):
    account(conn)
    for month, amount in (("07", 1687.52), ("08", 1683.07), ("09", 1715.87)):
        pay(conn, f"2026-{month}-11", amount, "openai", category="Subscriptions")
    assert of_type(month_changes(conn, "2026-09"), "price") == []


def rent(conn, *dates, amount=28000):
    for day in dates:
        pay(conn, day, amount, "landlord", category="Rent & Housing")


def test_a_rise_in_a_rent_paid_around_the_months_end_is_not_a_new_commitment(conn):
    account(conn)
    rent(conn, "2026-01-30", "2026-02-27", "2026-03-30", "2026-04-30")
    rent(conn, "2026-06-01", "2026-06-30", "2026-07-30", "2026-08-31", "2026-09-30", "2026-10-30", amount=30800)
    assert every_month_closed(conn) == []


def test_a_rent_paid_early_at_a_new_amount_is_not_missing(conn):
    account(conn)
    rent(conn, "2026-02-02", "2026-03-02", "2026-04-01", "2026-05-01", "2026-06-01", "2026-07-01", "2026-08-03")
    rent(conn, "2026-08-31", "2026-10-01", amount=30800)
    assert every_month_closed(conn) == []


def test_a_sip_next_charged_32_days_into_the_statements_is_not_new(conn):
    account(conn)
    for day in ("2026-02-02", "2026-03-02", "2026-04-01", "2026-05-01", "2026-06-01"):
        pay(conn, day, 5000, "mf sip", category="Investments")
    assert every_month_closed(conn) == [("2026-07", "not_paid", "mf sip", 5000)]


def test_a_shop_visited_on_no_particular_day_is_never_not_paid(conn):
    account(conn)
    for month, day in zip(months("2026-01", "2026-08"), (8, 11, 6, 14, 3, 2, 20, 2), strict=True):
        pay(conn, f"{month}-{day:02d}", 400, "salon")
    assert every_month_closed(conn) == []


def test_a_second_plan_needs_every_earlier_amount_charged_again(conn):
    account(conn)
    monthly(conn, "tel", 900, "2026-01", "2026-10")
    pay(conn, "2026-05-20", 700, "tel")
    monthly(conn, "tel", 1000, "2026-06", "2026-10", day=12)
    assert new_names(conn) == set()


@pytest.mark.parametrize("earlier, reported", [("2026-04-26", False), ("2026-04-25", True)])
def test_a_charge_45_days_before_the_first_one_counts_against_new(conn, earlier, reported):
    account(conn)
    pay(conn, earlier, 900, "club")
    monthly(conn, "club", 1000, "2026-06", "2026-10", day=10)
    assert new_names(conn) == ({"club"} if reported else set())


def test_a_usual_day_is_judged_on_the_last_three_charges(conn):
    account(conn)
    pay(conn, "2026-06-20", 900, "gym")  # an odd day, long enough ago
    monthly(conn, "gym", 900, "2026-07", "2026-09")
    assert of_type(month_changes(conn, "2026-10"), "not_paid")


# --- possibly paid twice ------------------------------------------------------------------


def twice(conn, month="2026-10"):
    return month_changes(conn, month)["paid_twice"]


def spent(conn, amount=5000, date="2026-10-15"):
    """Something to make the month's Spent."""
    pay(conn, date, amount, f"filler {date}")


def test_the_same_amount_to_one_payee_twice_in_a_day(conn):
    account(conn)
    account(conn, "b")
    spent(conn)
    one = pay(conn, "2026-10-07", 850, "cafe", ref=111111111111)
    two = pay(conn, "2026-10-07", 850, "cafe", ref=222222222222, acct="b")
    assert twice(conn) == [{
        "name": "cafe", "keys": ["CAFE"], "amount": 850, "extra": 1, "total": 850.0,
        "payments": [
            {"id": one, "date": "2026-10-07", "ref": "111111111111"},
            {"id": two, "date": "2026-10-07", "ref": "222222222222"},
        ],
    }]
    assert sorted((r["id"], r["amount"]) for r in ledger_rows(conn, "CAFE", "2026-10")) == [(one, 850), (two, 850)]


def test_three_equal_payments_in_a_day_are_one_finding(conn):
    account(conn)
    spent(conn)
    for _ in range(3):
        pay(conn, "2026-10-07", 850, "cafe")
    [found] = twice(conn)
    assert (found["extra"], found["total"], len(found["payments"])) == (2, 1700.0, 3)


def test_a_hotel_paid_five_nights_running_says_nothing(conn):
    account(conn)
    spent(conn)
    for day in range(5, 10):
        pay(conn, f"2026-10-{day:02d}", 3000, "hotel sunrise")
    assert twice(conn) == []


def test_a_card_line_has_no_reference(conn):
    account(conn)
    spent(conn)
    for _ in range(2):
        pay(conn, "2026-10-07", 850, raw="POS 416021XXXXXX1234 BLUE TOKAI")
    [found] = twice(conn)
    assert [p["ref"] for p in found["payments"]] == [None, None]


@pytest.mark.parametrize("change", ["the next day", "amount", "payee"])
def test_what_is_not_paid_twice(conn, change):
    account(conn)
    spent(conn)
    pay(conn, "2026-10-07", 850, "cafe")
    pay(
        conn, "2026-10-08" if change == "the next day" else "2026-10-07",
        851 if change == "amount" else 850, "other" if change == "payee" else "cafe",
    )
    assert twice(conn) == []


def test_rows_with_no_payee_and_self_transfers_are_left_out(conn):
    account(conn)
    spent(conn)
    for _ in range(2):
        pay(conn, "2026-10-07", 2000, raw="ATM WDL 1234 MG ROAD")
        pay(conn, "2026-10-07", 3000, "myself", category="Self Transfers")
    assert twice(conn) == []


def test_one_payment_recorded_twice_is_not_paid_twice(conn):
    account(conn)
    spent(conn)
    for _ in range(2):
        pay(conn, "2026-10-07", 850, "cafe", ref=111111111111)
    assert twice(conn) == []


def test_a_habit_at_a_fixed_price_is_not_reported(conn):
    account(conn)
    spent(conn)
    for month in months("2026-07", "2026-09"):
        for day in (3, 10, 17):
            pay(conn, f"{month}-{day:02d}", 40, "canteen")
    for _ in range(2):
        pay(conn, "2026-10-07", 40, "canteen")
    assert twice(conn) == []


def test_rent_paid_once_a_month_and_twice_now_is_reported(conn):
    account(conn)
    monthly(conn, "rent", 20000, "2026-01", "2026-10")
    pay(conn, "2026-10-05", 20000, "rent")
    assert [f["name"] for f in twice(conn)] == ["rent"]


def test_a_payee_that_was_paid_like_this_before_is_not_reported(conn):
    account(conn)
    for month in ("2026-08", "2026-10"):
        spent(conn, date=f"{month}-15")
        for _ in range(2):
            pay(conn, f"{month}-07", 850, "cafe")
    assert [f["name"] for f in twice(conn, "2026-08")] == ["cafe"]
    assert twice(conn, "2026-10") == []


def test_a_repeat_that_came_back_does_not_hide_the_next_one(conn):
    account(conn)
    for month in ("2026-08", "2026-10"):
        spent(conn, date=f"{month}-15")
        for _ in range(2):
            pay(conn, f"{month}-07", 850, "cafe")
    pay(conn, "2026-08-09", 850, "cafe", dc="credit", category=None)
    assert [f["name"] for f in twice(conn, "2026-10")] == ["cafe"]


def test_a_pair_too_small_to_matter(conn):
    account(conn)
    spent(conn, 100000)
    for _ in range(2):
        pay(conn, "2026-10-07", 100, "tea")
        pay(conn, "2026-10-07", 101, "coffee")
    assert [f["name"] for f in twice(conn)] == ["coffee"]  # Spent is 100402: a thousandth is 100.40


@pytest.mark.parametrize("credit", ["reversal", "same payee", "linked"])
def test_a_repeat_that_came_back(conn, credit):
    account(conn, last="2026-12")
    spent(conn)
    pay(conn, "2026-10-07", 850, "cafe", ref=111111111111)
    second = pay(conn, "2026-10-07", 850, "cafe", ref=222222222222)
    if credit == "reversal":
        pay(conn, "2026-10-09", 850, raw="REV-UPI/somebody/222222222222/rev", dc="credit", category=None)
    elif credit == "same payee":
        pay(conn, "2026-12-06", 850, "cafe", dc="credit", category=None)  # 60 days after
    else:
        link(conn, second, pay(conn, "2026-10-12", 850, "bank", dc="credit", category=None))
    assert twice(conn) == []


@pytest.mark.parametrize("date, payee, amount", [
    ("2026-12-07", "cafe", 850),  # 61 days after
    ("2026-10-06", "cafe", 850),  # before them
    ("2026-10-09", "cafe", 849),
    ("2026-10-09", "friend", 850),
])
def test_a_credit_that_gives_nothing_back(conn, date, payee, amount):
    account(conn, last="2026-12")
    spent(conn)
    pay(conn, "2026-10-07", 850, "cafe")
    pay(conn, "2026-10-07", 850, "cafe")
    pay(conn, date, amount, payee, dc="credit", category=None)
    assert [f["extra"] for f in twice(conn)] == [1]


def test_one_credit_takes_away_one_repeat(conn):
    account(conn)
    spent(conn)
    for _ in range(3):
        pay(conn, "2026-10-07", 850, "cafe")
    pay(conn, "2026-10-09", 850, "cafe", dc="credit", category=None)
    assert [(f["extra"], f["total"]) for f in twice(conn)] == [(1, 850.0)]


def test_a_credit_used_by_last_months_repeat_is_not_used_again(conn):
    account(conn)
    spent(conn)
    spent(conn, date="2026-09-15")
    for day in ("2026-09-30", "2026-09-30", "2026-10-03", "2026-10-03"):
        pay(conn, day, 850, "cafe")
    pay(conn, "2026-10-04", 850, "cafe", dc="credit", category=None)
    assert twice(conn, "2026-09") == []
    assert [f["extra"] for f in twice(conn, "2026-10")] == [1]


def test_a_credit_with_the_same_reference_that_is_no_reversal_gives_nothing_back(conn):
    account(conn)
    spent(conn)
    for ref in (111111111111, 222222222222):
        pay(conn, "2026-10-07", 850, "cafe", ref=ref)
    pay(conn, "2026-10-09", 850, "friend", ref=111111111111, dc="credit", category=None)
    assert [f["extra"] for f in twice(conn)] == [1]


def test_credits_take_back_no_more_than_the_repeats(conn):
    account(conn)
    spent(conn)
    monthly(conn, "cafe", 850, "2026-06", "2026-09")  # enough months that two pairs are no habit
    for day in ("2026-10-07", "2026-10-20"):
        for _ in range(2):
            pay(conn, day, 850, "cafe")
    for _ in range(2):
        pay(conn, "2026-10-25", 850, "cafe", dc="credit", category=None)
    assert twice(conn) == []


# --- bank fees ------------------------------------------------------------------------------

FEES = [
    "MIN BAL CHGS FOR OCT 2026",
    "AMB CHARGES INCL GST FOR SEP26",
    "CHRG: NON MAINTENANCE OF MINIMUM BALANCE",
    "SMS CHARGES FOR QTR SEP 26",
    "SMSChgs Jul-Sep26+GST",
    "InstaAlert Chg Oct26",
    "DEBIT CARD ANNUAL FEE 4321XXXXXX",
    "DCARDFEE5187XXXXXXXX1234",
    "ATM DECLINE CHARGES 041026",
    "CHRG: ATM WDL BEYOND FREE LIMIT",
    "IMPS CHRG",
    "NEFT CHARGES 12/11",
    "IMPS-CHG-628812345678",
    "RTGS CHARGES INCL GST",
    "GST ON CHARGES",
    "CHQ RETURN CHARGES 000123",
    "ECS RTN CHGS 05-10-26",
    "NACH RTN CHRG_051026",
    "ACCOUNT MAINTENANCE FEE",
    "MONTHLY SERVICE FEE",
    "OVERDRAFT FEE FOR A $12.00 ITEM",
    "NON-CHASE ATM FEE-WITH",
    "FOREIGN TRANSACTION FEE",
    "INTERNATIONAL TRANSACTION FEE",
    "NON-STERLING TRANSACTION FEE",
    "UNARRANGED OVERDRAFT USAGE FEE",
    "LATE PAYMENT FEE",
    "CARD REPLACEMENT FEE",
    "RETURNED ITEM FEE",
    "DISHONOUR FEE",
    "ACCOUNT KEEPING FEE",
    "FALL BELOW FEE",
    "A/C MAINTENANCE CHARGES",
]
FEES += """SMS CHRG FOR:01-07-2026to30-09-2026
Chrg: SMS alert Q2
CHRG: SMS CHARGES FOR SEP 26 QTR
SMS ALERT CHARGES QTR ENDED SEP26
AVG MONTHLY BAL CHARGES SEP26
MONTHLY AVERAGE BALANCE NON MAINTENANCE CHARGES
MINIMUM BALANCE CHARGE
CONSOLIDATED CHARGES FOR A/C
CONSOLIDATED CHARGES FOR SEP 26
CHARGES FOR NON MAINTENANCE OF AMB
NMMAB CHARGES
AQB NON-MAINT CHARGES
DEBIT CARD AMC
ATM AMC CHGS
ANNUAL MAINTENANCE CHARGES DEBIT CARD
ANNUAL CHGS FOR DEBIT CARD 4321
DC ANNUAL FEE
DEBIT-ATM CARD ISSUE FEE
CREDIT CARD ANNUAL FEE
CHEQUE BOOK CHARGES
CHARGES FOR DD ISSUE
DEMAND DRAFT ISSUE CHARGES
DUPLICATE STATEMENT CHARGES
LEDGER FOLIO CHARGES
CASH HANDLING CHARGES
INWARD CHQ RETURN CHARGES
I/W CHQ RTN CHG
O/W CHQ RETURN CHGS
CHEQUE RETURN CHARGES INSUFFICIENT FUNDS
ECS/NACH RETURN CHARGES
ACH D- RETURN CHARGES
SI FAILURE CHARGES
STANDING INSTRUCTION FAILURE CHARGES
NACH MANDATE CHARGES
EMI BOUNCE CHARGES
NFS ATM CHARGES
EXCESS ATM TXN CHARGES
ATM TRANSACTION DECLINE CHG
IMPS P2A CHARGES
NEFT CHGS INC GST
NEFT CHRG 041026
NEFT OUTWARD CHARGES
CHARGES FOR NEFT TXN
BANK CHARGES
GST @18% ON CHARGES
GST ON SMS CHARGES
GST ON DEBIT CARD AMC
SERVICE TAX ON CHARGES
FCY MARKUP FEE
DCC MARKUP CHARGE
INTL TXN FEE
CROSS BORDER FEE
FOREIGN EXCHANGE FEE
NON-STERLING PURCHASE FEE
NON-GBP TRANS FEE
CASH ADVANCE FEE
OVERLIMIT FEE
LATE PAYMENT CHARGES
OVERDRAFT PAID ITEM FEE
INSUFFICIENT FUNDS FEE
NSF FEE
OD FEE
UNPAID ITEM FEE
RETURNED DD FEE
ACCOUNT FEE
MONTHLY ACCT FEE
WIRE TRANSFER FEE
STOP PAYMENT FEE
PAPER STATEMENT FEE
OUT OF NETWORK ATM FEE
NON-WELLS FARGO ATM TRANSACTION FEE
ATM OPERATOR FEE
INTERAC E-TRANSFER FEE
DISHONOUR FEE PERIODICAL PAYMENT
INTERNATIONAL TRANSACTION FEE VALUE DATE 04/10/2026
CDSL DP CHARGES
DEMAT AMC CHARGES
LOCKER RENT
ACCOUNT CLOSURE CHARGES
PENAL CHARGES
SB:SMS CHARGES
TO CHARGES SMS
MISC-SMS CHARGES
POS DECLINE CHARGES
ECOM DECLINE CHARGES
UPI CHARGES""".splitlines()
NOT_FEES = [
    "SOCIETY MAINTENANCE CHARGES",
    "MAINTENANCE CHARGES FLAT 302",
    "SCHOOL FEE",
    "ELECTRICITY CHARGES",
    "SERVICE CHARGE",
    "PARKING FEE",
    "LATE FEE",
    "CLUB ANNUAL FEE",
    "ANNUAL FEE GYM",
    "NEFT SOCIETY MAINTENANCE CHARGES",
    "NEFT/N123456789/ACME SMS CHARGES",
    "IMPS/628812345678/RAVI/ATM CHARGES",
    "POS 4160XXXX1234 OVERDRAFT FEE CAFE",
    "UPI/ATM CHARGES STORE/123456789012/pay",
    "UPI/SMS CHARGES/123456789012/min bal chgs",
    "UPI/SCHOOL/123456789012/LATE PAYMENT FEE",
    "ATM WDL 1234 MG ROAD",
    "ATM CASH 5000",
    "GST PAYMENT",
    "NEFT CHARGES REFUND TO RAVI",
]


NOT_FEES += """MONTHLY MAINTENANCE CHARGES FLAT 302
MONTHLY MAINTENANCE CHARGES
MONTHLY MAINTENANCE FEE
MONTHLY MAINTENANCE FEE GREEN PARK SOCIETY
MONTHLY MAINTENANCE CHARGES PRESTIGE APTS
MONTHLY SERVICE CHARGES URBAN COMPANY
MONTHLY SERVICE FEE PLANET FITNESS
AC SERVICE CHARGE URBAN COMPANY
AC SERVICE CHARGES
AC SERVICE FEE COOLCARE
A/C SERVICE CHARGES VOLTAS
AC MAINTENANCE CHARGES
LATE PAYMENT FEE BESCOM
LATE PAYMENT FEE SCHOOL
LATE PAYMENT CHARGES ELECTRICITY
SMS CHARGES TWILIO
SMS FEES GATEWAY MSG91
SMS CHRGS TEXTLOCAL
CARD MEMBERSHIP FEE COSTCO
CARD FEE TO GYM
CARD CHARGES METRO CARD
CARD CHARGE STARBUCKS
CARD RENEWAL FEE LIBRARY
CARD ISSUE FEE DELHI METRO
CREDIT CARD FEE SCHOOL OF MUSIC
DEBIT CARD PURCHASE PARKING FEE
FX FEE WISE
FX CHARGES WISE
ANNUAL FEE
ANNUAL FEE GST COSTCO
MEMBERSHIP FEE
ACCOUNT SERVICE FEE SPOTIFY
ACCOUNT MAINTENANCE FEE COINBASE
ACCT KEEPING FEE CA SHARMA
RETURN FEE AMAZON
RETURN CHARGES MYNTRA
RETURNED ITEM FEE ZARA
FOREIGN TRANSACTION FEE VISA EMBASSY
INTERNATIONAL FEE UNIVERSITY OF LEEDS
INTERNATIONAL CHARGES DHL
GST ON CHARGES HOTEL TAJ
TAX ON FEES UNIVERSITY
ATM WDL CHARGES ROAD
ATM WITHDRAWAL SCHOOL FEE COUNTER SBI
ATM CASH 5000 +CHARGES 20
SI NETFLIX RETURN GIFT CHARGES
SI RETURN FLIGHT CHARGES MAKEMYTRIP
ITEM RETURN SHIPPING FEE EBAY
ACH RETURN PATH FEE INC
MIN BAL WALLET TOPUP CHARGES FASTAG
MONTHLY AVERAGE BAL
OVERDRAFT INTEREST CHARGE
CHARGE ATMOSPHERE CAFE
DC FEES DISTRICT COURT
SERVICE CHARGES
BRANCH FEE
TUITION FEE
COURT FEE
BIL/ONL/0001/SCHOOL/LATE PAYMENT FEE
NEFT DR-HDFC0001-CHARGES
张伟 ATM FEE
NEFT/N278261234567890/MAINTENANCE CHARGES
IMPS/P2A/523412345678/XXXXXXX1234/CA FEES
UPI-9876543210-523412345678-MONTHLY MAINTENANCE CHARGES
RTGS/261004123456/REGISTRATION CHARGES
INTERNATIONAL MOBILE CHARGES
INTERNATIONAL MEMBERSHIP FEE
CHQ PAID FEES""".splitlines()


FEES += """IMPS CHRG 523412345678
DAILY OVERDRAFT FEE
ARRANGED OVERDRAFT USAGE FEE
OVERDRAFT PROTECTION TRANSFER FEE
CHARGE FOR LESS THAN MIN BALANCE
CHARGES FOR LOW BALANCE
INSUFFICIENT FUND CHARGES
CHEQUE BOOK CHARGES 25 LEAVES
SMS CHARGES FOR QUARTER ENDING 30-09-2026
FOREIGN EXCHANGE RATE ADJUSTMENT FEE
.ATM INQ FEE""".splitlines()


@pytest.mark.parametrize("line", FEES)
def test_a_bank_fee_line(line):
    assert is_bank_fee(line)


@pytest.mark.parametrize("line", NOT_FEES)
def test_not_a_bank_fee_line(line):
    assert not is_bank_fee(line)


def test_a_year_after_a_transfer_word_is_no_reference():
    assert is_bank_fee("NEFT 2026 CHARGES")
    assert not is_bank_fee("NEFT 202610 CHARGES")


def fees(conn, month="2026-10"):
    return month_changes(conn, month)["fees"]


def test_the_months_fees(conn):
    account(conn, last="2026-11")
    one = pay(conn, "2026-10-03", 17.70, raw="SMS CHARGES FOR QTR SEP 26", category=None)
    two = pay(conn, "2026-10-09", 590.10, raw="MIN BAL CHGS FOR SEP 2026")
    pay(conn, "2026-11-03", 17.70, raw="SMS CHARGES FOR QTR DEC 26")
    pay(conn, "2026-10-04", 100, "shop")
    pay(conn, "2026-10-05", 9, raw="SMS CHARGES", dc="credit")  # a credit is never a fee
    assert fees(conn) == {"total": 607.8, "items": [
        {"id": one, "date": "2026-10-03", "amount": 17.70, "description": "SMS CHARGES FOR QTR SEP 26"},
        {"id": two, "date": "2026-10-09", "amount": 590.10, "description": "MIN BAL CHGS FOR SEP 2026"},
    ]}


@pytest.mark.parametrize("line", [
    "SMS CHARGES REVERSAL", "REVERSAL OF CHARGES", "SMS CHARGES", "REFUND OF SMS CHARGES", "FEE REFUND",
    "CHARGES WAIVED", "REVSL AMB CHG", "REV:SMS CHARGES", "WAIVER OF AMB CHARGES", "ATM FEE REBATE",
])
def test_a_fee_given_back_is_left_out(conn, line):
    account(conn, last="2026-12")
    pay(conn, "2026-10-03", 17.70, raw="SMS CHARGES")
    pay(conn, "2026-12-02", 17.70, raw=line, dc="credit")  # 60 days later
    assert fees(conn) == EMPTY_FEES


@pytest.mark.parametrize("date, amount, line, acct", [
    ("2026-12-03", 17.70, "REVERSAL", "a"),  # 61 days
    ("2026-10-02", 17.70, "REVERSAL", "a"),  # before the fee
    ("2026-10-05", 17.00, "REVERSAL", "a"),
    ("2026-10-05", 17.70, "REVERSAL", "b"),
    ("2026-10-05", 17.70, "SALARY", "a"),
    ("2026-10-05", 17.70, "REFUND AMAZON", "a"),
    ("2026-10-05", 17.70, "REV-UPI/shop/123456789012/x", "a"),
])
def test_a_credit_that_gives_no_fee_back(conn, date, amount, line, acct):
    account(conn, last="2026-12")
    account(conn, "b", last="2026-12")
    pay(conn, "2026-10-03", 17.70, raw="SMS CHARGES")
    pay(conn, date, amount, raw=line, dc="credit", acct=acct)
    assert fees(conn)["total"] == 17.7


def test_one_credit_gives_back_one_fee(conn):
    account(conn)
    pay(conn, "2026-10-03", 17.70, raw="SMS CHARGES")
    pay(conn, "2026-10-04", 17.70, raw="SMS CHARGES")
    pay(conn, "2026-10-05", 17.70, raw="REVERSAL", dc="credit")
    assert [i["date"] for i in fees(conn)["items"]] == ["2026-10-03"]


# --- what was charged instead, on the repeating charges ---------------------------------


def instead(conn, month="2026-10"):
    return {(i["name"], i["amount"]): i["charged_instead"] for i in summarize_insights(conn, month)["recurring"]}


def test_a_repeating_charge_says_the_new_price_charged_instead(conn):
    account(conn)
    monthly(conn, "netflix", 649, "2026-01", "2026-09")
    pay(conn, "2026-10-07", 799, "netflix")
    assert instead(conn) == {("netflix", 649): {"amount": 799, "date": "2026-10-07"}}
    assert instead(conn, "2026-09") == {("netflix", 649): None}  # it was charged itself
    assert summarize_insights(conn, "2026-10")["recurring_summary"] == {"monthly_total": 649, "count": 1}
    try:
        [row] = TestClient(app_for(conn)).get("/api/insights/habits").json()["recurring"]
    finally:
        app.dependency_overrides.pop(get_db)
    assert row["charged_instead"] == {"amount": 799, "date": "2026-10-07"}


def test_of_two_plans_only_the_unpaid_one_says_what_was_charged_instead(conn):
    account(conn)
    monthly(conn, "google", 130, "2026-01", "2026-10")
    monthly(conn, "google", 650, "2026-01", "2026-09", day=20)
    pay(conn, "2026-10-20", 850, "google")
    assert instead(conn) == {("google", 650): {"amount": 850, "date": "2026-10-20"}, ("google", 130): None}


@pytest.mark.parametrize("charged", [[], [200, 3000]])
def test_no_charge_or_two_unrelated_ones_say_nothing_instead(conn, charged):
    account(conn)
    monthly(conn, "netflix", 649, "2026-01", "2026-09")
    for amount in charged:
        pay(conn, "2026-10-07", amount, "netflix")
    assert instead(conn) == {("netflix", 649): None}


def test_one_other_amount_charged_twice_says_it_with_the_first_date(conn):
    account(conn)
    monthly(conn, "adobe", 1500, "2026-07", "2026-09", day=20)
    pay(conn, "2026-10-20", 1800, "adobe")
    pay(conn, "2026-10-21", 1800, "adobe")
    assert instead(conn) == {("adobe", 1500): {"amount": 1800, "date": "2026-10-20"}}


def test_the_closed_months_summary_carries_what_was_charged_instead(conn):
    account(conn)
    monthly(conn, "netflix", 649, "2026-01", "2026-09")
    pay(conn, "2026-10-07", 799, "netflix")
    [row] = close_month(conn, "2026-10")["summary"]["figures"]["recurring"]
    assert row["charged_instead"] == {"amount": 799, "date": "2026-10-07"}


# --- the route and the snapshot ------------------------------------------------------------


def ledger_rows(conn, key, month):
    app.dependency_overrides[get_db] = lambda: conn
    try:
        response = TestClient(app).get("/api/transactions", params={"payee_key": key, "month": month})
    finally:
        app.dependency_overrides.pop(get_db)
    return response.json()


def app_for(conn):
    app.dependency_overrides[get_db] = lambda: conn
    return app


@pytest.fixture
def client(conn):
    app.dependency_overrides[get_db] = lambda: conn
    yield TestClient(app)
    app.dependency_overrides.pop(get_db)


def october(conn):
    account(conn)
    monthly(conn, "netflix", 499, "2026-01", "2026-09")
    pay(conn, "2026-10-05", 649, "netflix")
    pay(conn, "2026-10-06", 17.70, raw="SMS CHARGES")


def test_the_route_computes_an_open_month_and_writes_nothing(conn, client):
    october(conn)
    conn.commit()
    before = conn.total_changes
    response = client.get("/api/months/2026-10/changes")
    assert response.status_code == 200
    assert response.json() == month_changes(conn, "2026-10")
    assert response.json()["commitments"][0]["type"] == "price"
    assert conn.total_changes == before
    assert client.get("/api/months/2026-13/changes").status_code == 422


def test_the_close_keeps_the_changes_as_they_were(conn, client):
    october(conn)
    live = month_changes(conn, "2026-10")
    closed = close_month(conn, "2026-10")
    assert closed["summary"]["changes"] == live
    assert closed["summary"]["version"] == 1
    set_payee_name(conn, "NETFLIX", "Films")
    assert client.get("/api/months/2026-10/changes").json() == live

    reopen_month(conn, "2026-10")
    assert client.get("/api/months/2026-10/changes").json()["commitments"][0]["name"] == "Films"
    assert close_month(conn, "2026-10")["summary"]["changes"]["commitments"][0]["name"] == "Films"


def test_undoing_a_reopen_brings_back_the_changes_kept_at_the_close(conn, client):
    october(conn)
    conn.commit()
    assert client.post("/api/months/2026-10/close").status_code == 200
    kept = conn.execute("SELECT summary FROM month_closes").fetchone()[0]
    assert json.loads(kept)["changes"]["commitments"]

    reopened = client.post("/api/months/2026-10/reopen").json()
    set_payee_name(conn, "NETFLIX", "Films")
    conn.commit()
    assert client.get("/api/months/2026-10/changes").json()["commitments"][0]["name"] == "Films"

    undone = client.post(f"/api/changes/{reopened['change_id']}/undo")
    assert undone.status_code == 200, undone.text
    assert conn.execute("SELECT summary FROM month_closes").fetchone()[0] == kept
    assert client.get("/api/months/2026-10/changes").json() == json.loads(kept)["changes"]


def test_a_month_closed_before_this_release_has_no_changes(conn, client):
    october(conn)
    close_month(conn, "2026-10")
    summary = json.loads(conn.execute("SELECT summary FROM month_closes").fetchone()[0])
    del summary["changes"]
    conn.execute("UPDATE month_closes SET summary = ?", (json.dumps(summary),))
    assert client.get("/api/months/2026-10/changes").json() == {
        "available": False, "since": None, "commitments": [], "paid_twice": [], "fees": EMPTY_FEES,
    }


def test_undoing_a_reopen_of_a_month_closed_before_this_release(conn, client):
    october(conn)
    conn.commit()
    assert client.post("/api/months/2026-10/close").status_code == 200
    summary = json.loads(conn.execute("SELECT summary FROM month_closes").fetchone()[0])
    del summary["changes"]
    conn.execute("UPDATE month_closes SET summary = ?", (json.dumps(summary),))
    conn.commit()

    reopened = client.post("/api/months/2026-10/reopen").json()
    assert client.get("/api/months/2026-10/changes").json()["available"] is True
    undone = client.post(f"/api/changes/{reopened['change_id']}/undo")
    assert undone.status_code == 200, undone.text
    assert client.get("/api/months/2026-10/changes").json()["available"] is False
