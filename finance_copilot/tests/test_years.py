"""The year (GET /api/years): the month's definitions over twelve months, and the
evidence totals, each line of which is a payment on a statement."""
from __future__ import annotations

import csv
import io

import pytest
from fastapi.testclient import TestClient
from test_insights_accounts import add_account, add_statement, seed

from finance_copilot.clock import today
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.db.queries.categories import (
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
    if group["direction"] == "debit":
        returned = group.get("came_back", {"total": 0, "count": 0})
        assert cents(returned["total"]) == cents(summary[back])
        assert summary["count"] == group["count"] + returned["count"]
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


def test_money_that_came_back_is_said_not_subtracted(client, conn, acct):
    rent(conn, "2026-05-01", 20000)
    rent(conn, "2026-06-01", 5000, dc="credit")
    pay(conn, "2026-07-01", 3000, "Investments", "Mutual Fund SIP", dc="credit")
    result = year(client)
    found = groups(result)
    assert found["rent"]["total"] == 20000 and found["rent"]["count"] == 1
    assert found["rent"]["came_back"] == {"total": 5000.0, "count": 1}
    # Only money back in the year (a fee refunded after April): said, with nothing paid.
    assert found["investments"] | {} == {
        "key": "investments", "label": "Investments", "direction": "debit", "total": 0.0, "count": 0,
        "guesses": 0, "items": [], "came_back": {"total": 3000.0, "count": 1},
    }


def test_a_debit_among_salary_is_not_money_that_came_back(client, conn, acct):
    pay(conn, "2026-05-01", 500, "Income", "Salary", dc="debit")
    assert year(client)["evidence"] == []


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


def test_a_transfer_question_is_in_no_group(client, conn, acct):
    other = add_account(conn, "b", "sbi", name="SBI")
    add_statement(conn, "o", other, "2026-05-01", "2026-05-31")
    pay(conn, "2026-05-01", 9000, "Transfers", "Peer Transfer", source="llm", confidence=0.9)
    pay(conn, "2026-05-01", 9000, dc="credit", statement="o")
    held = year(client)
    assert held["evidence"] == []
    assert held["unexplained"]["total"] == 9000


# --- the CSV -----------------------------------------------------------------


def rows_of(client, key=FY):
    response = client.get(f"/api/years/{key}/evidence.csv")
    assert response.status_code == 200
    assert response.headers["content-type"] == "text/csv; charset=utf-8"
    assert response.headers["content-disposition"] == f"attachment; filename=evidence-{key}.csv"
    assert not response.content.startswith(b"\xef\xbb\xbf")
    return list(csv.reader(io.StringIO(response.content.decode("utf-8"), newline="")))


HEADER = ["Group", "Date", "Payee", "Amount", "Category", "Subcategory", "Reference", "Account",
          "Statement line", "Checked"]


def test_the_csv_is_the_same_items(client, conn, acct):
    assert rows_of(client) == [HEADER]
    one_of_each(conn)
    rent(conn, "2026-05-01", 100, source="llm", confidence=0.1)
    result = year(client)
    rows = rows_of(client)[1:]
    assert [(r[0], r[1], float(r[3])) for r in rows] == [
        (g["label"], i["date"], i["amount"]) for g in result["evidence"] for i in g["items"]
    ]
    assert rows[0] == ["Rent", "2026-05-01", "X", "100.0", "Housing", "Rent", "", "Kotak", "X", "no"]
    assert rows[1][-1] == "yes"


def test_formula_cells_are_plain_text(client, conn, acct):
    conn.execute("UPDATE accounts SET name = '@acc'")
    rent(conn, "2026-05-01", raw="=HYPERLINK(1)", merchant="+SUM(1)",
         meta='{"ref": "-1234567"}')
    row = rows_of(client)[1]
    assert (row[2], row[6], row[7], row[8]) == ("'+SUM(1)", "'-1234567", "'@acc", "'=HYPERLINK(1)")


def test_nothing_is_written(demo):
    client, conn = demo
    before = list(conn.iterdump())
    for entry in get(client, "/api/years")["years"]:
        year(client, entry["key"])
        rows_of(client, entry["key"])
    assert list(conn.iterdump()) == before
