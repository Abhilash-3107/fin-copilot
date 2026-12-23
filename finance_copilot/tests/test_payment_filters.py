"""TransactionFilter: every filter alone, in pairs and in random combinations.

What the SQL selects is compared with the same filter worked out in plain Python over the
ledger's rows, and the same filter is asked through the transactions API. A Ledger link
that claims to be complete must open exactly the filter's payments.
"""
from __future__ import annotations

import itertools
import json
import random
import sqlite3
import unicodedata
from datetime import date
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from finance_copilot.actions import ActionError, TransactionFilter, ledger_link
from finance_copilot.db.connection import init_db
from finance_copilot.db.queries.accounts import with_account
from finance_copilot.db.queries.annotations import list_review_queue
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.db.queries.payee import with_payee
from finance_copilot.db.queries.people import matched_transaction_ids
from finance_copilot.db.queries.transactions import list_transactions, summarize_transactions
from finance_copilot.demo_seed import seed


@pytest.fixture(scope="module")
def conn():
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    init_db(conn)
    seed(conn, date(2026, 11, 15))
    # What the sample lacks: names and notes the user wrote, tags stored the old way, a
    # category with a comma, and a person nothing can be matched to.
    ids = [r[0] for r in conn.execute("SELECT id FROM transactions ORDER BY id")]
    conn.execute("UPDATE transactions SET display_name = 'Swiggy for Mum' WHERE id = ?", (ids[3],))
    conn.execute("UPDATE transactions SET user_note = 'École fees' WHERE id = ?", (ids[5],))
    conn.execute("UPDATE annotations SET tags = 'food,Old Style' WHERE transaction_id = ?", (ids[7],))
    conn.execute("UPDATE annotations SET category = 'Gifts, given' WHERE transaction_id = ?", (ids[9],))
    conn.execute("INSERT INTO people (id, name) VALUES ('p_blank', 'No Match')")
    conn.execute(
        "INSERT INTO payee_names (counterparty_key, name) "
        "SELECT counterparty_key, 'Metro Card' FROM transactions WHERE raw_description LIKE '%BMRCL%' LIMIT 1"
    )
    conn.commit()
    yield conn
    conn.close()


@pytest.fixture(scope="module")
def accounts(conn):
    return {r["name"]: r["id"] for r in conn.execute("SELECT id, name FROM accounts")}


@pytest.fixture(scope="module")
def client(conn):
    from finance_copilot.api.deps import get_db
    from finance_copilot.main import app

    app.dependency_overrides[get_db] = lambda: conn
    yield TestClient(app)
    app.dependency_overrides.pop(get_db, None)


@pytest.fixture(scope="module")
def ledger(conn):
    """Every payment with what the filters read, none of it through a filter."""
    rows = with_account(conn, with_payee(conn, list_transactions(conn, include_annotation=True)))
    queued = {
        i["transaction_id"]: i for i in list_review_queue(conn, get_confidence_threshold(conn))
    }
    for r in rows:
        real = r["category"] and r["category"] != "Uncategorized" and not r["waiting_on_pair"]
        r["counts_as"] = r["category"] if real else "Uncategorized"
        r["sub"] = (None if r["waiting_on_pair"] else r["subcategory"]) or "Other"
        r["state"] = "unsorted" if not real else "guessed" if r["id"] in queued else "sorted"
        raw = r["tags"] or ""
        r["tag_list"] = json.loads(raw) if raw.startswith("[") else raw.split(",")
        r["upi_note"] = (json.loads(r["upi_meta"]) if r["upi_meta"] else {}).get("note")
    return rows


def low(value):
    return unicodedata.normalize("NFC", value or "").casefold()


