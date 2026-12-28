"""One answer is enough to remember a payee, and two answers that disagree are not.

Sorting runs through auto_annotate on real stored vectors with a fake embedder and a
fake model; answers go through the API, as the app gives them.
"""
from __future__ import annotations

import json
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from finance_copilot.config import current_embedding_dim, current_embedding_model, settings
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.db.queries.embeddings import ensure_vec_dimension, upsert_embedding
from finance_copilot.db.queries.learned_rules import (
    list_learned_rules,
    lookup_learned_rule,
    suppress_learned_rule,
    would_teach,
)
from finance_copilot.pipeline.annotate import (
    _REEVALUATION_LIMIT,
    auto_annotate,
    gate_fact_categories,
    reevaluate_after_teaching,
    rescore_review_queue,
)
from finance_copilot.pipeline.llm import AnnotationResponse
from finance_copilot.pipeline.merchant_catalog import only_a_payment_app

PAYEE = "CHAI WALA"
FOOD, TRAVEL = "Food & Dining", "Travel"


@pytest.fixture
def conn():
    c = get_connection(":memory:")
    init_db(c)
    ensure_vec_dimension(c)
    c.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s', 't', '1', '2026-06')")
    c.commit()
    return c


@pytest.fixture
def client(conn):
    from finance_copilot.api.deps import get_db
    from finance_copilot.main import app

    app.dependency_overrides[get_db] = lambda: conn
    with patch("finance_copilot.actions.write_labels.embed_transaction"), \
         patch("finance_copilot.actions.write_labels.embed_transactions"):
        yield TestClient(app)
    app.dependency_overrides.clear()


VECTOR = [1.0] + [0.0] * (current_embedding_dim() - 1)


def pay(conn, txn, category=None, source="llm", confidence=None, *, payee=PAYEE, day=1, amount=100.0, dc="debit",
        subcategory=None, vector=False, note="UPI", at=None, no_teach=0):
    conn.execute(
        "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key) "
        "VALUES (?, 's', ?, ?, ?, ?, ?)",
        (txn, f"2026-06-{day:02d}", amount, dc, f"UPI/{payee}/1234567{day:05d}/{note}", payee),
    )
    if category:
        conn.execute(
            "INSERT INTO annotations (id, transaction_id, category, subcategory, confidence, source, annotated_at, no_teach) "
            "VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?)",
            (f"a_{txn}", txn, category, subcategory, confidence or (1.0 if source == "manual" else 0.3), source, at,
             no_teach),
        )
    if vector:
        upsert_embedding(conn, txn, VECTOR, current_embedding_model(), "h")
    conn.commit()


def label(conn, txn):
    row = conn.execute("SELECT * FROM annotations WHERE transaction_id = ?", (txn,)).fetchone()
    return dict(row) if row else None


def answer(client, txn, category, **more):
    resp = client.patch(f"/api/annotations/a_{txn}", json={"category": category, **more})
    assert resp.status_code == 200, resp.text
    return resp.json()


def sort(conn, model, *, embeds=True):
    """Run sorting; `model` is what the model says, and None means it must not be asked."""
    says = AnnotationResponse(category=model or FOOD, confidence=1.0)
    embed = {"return_value": VECTOR} if embeds else {"side_effect": RuntimeError("no embeddings")}
    where = "finance_copilot.pipeline.annotate"
    with patch(f"{where}.get_embedding_single", **embed), \
         patch(f"{where}.annotate_transaction_llm", return_value=says) as plain, \
         patch(f"{where}.annotate_transaction_llm_with_examples", return_value=says) as prompted:
        result = auto_annotate(conn)
    if model is None:
        assert not plain.called and not prompted.called
    return result


