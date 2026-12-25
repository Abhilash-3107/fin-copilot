"""A month written as a name, the accounts' total, and ids put inside a filter."""
from __future__ import annotations

import sqlite3

import pytest
from agent_helpers import ask

from finance_copilot.actions import ActionError
from finance_copilot.chat.fixture import fixture_ledger

# The ledger runs from January to April 2026.
WAYS = ["February", "february", "Feb", "feb.", "Feb 2026", "February 2026"]
READS = [
    ("get_overview", lambda m: {"period": {"month": m}}),
    ("search_payments", lambda m: {"filter": {"period": {"month": m}}}),
    ("summarise_payments", lambda m: {"filter": {"period": {"month": m}}, "group_by": "category"}),
    ("list_recurring", lambda m: {"month": m}),
    ("get_month_status", lambda m: {"month": m}),
]


@pytest.fixture
def conn(monkeypatch) -> sqlite3.Connection:
    monkeypatch.setenv("FC_TODAY", "2026-05-05")
    return fixture_ledger()


def _month_read(facts: dict) -> str:
    return facts["month"] if facts.get("month") else facts["period"]["from"][:7]


@pytest.mark.parametrize("written", WAYS)
@pytest.mark.parametrize("name,arguments", READS)
def test_a_month_by_name_is_read_and_the_answer_says_which(conn, name, arguments, written):
    assert _month_read(ask(conn, name, arguments(written))["facts"]) == "2026-02"


def test_it_is_the_latest_such_month_that_has_come(conn, monkeypatch):
    conn.execute("UPDATE transactions SET txn_date = '2025-02-10' WHERE id = "
                 "(SELECT id FROM transactions WHERE txn_date LIKE '2026-01-%' LIMIT 1)")
    monkeypatch.setenv("FC_TODAY", "2026-01-31")  # February 2026 is still to come
    assert _month_read(ask(conn, "get_month_status", {"month": "February"})["facts"]) == "2025-02"


def test_a_month_with_no_data_is_not_guessed(conn):
    with pytest.raises(ActionError, match="no transactions in any July.*2026-01 to 2026-04"):
        ask(conn, "get_overview", {"period": {"month": "July"}})


@pytest.mark.parametrize("written", ["last month", "2026-13", "Februar y", ""])
def test_a_month_that_cannot_be_read_is_refused_with_an_example(conn, written):
    with pytest.raises(ActionError, match="YYYY-MM, for example 2026-04"):
        ask(conn, "list_recurring", {"month": written})


def test_a_filter_sent_as_json_text_is_read_too(conn):
    found = ask(conn, "search_payments", {"filter": '{"period": {"month": "March"}}'})
    assert _month_read(found["facts"]) == "2026-03"


@pytest.mark.parametrize("name", ["set_category", "search_payments"])
def test_ids_inside_a_filter_are_told_to_go_outside_it(conn, name):
    with pytest.raises(ActionError, match='"transaction_ids" goes outside "filter"'):
        ask(conn, name, {"filter": {"transaction_ids": ["t1"]}, "category": "Travel"})


def test_the_accounts_have_a_total_with_the_oldest_date(conn):
    found = ask(conn, "list_accounts")
    facts = found["facts"]
    assert facts["total_balance"] == sum(r["balance"] for r in found["rows"])
    assert facts["total_balance_as_of"] == min(r["balance_as_of"] for r in found["rows"])
    assert facts["without_balance"] == []


def test_no_total_when_an_account_has_no_balance(conn):
    conn.execute("UPDATE transactions SET running_balance = NULL WHERE statement_id IN "
                 "(SELECT s.id FROM statements s JOIN accounts a ON a.id = s.account_id WHERE a.bank_name = "
                 "(SELECT bank_name FROM accounts ORDER BY id LIMIT 1))")
    conn.execute("UPDATE statements SET closing_balance = NULL")
    found = ask(conn, "list_accounts")
    missing = [r["name"] for r in found["rows"] if r["balance"] is None]
    assert missing
    assert found["facts"]["total_balance"] is None and found["facts"]["total_balance_as_of"] is None
    assert found["facts"]["without_balance"] == missing


@pytest.mark.parametrize("written", ["2026 Feb", "Feb-2026", "February, 2026", "2026-February"])
def test_the_year_may_come_first_or_after_a_hyphen(conn, written):
    found = ask(conn, "list_recurring", {"month": written})
    assert found["facts"]["month"] == "2026-02"
