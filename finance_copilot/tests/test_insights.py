"""Insights aggregation tests: verdict math, offset netting, recurrence,
people ledger, merchant canonicalization, and the API route."""
from __future__ import annotations

import sqlite3

import pytest
import ulid
from fastapi.testclient import TestClient

from finance_copilot.db.connection import init_db
from finance_copilot.db.queries.accounts import resolve_account
from finance_copilot.db.queries.annotations import insert_annotation
from finance_copilot.db.queries.insights import (
    _merge_merchant_keys,
    _prev_month,
    summarize_insights,
)
from finance_copilot.models.annotation import Annotation


def add_statement(conn, stmt_id, bank, ref=None, month="2026-01"):
    """A statement in the account ingest would give it."""
    account_id, _ = resolve_account(conn, bank, ref)
    conn.execute(
        "INSERT INTO statements (id, bank_name, account_ref, parser_version, statement_month, account_id) "
        "VALUES (?, ?, ?, '1', ?, ?)",
        (stmt_id, bank, ref, month, account_id),
    )


@pytest.fixture
def conn():
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    init_db(conn)
    add_statement(conn, "s1", "test")
    yield conn
    conn.close()


def seed_txn(conn, date, amount, dc, desc="X", category=None, subcategory=None,
             merchant=None, counterparty=None, balance=None):
    txn_id = str(ulid.ULID())
    conn.execute(
        """INSERT INTO transactions
           (id, statement_id, txn_date, amount, debit_credit, raw_description, running_balance, counterparty_key)
           VALUES (?, 's1', ?, ?, ?, ?, ?, ?)""",
        (txn_id, date, amount, dc, desc, balance, counterparty),
    )
    if category:
        insert_annotation(conn, Annotation(
            id=str(ulid.ULID()), transaction_id=txn_id, category=category,
            subcategory=subcategory, merchant=merchant, tags="", confidence=0.9,
            source="manual",
        ))
    return txn_id


def what_changed(s):
    """The categories that moved against the comparison, biggest first: read off each category's delta."""
    moved = [
        {"category": c["category"], "delta": c["delta"], "current": c["net"], "previous": c["prev_net"]}
        for c in s["categories"]
        if c["delta"] is not None and c["category"] != "Uncategorized" and abs(c["delta"]) >= 1
    ]
    return sorted(moved, key=lambda d: -abs(d["delta"]))[:3]