class TestOneAnswer:
    def test_one_answer_sorts_the_payees_next_payment(self, conn):
        pay(conn, "m", TRAVEL, "manual")
        pay(conn, "new", day=20)
        sort(conn, None)
        assert (label(conn, "new")["category"], label(conn, "new")["source"]) == (TRAVEL, "learned_rule")

    @pytest.mark.parametrize("day", [1, 10])
    def test_a_payment_dated_on_or_before_the_answered_one_is_sorted_too(self, conn, day):
        """An older statement added later: what is known now counts, not what was then."""
        pay(conn, "m", TRAVEL, "manual", day=10)
        pay(conn, "new", day=day)
        sort(conn, None)
        assert label(conn, "new")["source"] == "learned_rule"

    def test_the_other_direction_is_another_question(self, conn):
        pay(conn, "m", TRAVEL, "manual")
        assert lookup_learned_rule(conn, PAYEE, "credit", before_txn_date=None) is None

    def test_the_latest_answer_gives_the_subcategory(self, conn):
        pay(conn, "m1", FOOD, "manual", subcategory="Groceries", at="2026-06-02 10:00:00")
        pay(conn, "m2", FOOD, "manual", subcategory="Restaurants", at="2026-06-03 10:00:00", day=2)
        rule = lookup_learned_rule(conn, PAYEE, "debit", before_txn_date=None)
        assert (rule.subcategory, rule.support, rule.total) == ("Restaurants", 2, 2)

    @pytest.mark.parametrize(("foods", "travels", "learned"), [
        (1, 1, False), (2, 1, False), (8, 1, False), (9, 1, True),
    ])
    def test_after_a_disagreement_the_old_bar_applies(self, conn, foods, travels, learned):
        for i in range(foods):
            pay(conn, f"f{i}", FOOD, "manual", day=i + 1)
        for i in range(travels):
            pay(conn, f"t{i}", TRAVEL, "manual", day=20)
        assert (lookup_learned_rule(conn, PAYEE, "debit", before_txn_date=None) is not None) is learned
        assert bool(list_learned_rules(conn)) is learned


class TestWhatTeaches:
    @pytest.mark.parametrize("taught", [
        {"category": "Uncategorized"}, {"category": "Unknown"}, {"category": "Miscellaneous", "subcategory": "Unknown"},
        {"category": TRAVEL, "no_teach": 1}, {"category": TRAVEL, "source": "rule"}, {"category": TRAVEL, "source": "pair"},
        {"category": TRAVEL, "source": "llm"},
    ])
    def test_teaches_nothing(self, conn, taught):
        pay(conn, "m", **{"source": "manual", **taught})
        assert lookup_learned_rule(conn, PAYEE, "debit", before_txn_date=None) is None
        assert list_learned_rules(conn) == []

    @pytest.mark.parametrize("taught", [
        {"category": "Uncategorized"}, {"category": "Miscellaneous", "subcategory": "Unknown"},
    ])
    def test_nor_through_a_similar_payment(self, conn, taught):
        pay(conn, "m", source="manual", vector=True, **taught)
        pay(conn, "new", day=20)
        sort(conn, TRAVEL)
        assert label(conn, "new")["category"] == TRAVEL and label(conn, "new")["source"] == "llm"

    def test_it_is_no_disagreement_either(self, conn):
        pay(conn, "u", "Uncategorized", "manual")
        pay(conn, "m", TRAVEL, "manual", day=2)
        assert lookup_learned_rule(conn, PAYEE, "debit", before_txn_date=None).category == TRAVEL


class TestDisagreement:
    @pytest.fixture(params=[1, 2], ids=["1 against 1", "2 against 1"])
    def disputed(self, request, conn):
        for i in range(request.param):
            pay(conn, f"f{i}", FOOD, "manual", day=i + 1, vector=True)
        pay(conn, "t", TRAVEL, "manual", day=5)  # no vector: retrieval sees one side only
        return conn

    def asked(self, conn, txn, source):
        got = label(conn, txn)
        assert got["source"] == source and got["confidence"] < 0.7, got

    def test_retrieval_does_not_settle_it(self, disputed):
        pay(disputed, "new", day=20)
        assert sort(disputed, None).low_confidence == 1
        self.asked(disputed, "new", "rag_direct")

    @pytest.mark.parametrize("says", [FOOD, TRAVEL])
    def test_the_model_with_examples_does_not_settle_it(self, disputed, says, monkeypatch):
        monkeypatch.setattr(settings, "rag_direct_threshold", 1.1)
        pay(disputed, "new", day=20)
        sort(disputed, says)
        self.asked(disputed, "new", "rag_prompted")

    @pytest.mark.parametrize("says", [FOOD, TRAVEL])
    def test_the_model_alone_does_not_settle_it(self, disputed, says):
        pay(disputed, "new", day=20)
        sort(disputed, says, embeds=False)
        self.asked(disputed, "new", "llm")

    def test_a_payment_dated_between_the_two_answers_is_asked_about(self, disputed):
        pay(disputed, "new", day=3)
        sort(disputed, None)
        self.asked(disputed, "new", "rag_direct")

    def test_a_waiting_guess_is_not_settled_either(self, disputed):
        pay(disputed, "q", "Miscellaneous", day=20, vector=True)
        rescore_review_queue(disputed)
        assert label(disputed, "q")["confidence"] < 0.7

    def test_the_eval_asks_the_same_question(self, disputed):
        pay(disputed, "new", day=20)
        txn = dict(disputed.execute("SELECT * FROM transactions WHERE id = 'new'").fetchone())
        assert gate_fact_categories(disputed, txn, FOOD, None, 0.95, as_of="2026-06-20")[2] < 0.7
        # Before the second answer there was nothing to dispute.
        assert gate_fact_categories(disputed, txn, FOOD, None, 0.95, as_of="2026-06-02")[2] == 0.95

    def test_correcting_the_only_answer_is_no_disagreement(self, client, conn):
        for i in range(2):
            pay(conn, f"q{i}", "Miscellaneous", day=i + 1)
        answer(client, "q0", FOOD)
        answer(client, "q0", TRAVEL)
        assert (label(conn, "q1")["category"], label(conn, "q1")["confidence"]) == (TRAVEL, 0.95)