# field: (value, what it means in Python, given a row and the connection)
CASES = {
    "month": ("period", {"month": "2026-10"}, lambda r, c: r["txn_date"][:7] == "2026-10"),
    "days": ("period", {"from": "2026-09-20", "to": "2026-10-05"}, lambda r, c: "2026-09-20" <= r["txn_date"] <= "2026-10-05"),
    "since": ("period", {"from": "2026-10-28"}, lambda r, c: r["txn_date"] >= "2026-10-28"),
    "until": ("period", {"to": "2026-09-01"}, lambda r, c: r["txn_date"] <= "2026-09-01"),
    "financial_year": ("period", {"financial_year": 2026}, lambda r, c: "2026-04-01" <= r["txn_date"] <= "2027-03-31"),
    "other_year": ("period", {"financial_year": 2024}, lambda r, c: False),
    "account": ("accounts", ["SBI savings"], lambda r, c: r["account_label"] == "SBI savings"),
    "accounts": ("accounts", ["SBI savings", "Kotak savings"], lambda r, c: True),
    "in": ("direction", "in", lambda r, c: r["debit_credit"] == "credit"),
    "out": ("direction", "out", lambda r, c: r["debit_credit"] == "debit"),
    "category": ("categories", ["food & dining"], lambda r, c: r["counts_as"] == "Food & Dining"),
    "categories": ("categories", ["Transport", "Uncategorized"], lambda r, c: r["counts_as"] in ("Transport", "Uncategorized")),
    "comma": ("categories", ["Gifts, given"], lambda r, c: r["counts_as"] == "Gifts, given"),
    "subcategory": ("subcategories", ["Food Delivery"], lambda r, c: r["sub"] == "Food Delivery"),
    "no_subcategory": ("subcategories", ["Other"], lambda r, c: r["sub"] == "Other"),
    "payee": ("payee", "SWIGGY", lambda r, c: any(
        "swiggy" in low(r[k]) for k in ("payee", "payee_all", "merchant", "counterparty_key"))),
    "payee_exact": ("payee", "groww", lambda r, c: any(
        "groww" in low(r[k]) for k in ("payee", "payee_all", "merchant", "counterparty_key"))),
    "renamed": ("payee", "metro card", lambda r, c: "metro card" in low(r["payee_all"])),
    "person": ("person", "demo_p04", lambda r, c: r["id"] in matched_transaction_ids(c, "amit.landlord@oksbi")),
    "person_blank": ("person", "p_blank", lambda r, c: False),
    "text": ("text", "ÉCOLE", lambda r, c: any("école" in low(r[k]) for k in ("user_note", "raw_description", "upi_note"))),
    "text_line": ("text", "nach/", lambda r, c: any("nach/" in low(r[k]) for k in ("user_note", "raw_description", "upi_note"))),
    "at_least": ("amount", {"min": 5000}, lambda r, c: r["amount"] >= 5000),
    "between": ("amount", {"min": 100, "max": 843}, lambda r, c: 100 <= r["amount"] <= 843),
    "sorted": ("state", "sorted", lambda r, c: r["state"] == "sorted"),
    "unsorted": ("state", "unsorted", lambda r, c: r["state"] == "unsorted"),
    "guessed": ("state", "guessed", lambda r, c: r["state"] == "guessed"),
    "tag": ("tags", ["Food"], lambda r, c: "food" in map(low, r["tag_list"])),
    "tags": ("tags", ["old style", "premium"], lambda r, c: {"old style", "premium"} & set(map(low, r["tag_list"]))),
}


def build(names, accounts) -> dict:
    out = {}
    for name in names:
        field, value, _ = CASES[name]
        out[field] = [accounts[a] for a in value] if field == "accounts" else value
    return out


def expected(names, ledger, conn) -> set[str]:
    return {r["id"] for r in ledger if all(CASES[n][2](r, conn) for n in names)}


def fits(names) -> bool:
    fields = [CASES[n][0] for n in names]
    return len(set(fields)) == len(fields)


