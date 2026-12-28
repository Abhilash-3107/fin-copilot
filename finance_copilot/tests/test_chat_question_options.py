"""What a question offers to pick from (chat/questions.py)."""
from __future__ import annotations

import sqlite3

import pytest

from finance_copilot.chat.questions import questions
from finance_copilot.db.connection import init_db
from finance_copilot.db.queries.categories import resolve_category_ids

PEER = ("Transfers", "Peer Transfer")
FOOD = ("Food & Dining", "Restaurants")
SHOP = ("Shopping", "Electronics")
FUEL = ("Transport", "Fuel")
RENT = ("Housing", "Rent")
GIFT = ("Gifts & Donations", "Charity")
DELIVERY = ("Food & Dining", "Food Delivery")


class Ledger:
    def __init__(self):
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        init_db(self.conn)
        self.conn.execute("INSERT INTO accounts (id, bank_name, account_ref, name) "
                          "VALUES ('a', 'kotak', 'XXXXXXXX0001', 'Mine')")
        self.conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id, printed_start, "
            "printed_end) VALUES ('s', 'kotak', '1', '2026-04', 'a', '2026-04-01', '2026-04-30')")
        self.n = 0

    def pay(self, payee: str, label=None, source="llm", confidence=0.04, way="debit", line=None) -> str:
        self.n += 1
        tid = f"t{self.n}"
        self.conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, "
            "counterparty_key) VALUES (?, 's', '2026-04-03', 100, ?, ?, ?)",
            (tid, way, line or f"UPI/{payee}/{self.n:012d}/UPI", None if line else payee.upper()))
        if label:
            category_id, subcategory_id = resolve_category_ids(self.conn, *label)
            self.conn.execute(
                "INSERT INTO annotations (id, transaction_id, category, subcategory, source, confidence, "
                "category_id, subcategory_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (f"ann{self.n}", tid, *label, source, confidence, category_id, subcategory_id))
        return tid

    def used(self, label, payees: int, *, times: int = 1, **how) -> None:
        for p in range(payees):
            for _ in range(times):
                self.pay(f"{label[1]} shop {'abcdefgh'[p]}", label, **{"source": "manual", "confidence": 1.0, **how})

    def options(self, payee: str, label=None, **how) -> list[tuple[str, str | None]]:
        (group,) = questions(self.conn, [self.pay(payee, label, **how)])["groups"]
        return [(o["category"], o["subcategory"]) for o in group["options"]]


@pytest.fixture
def ledger():
    return Ledger()


def _spread(ledger) -> None:
    for label, payees in ((FOOD, 5), (SHOP, 4), (FUEL, 3), (RENT, 2)):
        ledger.used(label, payees)


def test_filler_is_two_labels_ranked_by_how_many_payees_carry_them(ledger):
    ledger.used(RENT, 1, times=9)
    ledger.used(FOOD, 3)
    ledger.used(SHOP, 2, source="llm", confidence=0.7)  # settled, though not the person's own
    ledger.used(GIFT, 4, source="llm", confidence=0.69)  # not settled
    ledger.used(FUEL, 4, way="credit")  # the other direction
    assert ledger.options("Zorbo Stores") == [FOOD, SHOP]


def test_self_transfers_and_cash_are_not_filler(ledger):
    ledger.used(("Self Transfers", "Self Transfer"), 4)
    ledger.used(("Transfers", "Self Transfer"), 4)
    ledger.used(("Transfers", "ATM Withdrawal"), 4)
    ledger.used(FOOD, 1)
    assert ledger.options("Zorbo Stores") == [FOOD]


def test_the_payees_own_settled_labels_come_first_and_leave_no_filler(ledger):
    _spread(ledger)
    for label, times in ((GIFT, 1), (RENT, 2)):
        for _ in range(times):
            ledger.pay("Zorbo Stores", label, source="llm", confidence=0.8)  # settled, not verified
    ledger.pay("Zorbo Stores", SHOP, source="llm", confidence=0.69)  # not settled
    ledger.pay("Zorbo Stores", FUEL, source="llm", confidence=0.9, way="credit")  # the other direction
    assert ledger.options("Zorbo Stores") == [RENT, GIFT]


def test_the_merchant_catalogue_speaks_for_a_payee_and_takes_no_peer_transfer(ledger):
    _spread(ledger)
    assert ledger.options("Swiggy") == [DELIVERY]


def test_a_guess_of_the_catalogue_counts(ledger):
    _spread(ledger)
    assert ledger.options("RAZORPAY ZOMATO") == [FOOD]


def test_money_back_from_a_known_merchant_is_offered_as_a_refund(ledger):
    _spread(ledger)
    assert ledger.options("Swiggy", way="credit") == [("Income", "Refund")]


@pytest.mark.parametrize("payee", ["ZORAN PELLUR", "9876543210@ybl", "9876543210-2@ybl", "zorbo"])
def test_a_peer_transfer_is_last_for_one_not_known_to_be_a_person(ledger, payee):
    _spread(ledger)
    ledger.used(PEER, 6)  # ranked first, and no part of the filler
    assert ledger.options(payee) == [FOOD, SHOP, PEER]


def test_and_first_of_the_filler_for_a_person(ledger):
    _spread(ledger)
    assert ledger.options("Rahul Mehta") == [PEER, FOOD, SHOP]


def test_it_follows_what_speaks_for_the_payee(ledger):
    _spread(ledger)
    ledger.pay("Rahul Mehta", RENT, source="manual", confidence=1.0)
    assert ledger.options("Rahul Mehta") == [RENT, PEER]


@pytest.mark.parametrize("payee, line", [
    ("Zorbo Stores", None), ("Rahul Mehta", "POS 1234 RAHUL MEHTA"), ("x", "CHEQUE 000123")])
def test_no_peer_transfer_for_a_business_or_what_was_not_paid_by_upi(ledger, payee, line):
    _spread(ledger)
    assert ledger.options(payee, line=line) == [FOOD, SHOP]


def test_the_guess_may_say_peer_transfer_anywhere(ledger):
    ledger.used(FOOD, 2)
    assert ledger.options("Zorbo Stores", PEER) == [PEER]


def test_a_label_no_longer_in_the_categories_is_never_offered(ledger):
    gone = [("Old Name", None), ("Shopping", "Gone"), ("Food & Dining", "Removed")]
    ledger.pay("Zorbo Stores", gone[0], source="manual", confidence=1.0)  # the payee's own history
    ledger.used(gone[1], 3)  # filler
    ledger.used(FOOD, 1)
    assert ledger.options("Zorbo Stores", gone[2]) == [FOOD]  # and the guess