class TestWaitingPayments:
    def test_one_answer_settles_every_waiting_payment_of_the_payee(self, client, conn):
        """However many there are, dated before the answer or after it, with a guess or without."""
        waiting = _REEVALUATION_LIMIT + 10
        pay(conn, "q", "Miscellaneous", day=15)
        for i in range(waiting):
            pay(conn, f"q{i}", "Miscellaneous", day=i % 28 + 1)
        pay(conn, "bare", day=3)
        body = answer(client, "q", TRAVEL)
        assert len(body["reevaluated"]) == waiting + 1 and all(r["resolved"] for r in body["reevaluated"])
        assert (label(conn, "bare")["category"], label(conn, "bare")["source"]) == (TRAVEL, "learned_rule")
        queue = client.get("/api/annotations/review-queue").json()
        assert (queue["items"] if isinstance(queue, dict) else queue) == []

    def test_a_closed_month_keeps_its_guesses(self, client, conn):
        conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('m', 't', '1', '2026-05')")
        pay(conn, "q", "Miscellaneous")
        pay(conn, "old", "Miscellaneous", day=2)
        conn.execute("UPDATE transactions SET statement_id = 'm', txn_date = '2026-05-05' WHERE id = 'old'")
        conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-05', '{}')")
        conn.commit()
        assert answer(client, "q", TRAVEL)["reevaluated"] == []
        assert label(conn, "old")["source"] == "llm"

    def test_the_whole_queue_is_settled_by_a_rescore(self, conn):
        pay(conn, "m", TRAVEL, "manual", day=20)
        pay(conn, "q", "Miscellaneous", day=1)
        assert [c["transaction_id"] for c in rescore_review_queue(conn)] == ["q"]


class TestUndo:
    def test_undoing_the_one_answer_takes_back_what_rested_on_it(self, client, conn):
        pay(conn, "q0", "Miscellaneous")
        pay(conn, "q1", "Miscellaneous", day=2)
        token = answer(client, "q0", TRAVEL)["change_id"]
        pay(conn, "new", day=20)
        sort(conn, None)
        assert label(conn, "new")["source"] == "learned_rule"
        resp = client.post(f"/api/changes/{token}/undo")
        assert resp.status_code == 200, resp.text
        assert lookup_learned_rule(conn, PAYEE, "debit", before_txn_date=None) is None
        # The guess that waited is as it was, and the payment sorted since is asked about.
        assert (label(conn, "q1")["category"], label(conn, "q1")["source"]) == ("Miscellaneous", "llm")
        assert label(conn, "new")["confidence"] < 0.7

    def test_undoing_the_latest_answer_gives_back_the_earlier_subcategory(self, client, conn):
        pay(conn, "m", FOOD, "manual", subcategory="Groceries", at="2026-06-02 10:00:00")
        pay(conn, "q", "Miscellaneous", day=2)
        token = answer(client, "q", FOOD, subcategory="Restaurants")["change_id"]
        pay(conn, "new", day=20)
        sort(conn, None)
        assert label(conn, "new")["subcategory"] == "Restaurants"
        assert client.post(f"/api/changes/{token}/undo").status_code == 200
        assert (label(conn, "new")["subcategory"], label(conn, "new")["confidence"]) == ("Groceries", 0.95)