def check(names, conn, client, ledger, accounts):
    wanted = TransactionFilter(**build(names, accounts))
    query = wanted.query(conn)
    want = expected(names, ledger, conn)
    assert {t["id"] for t in list_transactions(conn, **query)} == want

    rows = [r for r in ledger if r["id"] in want]
    totals = {
        "count": len(rows),
        "money_out": round(sum(r["amount"] for r in rows if r["debit_credit"] == "debit"), 2),
        "money_in": round(sum(r["amount"] for r in rows if r["debit_credit"] == "credit"), 2),
    }
    assert summarize_transactions(conn, **query) == totals

    # The link, read the way ui/src/pages/Transactions.jsx reads it.
    link, omitted = ledger_link(conn, wanted)
    params = parse_qs(urlsplit(link.removeprefix("#")).query)
    assert set(params) <= {"month", "account", "category", "person", "payee_key", "q"}
    if params["month"] == ["all"]:
        del params["month"]
    if "account" in params:
        params["account_id"] = params.pop("account")
    opened = {t["id"] for t in client.get("/api/transactions", params=params).json()}
    if not omitted:
        assert opened == want
    elif not {"payee", "text"} & set(omitted):
        assert opened >= want
    return want, omitted


@pytest.mark.parametrize("name", CASES)
def test_each_filter_alone(name, conn, client, ledger, accounts):
    want, _ = check([name], conn, client, ledger, accounts)
    if name not in ("other_year", "person_blank"):
        assert want, "the ledger has nothing for this case, so it proves nothing"
    if name not in ("accounts", "financial_year"):
        assert len(want) < len(ledger)


def test_every_pair_of_filters(conn, client, ledger, accounts):
    pairs = [p for p in itertools.combinations(CASES, 2) if fits(p)]
    assert len(pairs) > 300
    found = [len(check(p, conn, client, ledger, accounts)[0]) for p in pairs]
    assert sum(1 for n in found if n) > 100


def test_larger_combinations(conn, client, ledger, accounts):
    rng = random.Random(7)
    done = 0
    while done < 150:
        names = rng.sample(list(CASES), rng.randint(3, 6))
        if fits(names):
            check(names, conn, client, ledger, accounts)
            done += 1


def test_no_filter_is_the_whole_ledger(conn, ledger):
    for empty in (TransactionFilter(), TransactionFilter(accounts=[], categories=None, tags=[])):
        assert len(list_transactions(conn, **empty.query(conn))) == len(ledger)


def test_the_states_split_the_ledger(conn, ledger):
    parts = [summarize_transactions(conn, state=s)["count"] for s in ("sorted", "unsorted", "guessed")]
    assert all(parts) and sum(parts) == len(ledger)


class TestLinks:
    def link(self, conn, **fields):
        return ledger_link(conn, TransactionFilter(**fields))

    def test_a_payee_opens_by_its_keys(self, conn):
        assert self.link(conn, payee="groww", period={"month": "2026-10"}) == (
            "#/transactions?month=2026-10&payee_key=GROWW", [],
        )

    def test_a_payee_found_by_one_payments_own_name_falls_back_to_search(self, conn):
        link, omitted = self.link(conn, payee="Swiggy for Mum")
        assert link == "#/transactions?month=all&q=Swiggy+for+Mum"
        assert omitted == ["payee"]

    def test_days_that_are_a_month_open_as_the_month(self, conn):
        assert self.link(conn, period={"from": "2026-10-01", "to": "2026-10-31"}) == ("#/transactions?month=2026-10", [])

    def test_unsorted_opens_as_uncategorized(self, conn):
        assert self.link(conn, state="unsorted") == ("#/transactions?month=all&category=Uncategorized", [])

    def test_what_the_ledger_cannot_open_is_named(self, conn, accounts):
        _, omitted = self.link(
            conn, period={"financial_year": 2026}, accounts=list(accounts.values()), direction="out",
            categories=["Gifts, given"], subcategories=["Other"], person="p_blank", text="x",
            amount={"min": 1}, state="sorted", tags=["food"],
        )
        assert sorted(omitted) == [
            "accounts", "amount", "categories", "direction", "period", "person", "state", "subcategories", "tags", "text",
        ]


