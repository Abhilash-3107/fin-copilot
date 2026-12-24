"""The year (GET /api/years): the month's definitions over twelve months, and the
evidence totals, each line of which is a payment on a statement."""
from __future__ import annotations

import csv
import io
import random

import pytest
from fastapi.testclient import TestClient
from test_insights_accounts import add_account, add_statement, link, seed
from test_insights_accounts import group as expense_group

from finance_copilot.clock import today
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.db.queries.categories import (
    add_subcategory,
    merge_subcategory,
    rename_subcategory,
    resolve_category_ids,
)
from finance_copilot.db.queries.years import parse_year
from finance_copilot.demo_seed import seed as seed_demo

FY = "2026-27"


@pytest.fixture(autouse=True)
def pinned_today(monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2027-05-10")


@pytest.fixture
def conn():
    conn = get_connection()
    init_db(conn)
    yield conn
    conn.close()


@pytest.fixture
def client(conn):
    from finance_copilot.main import app

    return TestClient(app)


@pytest.fixture
def acct(conn):
    account = add_account(conn, "a", name="Kotak")
    add_statement(conn, "s", account, "2026-04-01", "2027-03-31", "2026-04-01", "2027-03-31")
    conn.commit()
    return account


def pay(conn, day, amount, category=None, subcategory=None, dc="debit", source="manual",
        confidence=0.9, raw=None, meta=None, key=None, merchant=None, statement="s"):
    txn = seed(conn, statement, day, amount, dc, category=category, subcategory=subcategory,
               counterparty=key, source=source, merchant=merchant)
    if raw or meta:
        conn.execute(
            "UPDATE transactions SET raw_description = COALESCE(?, raw_description), upi_meta = ? WHERE id = ?",
            (raw, meta, txn),
        )
    if category:
        category_id, subcategory_id = resolve_category_ids(conn, category, subcategory)
        conn.execute(
            "UPDATE annotations SET category_id = ?, subcategory_id = ?, confidence = ? WHERE transaction_id = ?",
            (category_id, subcategory_id, confidence, txn),
        )
    conn.commit()
    return txn


def get(client, path, **params):
    response = client.get(path, params=params)
    assert response.status_code == 200, response.text
    return response.json()


def year(client, key=FY):
    return get(client, f"/api/years/{key}")


def groups(result):
    return {g["key"]: g for g in result["evidence"]}


def cents(value):
    return round(value * 100)


def rent(conn, day, amount=20000, **kw):
    return pay(conn, day, amount, "Housing", "Rent", **kw)


# --- keys and bounds ---------------------------------------------------------


@pytest.mark.parametrize("key,start,end,kind", [
    ("2026-27", "2026-04-01", "2027-03-31", "financial"),
    ("1999-00", "1999-04-01", "2000-03-31", "financial"),
    ("2026", "2026-01-01", "2026-12-31", "calendar"),
])
def test_keys_of_both_kinds(key, start, end, kind):
    assert parse_year(key) == {"key": key, "start": start, "end": end, "kind": kind}


@pytest.mark.parametrize("key", [
    "2026-28", "2026-7", "2026-2027", "2026-26", "26-27", "0000", "0000-01", "2026 ", "abc", "2026-27x",
    "\u0662\u0660\u0662\u0666",
])
def test_a_malformed_key_is_422(client, key):
    assert client.get(f"/api/years/{key}").status_code == 422
    assert client.get(f"/api/years/{key}/evidence.csv").status_code == 422


def test_the_years_that_have_a_transaction(client, conn, acct):
    assert get(client, "/api/years") == {"years": []}
    for day in ("2025-02-10", "2026-03-31", "2026-04-01", "2027-02-28"):
        pay(conn, day, 10, "Shopping")
    listed = get(client, "/api/years")["years"]
    assert [y["key"] for y in listed] == ["2026-27", "2025-26", "2024-25", "2027", "2026", "2025"]
    assert listed[0] == parse_year("2026-27")


def test_31_march_and_1_april(client, conn, acct):
    rent(conn, "2026-03-31", 111)
    rent(conn, "2026-04-01", 222)
    rent(conn, "2027-03-31 23:59:00", 333)
    rent(conn, "2027-04-01", 444)
    assert groups(year(client, "2025-26"))["rent"]["total"] == 111
    assert groups(year(client, "2026-27"))["rent"]["total"] == 555
    assert groups(year(client, "2027-28"))["rent"]["total"] == 444
    assert groups(year(client, "2026"))["rent"]["total"] == 333
    assert year(client, "2026")["count"] == 2


def test_leap_day(client, conn, acct, monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2028-05-10")
    rent(conn, "2028-02-29", 500)
    result = year(client, "2027-28")
    assert groups(result)["rent"]["total"] == 500
    assert result["months"][-2] == {"month": "2028-02", "status": "complete", "money_in": 0.0,
                                    "money_out": 500.0, "invested": 0.0}


def test_an_empty_ledger_answers_with_zeros(client):
    result = year(client)
    assert result["count"] == 0
    assert result["evidence"] == [] and result["top_payees"] == [] and result["categories"] == []
    assert result["guesses"] == {"count": 0, "money_out": 0.0}
    assert result["verdict"]["money_in"] == result["verdict"]["money_out"] == 0
    assert result["unexplained"] == {"count": 0, "total": 0}
    assert len(result["months"]) == 12
    assert {m["status"] for m in result["months"]} == {"missing"}


def test_a_year_half_covered_and_one_still_running(client, conn, monkeypatch):
    account = add_account(conn, "a", name="Kotak")
    for month, end in (("2026-10", "31"), ("2026-11", "20")):
        add_statement(conn, month, account, f"{month}-01", f"{month}-{end}", f"{month}-01", f"{month}-{end}")
        pay(conn, f"{month}-05", 100, "Shopping", statement=month)
    monkeypatch.setenv("FC_TODAY", "2026-12-15")
    result = year(client)
    assert result["so_far"] is True
    assert [(m["month"], m["status"]) for m in result["months"]] == [
        ("2026-04", "missing"), ("2026-05", "missing"), ("2026-06", "missing"), ("2026-07", "missing"),
        ("2026-08", "missing"), ("2026-09", "missing"), ("2026-10", "complete"), ("2026-11", "partial"),
        ("2026-12", "missing"),
    ]
    monkeypatch.setenv("FC_TODAY", "2027-03-31")
    assert year(client)["so_far"] is True and len(year(client)["months"]) == 12
    monkeypatch.setenv("FC_TODAY", "2027-04-01")
    assert year(client)["so_far"] is False


def test_a_payment_dated_ahead_of_today_still_adds_up(client, conn, acct, monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-06-15")
    pay(conn, "2026-09-05", 100, "Shopping")
    result = year(client)
    assert [m["month"] for m in result["months"]] == ["2026-04", "2026-05", "2026-06", "2026-09"]
    assert sum(m["money_out"] for m in result["months"]) == result["verdict"]["money_out"] == 100


# --- the figures are the other screens' figures ------------------------------


@pytest.fixture
def demo(conn, client):
    seed_demo(conn, today())
    conn.commit()
    return client, conn


def test_each_figure_equals_its_other_screen(demo):
    client, _conn = demo
    listed = get(client, "/api/years")["years"]
    assert listed
    habits = {m["month"]: m for m in get(client, "/api/insights/habits", months=12)["months"]}
    for entry in listed:
        result = year(client, entry["key"])
        monthly = []
        for month in result["months"]:
            one = get(client, "/api/insights", month=month["month"])
            if one["month"] != month["month"]:  # no payments: insights shows the latest instead
                assert (month["money_in"], month["money_out"], month["invested"]) == (0, 0, 0)
                continue
            monthly.append(one)
            for key in ("money_in", "money_out", "invested"):
                assert month[key] == one["verdict"][key], (month["month"], key)
            if month["month"] in habits:
                assert month["status"] == habits[month["month"]]["status"]
        for key in ("money_in", "money_out", "invested", "kept", "earned", "other_in", "unsorted_in"):
            assert cents(result["verdict"][key]) == sum(cents(m["verdict"][key]) for m in monthly), key
        for key in ("money_in", "money_out", "invested"):
            assert cents(result["verdict"][key]) == sum(cents(m[key]) for m in result["months"])
        nets: dict[str, int] = {}
        for one in monthly:
            for row in one["categories"]:
                nets[row["category"]] = nets.get(row["category"], 0) + cents(row["net"])
        assert {c["category"]: cents(c["net"]) for c in result["categories"]} == nets
        assert cents(result["unexplained"]["total"]) == sum(cents(m["unexplained"]["total"]) for m in monthly)
        assert result["guesses"]["count"] == sum(m["guesses"]["count"] for m in monthly)
        assert cents(result["guesses"]["money_out"]) == sum(cents(m["guesses"]["money_out"]) for m in monthly)
        assert result["count"] == get(client, "/api/transactions/summary",
                                      date_from=result["start"], date_to=result["end"])["count"]
        assert len(result["top_payees"]) <= 5
        for payee in result["top_payees"]:
            assert set(payee) == {"name", "keys", "count", "total"}
        for group in result["evidence"]:
            check_group(client, result, group)


SUBCATEGORIES = {
    "rent": ("Housing", ["Rent"]),
    "health_insurance": ("Health", ["Health Insurance Premium"]),
    "insurance": ("Finances", ["Insurance Premium"]),
    "investments": ("Investments", []),
    "donations": ("Gifts & Donations", ["Charity", "Religious"]),
    "education": ("Education", ["Tuition & Fees"]),
    "tax": ("Finances", ["Tax Payment"]),
    "salary": ("Income", ["Salary"]),
    "interest": ("Income", ["Interest & Dividends"]),
}


def check_group(client, result, group, names=SUBCATEGORIES):
    category, subcategories = names[group["key"]]
    summary = get(client, "/api/transactions/summary", date_from=result["start"], date_to=result["end"],
                  category=category, subcategory=subcategories)
    paid, back = ("money_out", "money_in") if group["direction"] == "debit" else ("money_in", "money_out")
    assert cents(group["total"]) == cents(summary[paid]) == sum(cents(i["amount"]) for i in group["items"])
    assert group["count"] == len(group["items"])
    assert group["guesses"] == sum(i["guess"] for i in group["items"])
    assert [i["date"] for i in group["items"]] == sorted(i["date"] for i in group["items"])
    returned = group.get("came_back", {"total": 0, "count": 0, "items": []})
    assert returned["count"] == len(returned["items"])
    assert cents(returned["total"]) == sum(cents(i["amount"]) for i in returned["items"])
    # What came back under the category is what Transactions lists the other way; linked
    # credits of other categories come on top.
    same = [i for i in returned["items"]
            if i["category"] == category and (not subcategories or i["subcategory"] in subcategories)]
    assert cents(summary[back]) == sum(cents(i["amount"]) for i in same)
    assert summary["count"] == group["count"] + len(same)
    assert not {i["id"] for i in group["items"]} & {i["id"] for i in returned["items"]}
    if group["key"] == "investments":
        assert cents(group["total"]) == cents(result["verdict"]["invested"])


# --- evidence ----------------------------------------------------------------


ALL_GROUPS = [
    ("rent", "Rent", "debit"), ("health_insurance", "Health insurance", "debit"),
    ("insurance", "Other insurance", "debit"), ("investments", "Investments", "debit"),
    ("donations", "Donations", "debit"), ("education", "Education fees", "debit"),
    ("tax", "Tax paid", "debit"), ("salary", "Salary", "credit"),
    ("interest", "Interest and dividends", "credit"),
]


def one_of_each(conn):
    for i, (category, subcategories) in enumerate(SUBCATEGORIES.values()):
        dc = "credit" if category == "Income" else "debit"
        for sub in subcategories or [None, "Mutual Fund SIP"]:
            pay(conn, "2026-06-02", 1000 + i + 0.25, category, sub, dc=dc)


def test_groups_in_their_order_and_nothing_empty(client, conn, acct):
    rent(conn, "2026-05-01")
    assert [g["key"] for g in year(client)["evidence"]] == ["rent"]
    one_of_each(conn)
    pay(conn, "2026-06-03", 99, "Shopping")
    result = year(client)
    assert [(g["key"], g["label"], g["direction"]) for g in result["evidence"]] == ALL_GROUPS
    for group in result["evidence"]:
        check_group(client, result, group)
        assert "came_back" not in group


def test_an_item(client, conn, acct):
    meta = '{"ref": "612345678901", "vpa": "lord@ybl", "note": "rent", "bank": null, "shape": "x"}'
    txn = rent(conn, "2026-05-01", 25000.5, raw="UPI/LORD/612345678901/rent", meta=meta, key="LORD",
               merchant="Mr Lord")
    rent(conn, "2026-06-01", 100, source="llm", confidence=0.1)
    first, second = groups(year(client))["rent"]["items"]
    assert first == {"id": txn, "date": "2026-05-01", "payee": "Mr Lord", "amount": 25000.5, "category": "Housing",
                     "subcategory": "Rent", "ref": "612345678901", "account": "Kotak", "guess": False}
    assert (second["guess"], second["ref"]) == (True, None)


def test_guesses(client, conn, acct):
    rent(conn, "2026-05-01", 100, source="llm", confidence=0.1)
    rent(conn, "2026-06-01", 200)
    pay(conn, "2026-06-02", 50, "Shopping", source="llm", confidence=0.1)
    pay(conn, "2026-06-03", 70, "Investments", source="llm", confidence=0.1)
    result = year(client)
    assert result["guesses"] == {"count": 3, "money_out": 150.0}
    assert groups(result)["rent"]["guesses"] == 1


def row_guesses(result):
    rows = {c["category"]: c["guess"] for c in result["categories"]}
    rows.update({e["key"]: e["guess"] for e in result["breakdown"]["extras"]})
    return {key: value for key, value in rows.items() if value}


def test_each_row_says_which_part_of_it_is_a_guess(client, conn, acct):
    rent(conn, "2026-05-01", 100, source="llm", confidence=0.1)
    rent(conn, "2026-06-01", 200)
    pay(conn, "2026-06-02", 50, "Shopping", source="llm", confidence=0.1)
    pay(conn, "2026-07-02", 30, "Transfers", "Peer Transfer", source="llm", confidence=0.1)
    result = year(client)
    assert row_guesses(result) == {"Housing": 100.0, "Shopping": 50.0, "transfers": 30.0}
    monthly = [get(client, "/api/insights", month=m) for m in ("2026-05", "2026-06", "2026-07")]
    assert sum(row_guesses(result).values()) == sum(sum(row_guesses(m).values()) for m in monthly)
    assert sum(row_guesses(result).values()) == result["guesses"]["money_out"]


def test_closing_a_month_does_not_make_a_guess_look_checked(client, conn, acct):
    rent(conn, "2026-05-01", 100, source="llm", confidence=0.1)
    rent(conn, "2026-06-01", 200, source="llm", confidence=0.1)
    pay(conn, "2026-05-02", 40, "Housing", "Rent", dc="credit", source="llm", confidence=0.1)
    assert year(client)["evidence_to_check"] == 3
    conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-05', '{}')")
    conn.commit()
    result = year(client)
    group = groups(result)["rent"]
    assert [i["guess"] for i in group["items"] + group["came_back"]["items"]] == [True, True, True]
    assert group["guesses"] == 2
    assert result["evidence_to_check"] == 1
    assert [r[-1] for r in rows_of(client)[1:]] == ["yes", "yes", "yes"]
    # "Where it went" agrees with the tax papers: a close checks nothing.
    assert row_guesses(result) == {"Housing": 260.0}
    assert result["guesses"]["money_out"] == 300.0


def came_back(result, key):
    """(ids, total) of a group's came_back, checked against itself."""
    back = groups(result)[key]["came_back"]
    assert back["count"] == len(back["items"])
    assert cents(back["total"]) == sum(cents(i["amount"]) for i in back["items"])
    return [i["id"] for i in back["items"]], back["total"]


def test_money_that_came_back_is_said_not_subtracted(client, conn, acct):
    rent(conn, "2026-05-01", 20000)
    returned = rent(conn, "2026-06-01", 5000, dc="credit")
    redeemed = pay(conn, "2026-07-01", 3000, "Investments", "Mutual Fund SIP", dc="credit")
    result = year(client)
    found = groups(result)
    assert found["rent"]["total"] == 20000 and found["rent"]["count"] == 1
    assert came_back(result, "rent") == ([returned], 5000.0)
    assert found["rent"]["came_back"]["items"][0] == {
        "id": returned, "date": "2026-06-01", "payee": "X", "amount": 5000.0, "category": "Housing",
        "subcategory": "Rent", "ref": None, "account": "Kotak", "guess": False,
    }
    # Only money back in the year: said, with nothing paid.
    investments = found["investments"]
    assert (investments["total"], investments["count"], investments["items"]) == (0.0, 0, [])
    assert came_back(result, "investments") == ([redeemed], 3000.0)
    for group in result["evidence"]:
        check_group(client, result, group)


@pytest.mark.parametrize("link_type", ["refund", "reimbursement", "split"])
def test_a_linked_credit_of_another_category(client, conn, acct, link_type):
    deposit = rent(conn, "2026-05-01", 60000)
    returned = pay(conn, "2026-08-01", 55000, "Income", "Refund", dc="credit")
    link(conn, deposit, returned, link_type)
    conn.commit()
    result = year(client)
    assert groups(result)["rent"]["total"] == 60000
    assert came_back(result, "rent") == ([returned], 55000.0)
    assert groups(result)["rent"]["came_back"]["items"][0]["subcategory"] == "Refund"
    check_group(client, result, groups(result)["rent"])


def test_a_credit_counts_once_however_it_belongs(client, conn, acct):
    first, second = rent(conn, "2026-05-01"), rent(conn, "2026-06-01")
    returned = rent(conn, "2026-07-01", 900, dc="credit")
    link(conn, first, returned)
    link(conn, second, returned, "split")
    conn.commit()
    assert came_back(year(client), "rent") == ([returned], 900.0)


@pytest.mark.parametrize("credit_first", [False, True])
def test_a_link_that_pays_nothing_back_is_not_money_back(client, conn, acct, credit_first):
    made = [lambda: rent(conn, "2026-05-01", 900), lambda: pay(conn, "2026-05-01", 900, "Income", "Refund", dc="credit")]
    first, second = (make() for make in (made[::-1] if credit_first else made))
    link(conn, first, second, "transfer")
    conn.commit()
    assert "came_back" not in groups(year(client))["rent"]


def test_a_salary_reversal(client, conn, acct):
    pay(conn, "2026-05-01", 90000, "Income", "Salary", dc="credit")
    reversal = pay(conn, "2026-05-03", 500, "Income", "Salary")
    result = year(client)
    assert groups(result)["salary"]["total"] == 90000
    assert came_back(result, "salary") == ([reversal], 500.0)
    check_group(client, result, groups(result)["salary"])


def test_a_link_across_the_years_end(client, conn, acct):
    paid = rent(conn, "2026-03-20", 700)
    refund = pay(conn, "2026-04-05", 700, "Income", "Refund", dc="credit")
    late = rent(conn, "2027-03-20", 800)
    later = pay(conn, "2027-04-05", 800, "Income", "Refund", dc="credit")
    link(conn, paid, refund)
    link(conn, late, later)
    conn.commit()
    before = groups(year(client, "2025-26"))["rent"]
    assert before["total"] == 700 and "came_back" not in before
    result = year(client)
    assert groups(result)["rent"]["total"] == 800
    assert came_back(result, "rent") == ([refund], 700.0)
    after = year(client, "2027-28")
    assert groups(after)["rent"]["total"] == 0 and came_back(after, "rent") == ([later], 800.0)


# --- money back through an expense group ------------------------------------


@pytest.mark.parametrize("txn_type", ["refund", "reimbursement", "split"])
def test_a_deposit_returned_in_an_expense_group(client, conn, acct, txn_type):
    deposit = rent(conn, "2026-05-01", 60000)
    returned = pay(conn, "2026-08-01", 55000, "Income", "Refund", dc="credit")
    expense_group(conn, [(deposit, None), (returned, txn_type)])
    conn.commit()
    result = year(client)
    assert groups(result)["rent"]["total"] == 60000
    assert came_back(result, "rent") == ([returned], 55000.0)
    check_group(client, result, groups(result)["rent"])
    assert [(r[3], r[4], r[6]) for r in rows_of(client)[1:]] == [
        ("60000.0", "Out", "Rent"), ("55000.0", "In", "Refund")]


@pytest.mark.parametrize("other", ["Food & Dining", None])
def test_a_mixed_expense_group_claims_nothing(client, conn, acct, other):
    paid = rent(conn, "2026-05-01", 20000)
    dinner = pay(conn, "2026-05-02", 3000, other)
    returned = pay(conn, "2026-05-03", 1500, "Income", "Refund", dc="credit")
    expense_group(conn, [(paid, None), (dinner, None), (returned, "split")])
    conn.commit()
    assert "came_back" not in groups(year(client))["rent"]


def test_an_expense_group_across_two_evidence_groups_claims_nothing(client, conn, acct):
    paid = rent(conn, "2026-05-01", 20000)
    fees = pay(conn, "2026-05-02", 3000, "Education", "Tuition & Fees")
    returned = pay(conn, "2026-05-03", 1500, "Income", "Refund", dc="credit")
    expense_group(conn, [(paid, None), (fees, None), (returned, "split")])
    conn.commit()
    assert all("came_back" not in g for g in year(client)["evidence"])


@pytest.mark.parametrize("txn_type", ["event", "transfer", None])
def test_a_credit_not_typed_as_paying_back_is_not_claimed(client, conn, acct, txn_type):
    paid = rent(conn, "2026-05-01", 20000)
    credit = pay(conn, "2026-05-03", 1500, "Income", "Refund", dc="credit")
    expense_group(conn, [(paid, None), (credit, txn_type)])
    conn.commit()
    assert "came_back" not in groups(year(client))["rent"]


def test_a_credit_grouped_linked_and_in_the_subcategory_counts_once(client, conn, acct):
    first, second = rent(conn, "2026-05-01"), rent(conn, "2026-06-01")
    returned = rent(conn, "2026-07-01", 900, dc="credit")
    expense_group(conn, [(first, None), (second, None), (returned, "refund")])
    link(conn, first, returned)
    conn.commit()
    assert came_back(year(client), "rent") == ([returned], 900.0)


def test_an_expense_group_across_the_years_end(client, conn, acct):
    paid = rent(conn, "2026-03-20", 700)
    refund = pay(conn, "2026-04-05", 700, "Income", "Refund", dc="credit")
    expense_group(conn, [(paid, None), (refund, "refund")])
    conn.commit()
    assert "came_back" not in groups(year(client, "2025-26"))["rent"]
    result = year(client)
    assert groups(result)["rent"]["total"] == 0
    assert came_back(result, "rent") == ([refund], 700.0)


def test_a_renamed_category_stays_in_its_group(client, conn, acct):
    rent(conn, "2026-05-01", 100)
    rename_subcategory(conn, "cat_housing_rent", "House rent")
    conn.commit()
    group = groups(year(client))["rent"]
    assert (group["label"], group["total"], group["items"][0]["subcategory"]) == ("Rent", 100, "House rent")


def test_a_category_merged_away_takes_its_group_with_it(client, conn, acct):
    rent(conn, "2026-05-01", 100)
    pay(conn, "2026-05-02", 40, "Gifts & Donations", "Charity")
    merge_subcategory(conn, "cat_housing_rent", "cat_housing_repairs")
    merge_subcategory(conn, "cat_gift_religious", "cat_gift_charity")
    conn.commit()
    result = year(client)
    assert [g["key"] for g in result["evidence"]] == ["donations"]
    assert result["evidence"][0]["total"] == 40


def test_a_payment_waiting_on_a_transfer_question_reads_as_not_sorted(client, conn, acct):
    other = add_account(conn, "b", "sbi", name="SBI")
    add_statement(conn, "o", other, "2026-05-01", "2026-05-31")
    paid = rent(conn, "2026-05-01", 20000)
    waiting = pay(conn, "2026-05-02", 9000, "Transfers", "Peer Transfer", dc="credit", source="llm")
    pay(conn, "2026-05-02", 9000, statement="o")
    link(conn, paid, waiting)
    conn.commit()
    item = groups(year(client))["rent"]["came_back"]["items"][0]
    assert (item["id"], item["category"], item["subcategory"]) == (waiting, "Uncategorized", None)


# --- what a link or an expense group may claim --------------------------------


def linked(conn, payments, credit):
    for payment in payments:
        link(conn, payment, credit, "split")


def grouped(conn, payments, credit):
    expense_group(conn, [(p, None) for p in payments] + [(credit, "split")])


THROUGH = pytest.mark.parametrize("through", [linked, grouped])


def claims(result):
    """{group key: came_back ids} of the groups that have any."""
    return {g["key"]: [i["id"] for i in g["came_back"]["items"]] for g in result["evidence"] if "came_back" in g}


def refunded(conn, day, amount):
    return pay(conn, day, amount, "Income", "Refund", dc="credit")


@THROUGH
def test_a_credit_larger_than_what_it_pays_back_is_not_claimed(client, conn, acct, through):
    through(conn, [rent(conn, "2026-05-01", 500)], refunded(conn, "2026-05-03", 500.01))
    conn.commit()
    assert claims(year(client)) == {}


@THROUGH
def test_a_credit_may_pay_back_several_payments_together(client, conn, acct, through):
    payments = [rent(conn, "2026-05-01", 500), rent(conn, "2026-06-01", 500)]
    credit = refunded(conn, "2026-06-03", 1000)
    through(conn, payments, credit)
    conn.commit()
    assert claims(year(client)) == {"rent": [credit]}


@THROUGH
def test_credits_on_one_payment_are_claimed_oldest_first_up_to_it(client, conn, acct, through):
    paid = rent(conn, "2026-05-01", 1000)
    late = refunded(conn, "2026-07-01", 600)
    early = refunded(conn, "2026-06-01", 600)
    small = refunded(conn, "2026-08-01", 400)
    for credit in (late, early, small):
        through(conn, [paid], credit)
    conn.commit()
    assert claims(year(client)) == {"rent": [early, small]}


def test_credits_of_earlier_years_use_the_payment_up(client, conn, acct):
    paid = rent(conn, "2026-03-20", 700)
    first = refunded(conn, "2026-03-25", 700)
    again = refunded(conn, "2026-04-05", 700)
    link(conn, paid, first)
    link(conn, paid, again)
    conn.commit()
    assert claims(year(client)) == {}
    assert claims(year(client, "2025-26")) == {"rent": [first]}


def test_a_credit_under_the_category_uses_the_payment_up_first(client, conn, acct):
    paid = rent(conn, "2026-05-01", 1000)
    other = refunded(conn, "2026-06-01", 900)
    own = rent(conn, "2026-07-01", 900, dc="credit")
    link(conn, paid, other)
    link(conn, paid, own)
    conn.commit()
    assert claims(year(client)) == {"rent": [own]}


@THROUGH
def test_a_credit_paying_back_more_than_one_kind_is_claimed_by_none(client, conn, acct, through):
    payments = [
        rent(conn, "2026-05-01", 500), pay(conn, "2026-05-01", 2500, "Food & Dining"),
        pay(conn, "2026-05-02", 7000, "Education", "Tuition & Fees"),
    ]
    through(conn, payments, refunded(conn, "2026-05-03", 300))
    conn.commit()
    assert claims(year(client)) == {}


def test_a_link_to_rent_and_a_mixed_expense_group_is_claimed_by_none(client, conn, acct):
    paid, dinner = rent(conn, "2026-05-01", 500), pay(conn, "2026-05-01", 2500, "Food & Dining")
    credit = refunded(conn, "2026-05-03", 300)
    link(conn, paid, credit)
    grouped(conn, [dinner], credit)
    conn.commit()
    assert claims(year(client)) == {}


@THROUGH
def test_an_item_of_one_group_is_not_claimed_by_another(client, conn, acct, through):
    salary = pay(conn, "2026-05-03", 400, "Income", "Salary", dc="credit")
    own = rent(conn, "2026-05-04", 300, dc="credit")
    through(conn, [rent(conn, "2026-05-01", 500)], salary)
    through(conn, [pay(conn, "2026-05-01", 800, "Finances", "Insurance Premium")], own)
    conn.commit()
    result = year(client)
    assert claims(result) == {"rent": [own]}
    assert [i["id"] for i in groups(result)["salary"]["items"]] == [salary]


@THROUGH
def test_a_salary_reversal_claims_nothing_through_its_link(client, conn, acct, through):
    reversal = pay(conn, "2026-05-01", 500, "Income", "Salary")
    through(conn, [reversal], refunded(conn, "2026-05-03", 100))
    conn.commit()
    result = year(client)
    assert claims(result) == {"salary": [reversal]}
    assert groups(result)["salary"]["items"] == []


def test_a_link_made_from_the_credit_end(client, conn, acct):
    credit = refunded(conn, "2026-05-03", 100)
    paid = rent(conn, "2026-05-01", 500)
    assert credit < paid  # so the link stores the credit as txn_a
    link(conn, paid, credit)
    conn.commit()
    assert claims(year(client)) == {"rent": [credit]}


def test_a_credit_listed_elsewhere_does_not_use_a_payment_up(client, conn, acct):
    paid = rent(conn, "2026-05-01", 500)
    salary = pay(conn, "2026-05-02", 400, "Income", "Salary", dc="credit")
    refund = refunded(conn, "2026-05-03", 500)
    link(conn, paid, salary, "reimbursement")
    link(conn, paid, refund)
    conn.commit()
    assert claims(year(client)) == {"rent": [refund]}


@THROUGH
def test_a_payment_typed_as_paying_back_is_not_money_back(client, conn, acct, through):
    paid = rent(conn, "2026-05-01", 500)
    dinner = pay(conn, "2026-05-02", 300, "Food & Dining")
    if through is linked:
        link(conn, paid, dinner, "split")
    else:  # an expense group of rent alone, with a second rent payment typed as paying back
        dinner = rent(conn, "2026-05-02", 300)
        expense_group(conn, [(paid, None), (dinner, "split")])
    conn.commit()
    group = groups(year(client))["rent"]
    assert "came_back" not in group and group["total"] == (500 if through is linked else 800)


def test_only_the_member_typed_as_paying_back_is_claimed(client, conn, acct):
    paid = rent(conn, "2026-05-01", 500)
    refund, event = refunded(conn, "2026-05-03", 50), pay(conn, "2026-05-04", 60, "Income", "Freelance", dc="credit")
    expense_group(conn, [(paid, None), (refund, "refund"), (event, "event")])
    conn.commit()
    assert claims(year(client)) == {"rent": [refund]}


def test_no_transaction_is_in_two_groups_on_a_random_ledger(client, conn, acct):
    pick = random.Random(7)
    kinds = [("Housing", "Rent"), ("Finances", "Insurance Premium"), ("Education", "Tuition & Fees"),
             ("Income", "Salary"), ("Income", "Refund"), ("Food & Dining", None), ("Investments", None)]
    debits, credits = {}, {}
    for _ in range(300):
        dc = pick.choice(["debit", "credit"])
        amount = pick.randint(1, 100000) / 100
        txn = pay(conn, f"2026-{pick.randint(4, 12):02d}-{pick.randint(1, 28):02d}", amount, *pick.choice(kinds), dc=dc)
        (debits if dc == "debit" else credits)[txn] = amount
    pairs = set()
    for _ in range(60):
        pairs.add((pick.choice(list(debits)), pick.choice(list(credits))))
    for debit, credit in sorted(pairs):
        link(conn, debit, credit, pick.choice(["refund", "split", "reimbursement"]))
    for _ in range(40):
        expense_group(conn, [(pick.choice(list(debits)), None), (pick.choice(list(credits)), "refund")])
    conn.commit()
    result = year(client)
    listed = [i["id"] for g in result["evidence"] for i in g["items"] + g.get("came_back", {}).get("items", [])]
    assert claims(result) and len(listed) == len(set(listed))
    for group in result["evidence"]:
        check_group(client, result, group)


def test_the_same_subcategory_name_under_another_category(client, conn, acct):
    add_subcategory(conn, "cat_travel", "Rent")
    conn.commit()
    paid = rent(conn, "2026-05-01", 33)
    pay(conn, "2026-05-01", 22, "Travel", "Rent")
    assert [i["id"] for i in groups(year(client))["rent"]["items"]] == [paid]


def test_no_subcategory(client, conn, acct):
    pay(conn, "2026-05-01", 70, "Investments")
    assert groups(year(client))["investments"]["items"][0]["subcategory"] is None
    # One with none is filed as Other, as the Ledger does.
    pay(conn, "2026-05-02", 80, "Housing")
    rename_subcategory(conn, "cat_housing_rent", "Other")
    conn.commit()
    result = year(client)
    assert groups(result)["rent"]["total"] == 80 == get(
        client, "/api/transactions/summary", date_from=result["start"], date_to=result["end"],
        category="Housing", subcategory="Other")["money_out"]


def test_totals_are_rounded_to_the_paisa(client, conn, acct):
    rent(conn, "2026-05-01", 0.1)
    rent(conn, "2026-05-02", 0.2)
    for day, amount in (("2026-05-03", 0.1), ("2026-05-04", 0.2)):
        rent(conn, day, amount, dc="credit")
    group = groups(year(client))["rent"]
    assert group["total"] == 0.3 and group["came_back"]["total"] == 0.3


def test_the_count_takes_the_whole_of_the_last_day(client, conn, acct):
    rent(conn, "2027-03-31 23:59:00")
    assert year(client)["count"] == 1


# --- the CSV -----------------------------------------------------------------


def rows_of(client, key=FY):
    response = client.get(f"/api/years/{key}/evidence.csv")
    assert response.status_code == 200
    assert response.headers["content-type"] == "text/csv; charset=utf-8"
    assert response.headers["content-disposition"] == f"attachment; filename=evidence-{key}.csv"
    # A BOM, or Excel reads the account labels and payees as something else.
    assert response.content.startswith(b"\xef\xbb\xbf")
    return list(csv.reader(io.StringIO(response.content.decode("utf-8-sig"), newline="")))


HEADER = ["Group", "Date", "Payee", "Amount", "Direction", "Category", "Subcategory", "Reference", "Account",
          "Statement line", "Best guess"]


def test_the_csv_is_the_same_items(client, conn, acct):
    assert rows_of(client) == [HEADER]
    one_of_each(conn)
    rent(conn, "2026-05-01", 100, source="llm", confidence=0.1)
    result = year(client)
    rows = rows_of(client)[1:]
    assert [(r[0], r[1], float(r[3])) for r in rows] == [
        (g["label"], i["date"], i["amount"]) for g in result["evidence"] for i in g["items"]
    ]
    assert rows[0] == ["Rent", "2026-05-01", "X", "100.0", "Out", "Housing", "Rent", "", "Kotak", "X", "yes"]
    assert rows[1][-1] == "no"
    assert {(r[0], r[4]) for r in rows if r[0] in ("Rent", "Salary")} == {("Rent", "Out"), ("Salary", "In")}


def test_the_csv_has_what_came_back_with_its_direction(client, conn, acct):
    last_year = rent(conn, "2026-03-20", 700)
    across = pay(conn, "2026-04-05", 700, "Income", "Refund", dc="credit")
    deposit = rent(conn, "2026-05-01", 60000)
    linked = pay(conn, "2026-08-01", 55000, "Income", "Refund", dc="credit")
    both = rent(conn, "2026-09-01", 900, dc="credit")
    pay(conn, "2026-05-02", 90000, "Income", "Salary", dc="credit")
    pay(conn, "2026-05-03", 500, "Income", "Salary")
    link(conn, last_year, across)
    link(conn, deposit, linked)
    link(conn, deposit, both)
    conn.commit()
    assert [(r[0], r[1], r[3], r[4], r[6]) for r in rows_of(client)[1:]] == [
        ("Rent", "2026-04-05", "700.0", "In", "Refund"),
        ("Rent", "2026-05-01", "60000.0", "Out", "Rent"),
        ("Rent", "2026-08-01", "55000.0", "In", "Refund"),
        ("Rent", "2026-09-01", "900.0", "In", "Rent"),
        ("Salary", "2026-05-02", "90000.0", "In", "Salary"),
        ("Salary", "2026-05-03", "500.0", "Out", "Salary"),
    ]


def test_formula_cells_are_plain_text(client, conn, acct):
    conn.execute("UPDATE accounts SET name = '@acc'")
    rent(conn, "2026-05-01", raw="=HYPERLINK(1)", merchant="+SUM(1)",
         meta='{"ref": "-1234567"}')
    row = rows_of(client)[1]
    assert (row[2], row[7], row[8], row[9]) == ("'+SUM(1)", "'-1234567", "'@acc", "'=HYPERLINK(1)")


def test_nothing_is_written(demo):
    client, conn = demo
    before = list(conn.iterdump())
    for entry in get(client, "/api/years")["years"]:
        year(client, entry["key"])
        rows_of(client, entry["key"])
    assert list(conn.iterdump()) == before