class TestZomato:
    """Small orders and large bills share the payee ZOMATO LTD and the category Food & Dining,
    so only the subcategory tells them apart."""

    BILL = {"payee": "ZOMATO LTD", "note": "Pay via Razo", "amount": 4200.0}
    ORDER = {"payee": "ZOMATO LTD", "note": "Pay via Razo", "amount": 350.0}

    def test_a_confirmed_delivery_does_not_make_a_bill_one(self, conn):
        pay(conn, "m", FOOD, "manual", subcategory="Food Delivery", **self.ORDER)
        pay(conn, "bill", day=20, **self.BILL)
        sort(conn, None)
        got = label(conn, "bill")
        assert (got["subcategory"], got["source"]) == ("Restaurants", "rule") and got["confidence"] < 0.7

    def test_a_confirmed_bill_does_not_make_a_delivery_one(self, conn):
        pay(conn, "m", FOOD, "manual", subcategory="Restaurants", **self.BILL)
        pay(conn, "order", day=20, **self.ORDER)
        pay(conn, "bill", day=21, **self.BILL)
        sort(conn, None)
        assert label(conn, "order")["subcategory"] == "Food Delivery"
        assert (label(conn, "bill")["subcategory"], label(conn, "bill")["source"]) == ("Restaurants", "learned_rule")

    def test_undoing_the_bills_answer_leaves_no_bill_resting_on_a_delivery(self, client, conn):
        pay(conn, "m", FOOD, "manual", subcategory="Food Delivery", **self.ORDER)
        pay(conn, "bill", FOOD, "rule", 0.6, subcategory="Restaurants", day=2, **self.BILL)
        token = answer(client, "bill", FOOD, subcategory="Restaurants")["change_id"]
        pay(conn, "new", day=20, **self.BILL)
        sort(conn, None)
        assert label(conn, "new")["source"] == "learned_rule"
        assert client.post(f"/api/changes/{token}/undo").status_code == 200
        assert (label(conn, "new")["subcategory"], label(conn, "new")["source"]) == ("Restaurants", "rule")
        assert label(conn, "new")["confidence"] < 0.7


class TestWouldTeach:
    def test_a_first_answer_teaches(self, conn):
        pay(conn, "q", "Miscellaneous")
        assert would_teach(conn, "q", TRAVEL)

    @pytest.mark.parametrize(("category", "subcategory"), [
        ("Uncategorized", None), ("Unknown", None), ("Miscellaneous", "Unknown"),
    ])
    def test_a_category_nobody_would_teach(self, conn, category, subcategory):
        pay(conn, "q", "Miscellaneous")
        assert not would_teach(conn, "q", category, subcategory)

    def test_an_answer_that_disagrees_does_not_and_one_that_ends_the_dispute_does(self, conn):
        pay(conn, "m", FOOD, "manual")
        pay(conn, "q", TRAVEL, "manual", day=2)
        assert would_teach(conn, "q", FOOD) and not would_teach(conn, "q", TRAVEL)

    def test_an_outvoted_answer_does_not(self, conn):
        for i in range(9):
            pay(conn, f"m{i}", FOOD, "manual", day=i + 1)
        pay(conn, "q", "Miscellaneous", day=20)
        assert would_teach(conn, "q", FOOD) and not would_teach(conn, "q", TRAVEL)

    def test_a_payee_that_was_forgotten_or_has_no_key(self, conn):
        pay(conn, "q", "Miscellaneous")
        suppress_learned_rule(conn, PAYEE, "debit")
        assert not would_teach(conn, "q", TRAVEL)
        pay(conn, "card", "Miscellaneous", payee="POS SHOP")
        conn.execute("UPDATE transactions SET counterparty_key = NULL WHERE id = 'card'")
        assert not would_teach(conn, "card", TRAVEL)
        assert not would_teach(conn, "no such payment", TRAVEL)

    def test_a_payee_that_a_rule_or_people_settle_first(self, conn):
        pay(conn, "friend", "Miscellaneous", payee="RAVI KUMAR")
        assert would_teach(conn, "friend", TRAVEL)
        conn.execute("INSERT INTO people (id, name, upi) VALUES ('p', 'Ravi', 'ravi')")
        assert not would_teach(conn, "friend", TRAVEL)
        pay(conn, "mine", "Miscellaneous")
        assert would_teach(conn, "mine", TRAVEL)
        conn.execute("INSERT INTO user_rules (id, pattern, category_id) SELECT 'r', 'chai wala', id FROM categories WHERE name = 'Shopping' AND parent_id IS NULL")
        assert not would_teach(conn, "mine", TRAVEL)

    @pytest.mark.parametrize("category", [FOOD, TRAVEL])
    def test_it_says_what_then_happens(self, conn, category):
        pay(conn, "m", FOOD, "manual")
        pay(conn, "q", "Miscellaneous", day=2)
        said = would_teach(conn, "q", category)
        conn.execute("UPDATE annotations SET source = 'manual', category = ? WHERE transaction_id = 'q'", (category,))
        rule = lookup_learned_rule(conn, PAYEE, "debit", before_txn_date=None)
        assert said is (rule is not None and rule.category == category)