class TestVerdict:
    def test_in_counts_every_credit_except_self_and_opening(self, conn):
        seed_txn(conn, "2026-01-31", 50000, "credit", category="Income", subcategory="Salary")
        seed_txn(conn, "2026-01-01", 20000, "credit", category="Income", subcategory="Opening Balance")
        seed_txn(conn, "2026-01-10", 500, "credit", category="Income", subcategory="Refund")
        seed_txn(conn, "2026-01-12", 4000, "credit", category="Transfers")
        seed_txn(conn, "2026-01-15", 9000, "credit", category="Self Transfers")
        s = summarize_insights(conn, "2026-01")
        assert s["verdict"]["money_in"] == 54500
        assert s["verdict"]["earned"] == 50000  # true income only
        assert s["verdict"]["other_in"] == 4500  # refund + friend's payback

    def test_unsorted_credit_is_not_called_a_refund_or_payback(self, conn):
        seed_txn(conn, "2026-01-31", 50000, "credit", category="Income", subcategory="Salary")
        seed_txn(conn, "2026-01-12", 7000, "credit")  # no label at all
        seed_txn(conn, "2026-01-13", 300, "credit", category="Uncategorized")
        v = summarize_insights(conn, "2026-01")["verdict"]
        assert v["money_in"] == 57300
        assert v["unsorted_in"] == 7300
        assert v["other_in"] == 0

    def test_sorted_refund_stays_in_other_in_and_not_in_unsorted_in(self, conn):
        seed_txn(conn, "2026-01-31", 50000, "credit", category="Income", subcategory="Salary")
        seed_txn(conn, "2026-01-10", 500, "credit", category="Income", subcategory="Refund")
        seed_txn(conn, "2026-01-12", 4000, "credit", category="Transfers")
        v = summarize_insights(conn, "2026-01")["verdict"]
        assert v["unsorted_in"] == 0
        assert v["other_in"] == 4500

    def test_refund_and_unsorted_credit_are_told_apart(self, conn):
        seed_txn(conn, "2026-01-31", 50000, "credit", category="Income", subcategory="Salary")
        seed_txn(conn, "2026-01-10", 500, "credit", category="Income", subcategory="Refund")
        seed_txn(conn, "2026-01-12", 7000, "credit")
        v = summarize_insights(conn, "2026-01")["verdict"]
        assert v["money_in"] == 57500
        assert v["other_in"] == 500
        assert v["unsorted_in"] == 7000
        assert v["money_in"] == v["earned"] + v["other_in"] + v["unsorted_in"]

    def test_unsorted_in_follows_the_account_filter_and_the_comparison(self, conn):
        add_statement(conn, "s2", "other", month="2026-01")
        seed_txn(conn, "2026-01-12", 7000, "credit")
        # The second account: a whole December, January and the start of February, so
        # January is a complete month with a comparison.
        for n, (day, amount, dc) in enumerate([
            ("2025-12-01", 400, "credit"), ("2025-12-31", 10, "debit"), ("2026-01-01", 10, "debit"),
            ("2026-01-20", 900, "credit"), ("2026-01-31", 10, "debit"), ("2026-02-02", 10, "debit"),
        ]):
            conn.execute(
                "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                "VALUES (?, 's2', ?, ?, ?, 'Y')", (f"x{n}", day, amount, dc),
            )
        account_2 = conn.execute("SELECT account_id FROM statements WHERE id = 's2'").fetchone()[0]
        assert summarize_insights(conn, "2026-01")["verdict"]["unsorted_in"] == 7900
        v = summarize_insights(conn, "2026-01", account_id=account_2)["verdict"]
        assert v["unsorted_in"] == 900 and v["other_in"] == 0
        assert v["prev"] is not None
        assert v["prev"]["unsorted_in"] == 400 and v["prev"]["other_in"] == 0

    def test_out_counts_transfers_but_not_self_or_investments(self, conn):
        seed_txn(conn, "2026-01-05", 1000, "debit", category="Food & Dining")
        seed_txn(conn, "2026-01-06", 30000, "debit", category="Investments")
        seed_txn(conn, "2026-01-07", 5000, "debit", category="Transfers")
        seed_txn(conn, "2026-01-08", 9000, "debit", category="Self Transfers")
        s = summarize_insights(conn, "2026-01")
        assert s["verdict"]["money_out"] == 6000
        assert s["verdict"]["invested"] == 30000

    def test_unannotated_debit_counts_as_out(self, conn):
        seed_txn(conn, "2026-01-05", 750, "debit")
        s = summarize_insights(conn, "2026-01")
        assert s["verdict"]["money_out"] == 750
        assert s["unexplained"] == {"count": 1, "total": 750}

    def test_kept_and_rate(self, conn):
        seed_txn(conn, "2026-01-31", 40000, "credit", category="Income", subcategory="Salary")
        seed_txn(conn, "2026-01-05", 10000, "debit", category="Shopping")
        s = summarize_insights(conn, "2026-01")
        assert s["verdict"]["kept"] == 30000
        assert s["verdict"]["kept_rate"] == 0.75

    def test_identity_holds_with_unmatched_paybacks(self, conn):
        # The failure mode the cash view exists for: money fronted for friends
        # whose paybacks are never linked, grouped or labeled as refunds.
        seed_txn(conn, "2026-01-31", 40000, "credit", category="Income", subcategory="Salary")
        seed_txn(conn, "2026-01-05", 45000, "debit", category="Shopping")
        seed_txn(conn, "2026-01-06", 10000, "debit", category="Investments")
        for _ in range(3):
            seed_txn(conn, "2026-01-10", 10000, "credit", category="Transfers")
        v = summarize_insights(conn, "2026-01")["verdict"]
        assert v["money_in"] == 70000
        assert v["money_out"] == 45000
        assert v["kept"] == 15000
        assert v["money_in"] == v["money_out"] + v["invested"] + v["kept"]