class TestRefusals:
    @pytest.mark.parametrize("fields", [
        {"period": {}},
        {"period": {"month": "2026-10", "from": "2026-10-01"}},
        {"period": {"month": "2026-13"}},
        {"period": {"from": "2026-10-02", "to": "2026-10-01"}},
        {"amount": {"min": 10, "max": 5}},
        {"amount": {"min": -1}},
        {"payee": "  "},
        {"category": "Transport"},  # misspelt: the field is categories
        {"direction": "debit"},
    ])
    def test_a_filter_that_makes_no_sense(self, fields):
        with pytest.raises(ValidationError):
            TransactionFilter(**fields)

    @pytest.mark.parametrize("fields", [
        {"accounts": ["acc_gone"]}, {"person": "nobody"}, {"categories": ["Fod"]}, {"subcategories": ["Nope"]},
    ])
    def test_a_name_the_ledger_does_not_have_is_not_an_empty_answer(self, conn, fields):
        with pytest.raises(ActionError) as e:
            TransactionFilter(**fields).query(conn)
        assert e.value.code == "not_found"


class TestTransactionsApi:
    """The new parameters, on the list and on its summary."""

    @pytest.mark.parametrize("params, case", [
        ({"date_from": "2026-09-20", "date_to": "2026-10-05"}, "days"),
        ({"date_from": "2026-10-28"}, "since"),
        ({"direction": "in"}, "in"),
        ({"direction": "out"}, "out"),
        ({"state": "sorted"}, "sorted"),
        ({"state": "unsorted"}, "unsorted"),
        ({"state": "guessed"}, "guessed"),
        ({"subcategory": "food delivery"}, "subcategory"),
        ({"payee": "swiggy"}, "payee"),
        ({"text": "école"}, "text"),
        ({"tag": ["old style", "premium"]}, "tags"),
    ])
    def test_new_parameters(self, client, conn, ledger, params, case):
        want = expected([case], ledger, conn)
        assert want
        assert {t["id"] for t in client.get("/api/transactions", params=params).json()} == want
        assert client.get("/api/transactions/summary", params=params).json()["count"] == len(want)

    def test_several_accounts(self, client, conn, ledger, accounts):
        both = client.get("/api/transactions/summary", params={"account_id": list(accounts.values())}).json()
        each = [client.get("/api/transactions/summary", params={"account_id": a}).json()["count"] for a in accounts.values()]
        assert all(each) and both["count"] == sum(each) == len(ledger)

    def test_they_combine_with_the_ledgers_own(self, client, conn, ledger):
        params = {"month": "2026-10", "category": "Food & Dining", "direction": "out", "date_from": "2026-10-10"}
        want = {r["id"] for r in ledger if r["counts_as"] == "Food & Dining" and r["debit_credit"] == "debit"
                and "2026-10-10" <= r["txn_date"] <= "2026-10-31"}
        assert want and {t["id"] for t in client.get("/api/transactions", params=params).json()} == want

    def test_an_empty_parameter_is_no_filter(self, client, ledger):
        for query in ("tag=", "payee=", "text=%20", "subcategory=", "account_id="):
            assert client.get(f"/api/transactions/summary?{query}").json()["count"] == len(ledger), query

    @pytest.mark.parametrize("query, status", [
        ("account_id=gone", 404), ("state=lost", 422), ("direction=debit", 422), ("date_from=soon", 422),
        ("date_from=2026-10-02&date_to=2026-10-01", 422), ("subcategory=Nope", 422),
    ])
    def test_what_is_refused(self, client, query, status):
        r = client.get(f"/api/transactions?{query}")
        assert r.status_code == status and r.json()["detail"]