class TestSortedPaymentsStay:
    """An answer settles what waits. What is sorted follows only when no answer says its
    category any more."""

    def test_confirming_one_guess_leaves_the_models_confident_labels(self, client, conn):
        pay(conn, "w", TRAVEL, confidence=0.4)
        pay(conn, "sure", FOOD, confidence=0.92, day=2)
        pay(conn, "waits", FOOD, confidence=0.4, day=3)
        resp = client.post("/api/annotations/confirm-guesses", json={
            "items": [{"transaction_id": "w", "category": TRAVEL, "subcategory": None}]})
        assert resp.status_code == 200, resp.text
        assert (label(conn, "sure")["category"], label(conn, "sure")["source"]) == (FOOD, "llm")
        assert label(conn, "waits")["category"] == TRAVEL

    def test_nor_does_apply_to_similar_beyond_what_was_chosen(self, client, conn):
        pay(conn, "d", "Shopping", "manual", payee="SHOP A")
        pay(conn, "chosen", "Miscellaneous", payee="SHOP B")
        pay(conn, "sure", FOOD, confidence=0.95, payee="SHOP B", day=4)
        pay(conn, "waits", FOOD, confidence=0.4, payee="SHOP B", day=5)
        resp = client.post("/api/annotations/a_d/apply-to-similar", json={"transaction_ids": ["chosen"]})
        assert resp.status_code == 200, resp.text
        reevaluate_after_teaching(conn, ["chosen"])  # the route runs it later, on a connection of its own
        assert [label(conn, t)["category"] for t in ("chosen", "sure", "waits")] == ["Shopping", FOOD, "Shopping"]

    @pytest.mark.parametrize("source", ["learned_rule", "rag_direct", "rag_prompted", "policy"])
    def test_a_different_answer_sends_nothing_back(self, client, conn, source):
        pay(conn, "a", FOOD, "manual", vector=True)
        pay(conn, "sorted", FOOD, source, 0.95, day=2, vector=True)
        pay(conn, "b", "Miscellaneous", day=3, vector=True)
        answer(client, "b", TRAVEL)
        assert (label(conn, "sorted")["category"], label(conn, "sorted")["confidence"]) == (FOOD, 0.95)
        pay(conn, "new", day=20)
        sort(conn, FOOD, embeds=False)
        assert label(conn, "new")["confidence"] < 0.7

    def test_what_rested_on_a_corrected_answer_is_asked_about_when_the_rest_disagree(self, client, conn):
        for i in range(3):
            pay(conn, f"q{i}", "Miscellaneous", day=i + 1)
        answer(client, "q0", FOOD)
        pay(conn, "b", "Shopping", "manual", day=5)
        answer(client, "q0", TRAVEL)
        assert label(conn, "q2")["confidence"] < 0.7

    def test_correcting_the_only_answers_subcategory_is_followed(self, client, conn):
        for i in range(2):
            pay(conn, f"q{i}", "Miscellaneous", day=i + 1)
        answer(client, "q0", FOOD, subcategory="Restaurants")
        answer(client, "q0", FOOD, subcategory="Groceries")
        assert (label(conn, "q1")["subcategory"], label(conn, "q1")["confidence"]) == ("Groceries", 0.95)

    def test_a_label_copied_from_a_corrected_payment_is_decided_again(self, client, conn):
        pay(conn, "donor", FOOD, "manual", payee="TEA HOUSE", vector=True)
        pay(conn, "copy", day=20, vector=True)
        sort(conn, None)
        assert label(conn, "copy")["source"] == "rag_direct" and label(conn, "copy")["confidence"] >= 0.85
        answer(client, "donor", TRAVEL)
        assert label(conn, "copy")["category"] == TRAVEL

    def test_a_first_answer_about_a_rules_or_models_payment_moves_no_copy(self, client, conn):
        """The copy never came from an answer: the built-in rule's label was its evidence."""
        pay(conn, "swiggy", FOOD, "rule", 0.95, payee="SWIGGY", vector=True)
        near = [1.0, 0.3] + [0.0] * (len(VECTOR) - 2)
        pay(conn, "guess", FOOD, "llm", 0.4, payee="NEAR", day=2)
        upsert_embedding(conn, "guess", [x / 1.09 ** 0.5 for x in near], current_embedding_model(), "h")
        pay(conn, "copy", payee="THIRD", day=20, vector=True)
        sort(conn, None)
        before = label(conn, "copy")
        spoke = {n["transaction_id"]: n["source"] for n in json.loads(before["reasoning"])["neighbours"]}
        assert before["source"] == "rag_direct" and before["confidence"] >= 0.85
        assert spoke == {"swiggy": "rule", "guess": "llm"}
        answer(client, "guess", TRAVEL)
        answer(client, "swiggy", TRAVEL)
        assert label(conn, "copy") == before

    @pytest.mark.parametrize("stored", ["older", "null", "none"])
    def test_evidence_stored_by_an_older_version_is_read_too(self, client, conn, stored):
        """The first versions kept no below_floor with a neighbour, and some labels have no evidence."""
        pay(conn, "donor", FOOD, "manual", payee="TEA HOUSE", vector=True)
        pay(conn, "copy", day=20, vector=True)
        sort(conn, None)
        older = {"older": "json_remove(reasoning, '$.neighbours[0].below_floor')", "null": "'null'", "none": "NULL"}
        conn.execute(f"UPDATE annotations SET reasoning = {older[stored]} WHERE transaction_id = 'copy'")
        conn.commit()
        answer(client, "donor", TRAVEL)
        assert label(conn, "copy")["category"] == (TRAVEL if stored == "older" else FOOD)