class TestOffsets:
    def test_group_split_credits_net_the_category(self, conn):
        # A 10k concert charge; two friends pay back 4k each in the same group.
        debit = seed_txn(conn, "2026-01-10", 10000, "debit", category="Entertainment")
        c1 = seed_txn(conn, "2026-01-10", 4000, "credit", category="Transfers")
        c2 = seed_txn(conn, "2026-01-11", 4000, "credit", category="Transfers")
        conn.execute("INSERT INTO transaction_groups (id, name) VALUES ('g1', 'concert')")
        for txn, ttype in ((debit, "split"), (c1, "split"), (c2, "split")):
            conn.execute(
                "INSERT INTO transaction_group_members (group_id, transaction_id, txn_type) VALUES ('g1', ?, ?)",
                (txn, ttype),
            )
        s = summarize_insights(conn, "2026-01")
        ent = next(c for c in s["categories"] if c["category"] == "Entertainment")
        assert ent["gross"] == 10000
        assert ent["net"] == 2000

    def test_linked_refund_nets_in_credit_month(self, conn):
        debit = seed_txn(conn, "2026-01-10", 3000, "debit", category="Shopping")
        credit = seed_txn(conn, "2026-02-05", 3000, "credit", category="Income", subcategory="Refund")
        a, b = sorted([debit, credit])
        conn.execute(
            "INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('l1', ?, ?, 'refund')",
            (a, b),
        )
        jan = summarize_insights(conn, "2026-01")
        feb = summarize_insights(conn, "2026-02")
        shopping_jan = next(c for c in jan["categories"] if c["category"] == "Shopping")
        assert shopping_jan["net"] == 3000
        shopping_feb = next(c for c in feb["categories"] if c["category"] == "Shopping")
        assert shopping_feb["net"] == -3000

    def test_unlinked_refund_attributed_by_counterparty(self, conn):
        seed_txn(conn, "2026-01-10", 800, "debit", category="Health", counterparty="MEDKART")
        seed_txn(conn, "2026-01-18", 800, "credit", category="Income",
                 subcategory="Refund", counterparty="MEDKART")
        s = summarize_insights(conn, "2026-01")
        health = next(c for c in s["categories"] if c["category"] == "Health")
        assert health["net"] == 0
        assert s["verdict"]["earned"] == 0

    def test_unlinked_refund_without_counterparty_nets_nothing(self, conn):
        seed_txn(conn, "2026-01-10", 2000, "debit", category="Shopping")
        seed_txn(conn, "2026-01-20", 500, "credit", category="Income", subcategory="Refund")
        s = summarize_insights(conn, "2026-01")
        shopping = next(c for c in s["categories"] if c["category"] == "Shopping")
        assert shopping["net"] == 2000  # no category attribution possible
        assert s["verdict"]["earned"] == 0  # not income either
        assert s["verdict"]["money_in"] == 500  # the cash view still sees it

    def test_spend_categorized_credit_nets_its_category(self, conn):
        # A friend's payback the annotator labeled with the spend category
        # nets that category without any link or group.
        seed_txn(conn, "2026-01-10", 5000, "debit", category="Entertainment")
        seed_txn(conn, "2026-01-11", 1200, "credit", category="Entertainment")
        s = summarize_insights(conn, "2026-01")
        ent = next(c for c in s["categories"] if c["category"] == "Entertainment")
        assert ent["net"] == 3800
        assert s["verdict"]["earned"] == 0

    def test_unlinked_refund_amount_matched_to_debit(self, conn):
        # Refund arrives from a different counterparty (card refunds often
        # do) but exactly matches a recent charge - attribute by amount.
        seed_txn(conn, "2026-01-10", 4487, "debit", category="Entertainment",
                 counterparty="ETERNAL LIMITED")
        seed_txn(conn, "2026-02-05", 4487, "credit", category="Income",
                 subcategory="Refund", counterparty="WASTELAND ENTERTAINMENT")
        feb = summarize_insights(conn, "2026-02")
        ent = next(c for c in feb["categories"] if c["category"] == "Entertainment")
        assert ent["net"] == -4487

    def test_offsets_per_debit_capped_across_group_and_refund(self, conn):
        # Cancelled concert: friends' shares net the charge in the group,
        # then the full refund arrives. Only the user's own share may net
        # again - the debit is never offset beyond its amount.
        debit = seed_txn(conn, "2026-01-10", 10000, "debit", category="Entertainment")
        c1 = seed_txn(conn, "2026-01-10", 4000, "credit", category="Transfers")
        c2 = seed_txn(conn, "2026-01-11", 4000, "credit", category="Transfers")
        conn.execute("INSERT INTO transaction_groups (id, name) VALUES ('g1', 'concert')")
        for txn, ttype in ((debit, "split"), (c1, "split"), (c2, "split")):
            conn.execute(
                "INSERT INTO transaction_group_members (group_id, transaction_id, txn_type) VALUES ('g1', ?, ?)",
                (txn, ttype),
            )
        seed_txn(conn, "2026-02-05", 10000, "credit", category="Income", subcategory="Refund")
        jan = summarize_insights(conn, "2026-01")
        feb = summarize_insights(conn, "2026-02")
        ent_jan = next(c for c in jan["categories"] if c["category"] == "Entertainment")
        assert ent_jan["net"] == 2000  # own share after friends paid
        ent_feb = next(c for c in feb["categories"] if c["category"] == "Entertainment")
        assert ent_feb["net"] == -2000  # refund nets only that share
        assert ent_feb["offsets"] == 2000

    def test_group_credit_beyond_capacity_nets_nothing(self, conn):
        # Friends overpaying (or a data mistake) must not push spend negative.
        debit = seed_txn(conn, "2026-01-10", 3000, "debit", category="Food & Dining")
        credit = seed_txn(conn, "2026-01-11", 5000, "credit", category="Transfers")
        conn.execute("INSERT INTO transaction_groups (id, name) VALUES ('g1', 'dinner')")
        for txn, ttype in ((debit, "split"), (credit, "split")):
            conn.execute(
                "INSERT INTO transaction_group_members (group_id, transaction_id, txn_type) VALUES ('g1', ?, ?)",
                (txn, ttype),
            )
        s = summarize_insights(conn, "2026-01")
        food = next(c for c in s["categories"] if c["category"] == "Food & Dining")
        assert food["net"] == 0
        assert s["verdict"]["money_in"] == 5000  # the overpay is still cash in