class TestBuiltInRules:
    """An agreed answer beats a certain built-in rule, for payments that draw the same result."""

    def test_an_answer_beats_it_for_later_payments(self, client, conn):
        pay(conn, "a", FOOD, "rule", 0.95, payee="SWIGGY", subcategory="Food Delivery")
        pay(conn, "sorted", FOOD, "rule", 0.95, payee="SWIGGY", subcategory="Food Delivery", day=2)
        assert would_teach(conn, "a", TRAVEL)
        answer(client, "a", TRAVEL)
        pay(conn, "new", payee="SWIGGY", day=20)
        sort(conn, None)
        assert (label(conn, "new")["category"], label(conn, "new")["source"]) == (TRAVEL, "learned_rule")
        assert label(conn, "sorted")["source"] == "rule"
        (rule,) = list_learned_rules(conn)
        assert (rule.category, rule.only_for) == (TRAVEL, "Food & Dining › Food Delivery")

    @pytest.mark.parametrize("foods", [1, 9])
    def test_while_the_answers_disagree_the_rule_decides(self, conn, foods):
        for i in range(foods):
            pay(conn, f"f{i}", TRAVEL, "manual", payee="SWIGGY", day=i + 1)
        pay(conn, "b", "Shopping", "manual", payee="SWIGGY", day=15)
        pay(conn, "new", payee="SWIGGY", day=20)
        sort(conn, None)
        assert (label(conn, "new")["source"], label(conn, "new")["confidence"]) == ("rule", 0.95)
        assert list_learned_rules(conn) == []
        assert not would_teach(conn, "b", "Shopping")

    @pytest.mark.parametrize("subcategory", [None, "Food Delivery"])
    def test_the_same_answer_changes_nothing(self, conn, subcategory):
        pay(conn, "a", FOOD, "manual", payee="SWIGGY", subcategory=subcategory)
        pay(conn, "new", payee="SWIGGY", day=20)
        sort(conn, None)
        assert label(conn, "new")["source"] == "rule"
        assert [r.category for r in list_learned_rules(conn)] == [FOOD] and would_teach(conn, "a", FOOD, subcategory)

    def test_a_refund_line_and_other_money_in_are_one_kind(self, conn):
        pay(conn, "a", "Income", "manual", subcategory="Cashback", payee="AMAZON", dc="credit")
        pay(conn, "refund", payee="AMAZON", dc="credit", note="Refund", day=20)
        pay(conn, "b", "Income", "manual", subcategory="Refund", payee="NYKAA", dc="credit", note="Refund")
        pay(conn, "plain", payee="NYKAA", dc="credit", day=20)
        sort(conn, None)
        assert label(conn, "refund")["source"] == label(conn, "plain")["source"] == "learned_rule"

    def test_only_for_payments_that_draw_the_same_result(self, conn):
        pay(conn, "a", "Miscellaneous", "manual", payee="AMAZON")
        pay(conn, "shop", payee="AMAZON", day=20)
        pay(conn, "video", payee="AMAZON", note="Prime Video", day=21)
        sort(conn, None)
        assert label(conn, "shop")["category"] == "Miscellaneous"
        assert label(conn, "video")["source"] == "rule"


class TestWaitingBuiltInGuess:
    BILL = {"payee": "ZOMATO LTD", "note": "Pay via Razo", "amount": 4200.0, "subcategory": "Restaurants"}

    def test_an_answer_settles_it_and_undo_gives_it_back(self, client, conn):
        for i in range(2):
            pay(conn, f"b{i}", FOOD, "rule", 0.6, day=i + 1, **self.BILL)
        change = answer(client, "b0", FOOD, subcategory="Restaurants")["change_id"]
        assert (label(conn, "b1")["source"], label(conn, "b1")["confidence"]) == ("learned_rule", 0.95)
        assert client.post(f"/api/changes/{change}/undo").status_code == 200
        assert (label(conn, "b1")["source"], label(conn, "b1")["confidence"]) == ("rule", 0.6)

    def test_a_rescore_settles_it(self, conn):
        pay(conn, "m", FOOD, "manual", **self.BILL)
        pay(conn, "b", FOOD, "rule", 0.6, day=2, **self.BILL)
        rescore_review_queue(conn)
        assert label(conn, "b")["source"] == "learned_rule"


class TestGateways:
    """A payment app's own name stands for every shop behind it."""

    @pytest.mark.parametrize("payee", [
        "PAYTM", "RAZORPAY", "RAZORPAY SOFTWA", "PHONEPE", "PAYTM PAYMENTS", "GOOGLE PAY", "MOBIKWIK",
        "HDFC BANK LTD", "BANK", "BHARATPE", "CRED CLUB", "STATE BANK OF I",
    ])
    def test_one_answer_is_not_enough(self, client, conn, payee):
        for i in range(4):
            pay(conn, f"g{i}", "Miscellaneous", payee=payee, day=i + 1)
        assert not would_teach(conn, "g0", TRAVEL)
        answer(client, "g0", TRAVEL)
        assert label(conn, "g3")["source"] == "llm" and list_learned_rules(conn) == []
        answer(client, "g1", TRAVEL)
        assert would_teach(conn, "g2", TRAVEL)
        answer(client, "g2", TRAVEL)
        assert label(conn, "g3")["source"] == "learned_rule"

    @pytest.mark.parametrize("payee", [
        "BHIM", "BHIM S", "BHIM SINGH", "AIRTEL", "GOOGLE INDIA", "BARODA SWEETS", "INDIAN BANK CAFE", "PAYTM S",
        "RAZORPAY ZOMAT", "PAYTM BIJLI", "BLOOD BANK", "BANK STREET CAFE", "HDFC LIFE", "PAYTMQR2810050@PAYTM",
        "ZOMATO@PAYTM", "CREDENCE BOOKS", "PAYAL STORES", "FOOD BANK", "SHREE PAYTM SHOP",
    ])
    def test_a_name_that_only_contains_one_is_a_payee(self, conn, payee):
        assert not only_a_payment_app(payee)


    @pytest.mark.parametrize("payee", [
        "PHONEPE MERCHAN", "BHARATPE MERCHA", "PAYTM MERCHANT", "ONE97 COMMUNICA", "GOOGLE INDIA DI", "LAZYPAY",
        "AIRTEL PAYMENTS", "JIO PAYMENTS BA", "KOTAK MAHINDRA", "KOTAK MAHINDRA B", "BANK OF BARODA", "INDIAN BANK",
        "PUNJAB NATIONAL", "CASHFREE PAYMEN", "AMAZON PAY IND", "PAYU PAYMENTS P", "PINELABS", "PINE LABS PVT",
        "IDFC FIRST BANK", "YES BANK LTD", "PAYTM QR", "PAYTM PAYMENTS BANK", "AMAZON PAY", "SBI", "PNB", "UPI",
    ])
    def test_names_as_statements_print_them(self, payee):
        assert only_a_payment_app(payee)

    @pytest.mark.parametrize("how", ["retrieval", "examples", "model"])
    def test_retrieval_and_the_model_only_suggest(self, conn, how, monkeypatch):
        if how == "examples":
            monkeypatch.setattr(settings, "rag_direct_threshold", 1.1)
        pay(conn, "a", TRAVEL, "manual", payee="PAYTM", vector=True)
        pay(conn, "new", payee="PAYTM", day=20)
        sort(conn, None if how == "retrieval" else TRAVEL, embeds=how != "model")
        got = label(conn, "new")
        assert got["source"] == {"retrieval": "rag_direct", "examples": "rag_prompted", "model": "llm"}[how]
        assert got["category"] == TRAVEL and got["confidence"] < 0.7

    def test_an_answer_does_not_settle_what_waits_through_retrieval(self, client, conn):
        for i in range(2):
            pay(conn, f"g{i}", "Miscellaneous", payee="PAYTM", day=i + 1, vector=True)
        answer(client, "g0", TRAVEL)
        assert label(conn, "g1")["confidence"] < 0.7

    def test_the_models_guess_is_asked_about_before_any_answer(self, conn):
        pay(conn, "new", payee="PAYTM")
        sort(conn, TRAVEL, embeds=False)
        assert label(conn, "new")["confidence"] < 0.7