class TestRecurring:
    def test_monthly_same_amount_detected(self, conn):
        for m in ("01", "02", "03"):
            seed_txn(conn, f"2026-{m}-02", 8000, "debit", category="Investments",
                     merchant="INDmoney", counterparty="INDMONEY")
        s = summarize_insights(conn, "2026-03")
        assert len(s["recurring"]) == 1
        item = s["recurring"][0]
        assert item["name"] == "INDmoney"
        assert item["cadence"] == "monthly"
        assert item["active"] is True

    def test_two_month_subscription_detected_but_not_food(self, conn):
        for m in ("02", "03"):
            seed_txn(conn, f"2026-{m}-15", 299, "debit", category="Subscriptions",
                     merchant="Hotstar", counterparty="HOTSTAR")
            seed_txn(conn, f"2026-{m}-16", 450, "debit", category="Food & Dining",
                     merchant="Zomato", counterparty="ZOMATO")
        s = summarize_insights(conn, "2026-03")
        assert [i["name"] for i in s["recurring"]] == ["Hotstar"]

    def test_high_frequency_fixed_price_excluded(self, conn):
        # A 50-rupee canteen coffee bought 8 times across 3 months is habit,
        # not commitment.
        for m, days in (("01", (3, 9, 20)), ("02", (4, 11, 25)), ("03", (2, 14))):
            for d in days:
                seed_txn(conn, f"2026-{m}-{d:02d}", 50, "debit", category="Food & Dining",
                         merchant="Canteen", counterparty="CANTEEN")
        s = summarize_insights(conn, "2026-03")
        assert s["recurring"] == []

    def test_lapsed_charge_reported_inactive(self, conn):
        for m in ("01", "02"):
            seed_txn(conn, f"2026-{m}-20", 499, "debit", category="Subscriptions",
                     merchant="LinkedIn", counterparty="LINKEDIN")
        seed_txn(conn, "2026-05-30", 100, "debit", category="Food & Dining")
        s = summarize_insights(conn, "2026-05")
        assert s["recurring"][0]["active"] is False


class TestMerchants:
    def test_prefix_merge(self):
        merged = _merge_merchant_keys(["ZOMATO", "ZOMATO LIMITED", "ZEPTO", "ZEPTO MARKETPLA", "UPI ABC"])
        assert merged["ZOMATO LIMITED"] == "ZOMATO"
        assert merged["ZEPTO MARKETPLA"] == "ZEPTO"
        assert merged["UPI ABC"] == "UPI ABC"

    def test_short_prefixes_never_merge(self):
        merged = _merge_merchant_keys(["UBER", "UBER EATS"])
        assert merged["UBER EATS"] == "UBER EATS"

    def test_month_merchants_with_count_and_avg(self, conn):
        for d, amt in ((5, 400), (12, 500), (20, 600)):
            seed_txn(conn, f"2026-01-{d:02d}", amt, "debit", category="Food & Dining",
                     merchant="Zomato", counterparty="ZOMATO")
        s = summarize_insights(conn, "2026-01")
        assert s["merchants"] == [{"name": "Zomato", "keys": ["ZOMATO"], "total": 1500, "count": 3, "avg": 500}]

    def test_ten_payees_are_listed_largest_first(self, conn):
        for n in range(12):
            seed_txn(conn, f"2026-01-{n + 1:02d}", 100 + n, "debit", category="Shopping",
                     merchant=f"Shop{n:02d}", counterparty=f"SHOPKEY{n:02d}")
        rows = summarize_insights(conn, "2026-01")["merchants"]
        assert len(rows) == 10
        assert [r["total"] for r in rows] == sorted((r["total"] for r in rows), reverse=True)

    def test_money_in_and_transfers_are_not_payees(self, conn):
        seed_txn(conn, "2026-01-05", 900, "credit", category="Income", merchant="Employer", counterparty="EMPLOYER")
        seed_txn(conn, "2026-01-06", 300, "debit", category="Transfers", merchant="Friend", counterparty="FRIENDKEY")
        assert summarize_insights(conn, "2026-01")["merchants"] == []


class TestShape:
    def test_empty_db(self, conn):
        assert summarize_insights(conn) == {"months": [], "month": None}

    def test_prev_month_rollover(self):
        assert _prev_month("2026-01") == "2025-12"
        assert _prev_month("2026-07") == "2026-06"

    def test_subcategory_variants_are_snapped_when_written(self, conn):
        # 'Restaurant' is normalized to the 'Restaurants' sibling on write
        # (db/queries/taxonomy.canonical_subcategory), so insights need no alias table.
        seed_txn(conn, "2026-01-05", 100, "debit", category="Food & Dining", subcategory="Restaurant")
        seed_txn(conn, "2026-01-06", 200, "debit", category="Food & Dining", subcategory="Restaurants")
        s = summarize_insights(conn, "2026-01")
        food = next(c for c in s["categories"] if c["category"] == "Food & Dining")
        assert food["subcategories"] == [{"name": "Restaurants", "total": 300, "count": 2}]


class TestOffsetsMemo:
    """The offset memo is keyed on a ledger fingerprint. A file-backed DB (unlike
    :memory:) is cacheable, so verify the memo both caches and invalidates."""

    def _file_conn(self, tmp_path):
        from finance_copilot.db.connection import init_db

        c = sqlite3.connect(str(tmp_path / "memo.db"))
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA foreign_keys=ON")
        init_db(c)
        c.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month) "
            "VALUES ('s1','test','1','2026-01')"
        )
        return c

    def test_edit_invalidates_memo(self, tmp_path):
        conn = self._file_conn(tmp_path)
        try:
            # A friend's payback labeled with the spend category nets it.
            seed_txn(conn, "2026-01-10", 5000, "debit", category="Entertainment")
            credit = seed_txn(conn, "2026-01-11", 1200, "credit", category="Entertainment")

            first = summarize_insights(conn, "2026-01")
            ent = next(c for c in first["categories"] if c["category"] == "Entertainment")
            assert ent["net"] == 3800  # 5000 gross - 1200 offset

            # Re-label the credit out of the spend category: the offset must vanish.
            conn.execute(
                "UPDATE annotations SET category='Income', subcategory='Salary', "
                "annotated_at=datetime('now') WHERE transaction_id=?",
                (credit,),
            )
            conn.commit()

            second = summarize_insights(conn, "2026-01")
            ent2 = next(c for c in second["categories"] if c["category"] == "Entertainment")
            assert ent2["net"] == 5000  # offset gone; memo did not go stale
        finally:
            conn.close()


class TestRoute:
    def test_endpoint(self, conn):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.main import app

        seed_txn(conn, "2026-01-31", 1000, "credit", category="Income", subcategory="Salary")
        app.dependency_overrides[api_get_db] = lambda: conn
        try:
            client = TestClient(app)
            resp = client.get("/api/insights?month=2026-01")
            assert resp.status_code == 200
            assert resp.json()["verdict"]["earned"] == 1000
            assert client.get("/api/insights?month=bogus").status_code == 422
        finally:
            app.dependency_overrides.pop(api_get_db, None)