class TestForgottenPayee:
    @pytest.mark.parametrize("embeds", [True, False], ids=["retrieval", "model"])
    def test_it_is_asked_about(self, conn, embeds):
        pay(conn, "a", TRAVEL, "manual", vector=True)
        suppress_learned_rule(conn, PAYEE, "debit")
        pay(conn, "new", day=20)
        sort(conn, TRAVEL, embeds=embeds)
        assert label(conn, "new")["category"] == TRAVEL and label(conn, "new")["confidence"] < 0.7


class TestUndoingADisagreement:
    def test_what_waited_because_of_it_is_settled(self, client, conn):
        pay(conn, "a", FOOD, "manual")
        pay(conn, "b", "Miscellaneous", day=2)
        change = answer(client, "b", TRAVEL)["change_id"]
        pay(conn, "new", day=20)
        sort(conn, FOOD, embeds=False)
        assert label(conn, "new")["confidence"] < 0.7
        pay(conn, "bare", day=21)
        resp = client.post(f"/api/changes/{change}/undo")
        assert resp.status_code == 200, resp.text
        assert label(conn, "bare")["source"] == "learned_rule"
        assert (label(conn, "new")["source"], label(conn, "new")["confidence"]) == ("learned_rule", 0.95)
        assert label(conn, "b")["category"] == "Miscellaneous"

    def test_undoing_one_of_two_answers_that_say_it_leaves_the_sorted_ones(self, client, conn):
        pay(conn, "a", FOOD, "manual")
        pay(conn, "b", "Miscellaneous", day=2)
        change = answer(client, "b", FOOD)["change_id"]
        pay(conn, "sorted", day=20)
        sort(conn, None)
        pay(conn, "c", TRAVEL, "manual", day=21)
        assert client.post(f"/api/changes/{change}/undo").status_code == 200
        assert (label(conn, "sorted")["category"], label(conn, "sorted")["confidence"]) == (FOOD, 0.95)


class TestSettingsList:
    def test_a_guessed_payees_row_says_which_payments_it_holds_for(self, client, conn):
        pay(conn, "z", FOOD, "manual", subcategory="Restaurants", payee="ZOMATO LTD", note="Pay via Razo", amount=4200.0)
        (row,) = client.get("/api/annotations/learned-rules").json()
        assert (row["subcategory"], row["only_for"]) == ("Restaurants", "Food & Dining › Restaurants")

    def test_answers_for_different_payments_of_one_payee_do_not_dispute_each_other(self, conn):
        zomato = {"payee": "ZOMATO LTD", "note": "Pay via Razo"}
        pay(conn, "bill", "Entertainment", "manual", amount=4200.0, **zomato)
        pay(conn, "order", TRAVEL, "manual", amount=300, day=2, **zomato)
        assert {(r.category, r.only_for) for r in list_learned_rules(conn)} == {
            ("Entertainment", "Food & Dining › Restaurants"), (TRAVEL, "Food & Dining › Food Delivery")}
