"""Suggestions on the review queue (R2 part C): up to three, each with a plain
reason, best first, never Uncategorized, computed in a bounded number of queries."""
from __future__ import annotations

from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from finance_copilot.db.connection import get_connection, init_db


@pytest.fixture
def conn():
    c = get_connection(":memory:")
    init_db(c)
    c.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s', 't', '1', '2026-06')")
    c.commit()
    return c


@pytest.fixture
def client(conn):
    from finance_copilot.api.deps import get_db as api_get_db
    from finance_copilot.main import app

    app.dependency_overrides[api_get_db] = lambda: conn
    yield TestClient(app)
    app.dependency_overrides.pop(api_get_db, None)


def _pay(conn, txn_id, payee="CHAI WALA", label=None, *, sub=None, source="manual", confidence=1.0, dc="debit", day=1):
    conn.execute(
        "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key, upi_meta) "
        "VALUES (?, 's', ?, 100, ?, ?, ?, ?)",
        (txn_id, f"2026-06-{day:02d}", dc, f"UPI/{payee}/12345678{day:04d}/Tea money", payee, '{"note": "Tea money"}'),
    )
    if label is not None:
        conn.execute(
            "INSERT INTO annotations (id, transaction_id, category, subcategory, confidence, source) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (f"a_{txn_id}", txn_id, label, sub, confidence, source),
        )
    conn.commit()


def _history(conn, payee, label, n, *, sub=None, source="manual", dc="debit", start=0):
    for i in range(n):
        _pay(conn, f"h_{payee}_{label}_{sub}_{dc}_{start + i}", payee, label, sub=sub, source=source, dc=dc, day=2 + (start + i) % 25)


def _suggestions(client, txn_id="q"):
    items = {i["transaction_id"]: i for i in client.get("/api/annotations/review-queue").json()}
    return items[txn_id]["suggestions"]


def _ranked(suggestions):
    return [(s["category"], s["subcategory"]) for s in suggestions]


class TestHistory:
    def test_the_payees_verified_labels_come_first_with_their_count(self, client, conn):
        _history(conn, "CHAI WALA", "Shopping", 3, sub="Groceries")
        _history(conn, "CHAI WALA", "Entertainment", 1)
        _pay(conn, "q", "CHAI WALA", day=30)
        got = _suggestions(client)
        assert _ranked(got) == [("Shopping", "Groceries"), ("Entertainment", None)]
        assert got[0]["reason"] == "You chose this 3 times for CHAI WALA"
        assert got[1]["reason"] == "You chose this once for CHAI WALA"

    def test_only_verified_labels_in_the_same_direction_count(self, client, conn):
        _history(conn, "CHAI WALA", "Shopping", 5, source="llm")
        _history(conn, "CHAI WALA", "Income", 4, dc="credit")
        _history(conn, "OTHER PAYEE", "Entertainment", 4)
        _pay(conn, "q", "CHAI WALA", day=30)
        assert _suggestions(client) == []

    def test_uncategorized_is_never_suggested(self, client, conn):
        _history(conn, "CHAI WALA", "Uncategorized", 6)
        _history(conn, "CHAI WALA", "Shopping", 1)
        _pay(conn, "q", "CHAI WALA", "Uncategorized", source="llm", confidence=0.4, day=30)
        assert _ranked(_suggestions(client)) == [("Shopping", None)]


class TestMachineGuess:
    @pytest.mark.parametrize(
        ("source", "reason"),
        [
            ("llm", "Best match for this kind of transaction"),
            ("model", "Best match for this kind of transaction"),
            ("rag_prompted", "Best match for this kind of transaction"),
            ("rag_direct", "Similar to past transactions"),
            ("learned_rule", "Remembered payee"),
            ("policy", "Your rule for small payments"),
        ],
    )
    def test_the_guess_says_where_it_came_from(self, client, conn, source, reason):
        _pay(conn, "q", "CHAI WALA", "Shopping", source=source, confidence=0.68)
        assert _suggestions(client) == [{"category": "Shopping", "subcategory": None, "reason": reason}]

    @pytest.mark.parametrize(
        ("source", "reason"),
        [("user_rule", "Your rule"), ("imported", "Imported label"), ("something_new", "Current label")],
    )
    def test_every_source_has_a_neutral_reason_not_a_wrong_one(self, source, reason):
        from finance_copilot.pipeline.suggestions import _guess_reason

        assert _guess_reason({"source": source, "confidence": 0.68}) == reason

    @pytest.mark.parametrize(
        ("category", "sub", "confidence"),
        [("Miscellaneous", "Unknown", 0.7), ("Shopping", None, 0.3), ("Shopping", None, 0.49)],
    )
    def test_a_weak_guess_is_called_weak_not_the_best_match(self, client, conn, category, sub, confidence):
        _pay(conn, "q", "CHAI WALA", category, sub=sub, source="llm", confidence=confidence)
        assert _suggestions(client)[0]["reason"] == "A weak guess"

    def test_a_weak_guess_from_a_remembered_source_keeps_its_own_reason(self):
        from finance_copilot.pipeline.suggestions import _guess_reason

        assert _guess_reason({"source": "learned_rule", "confidence": 0.2, "subcategory": None}) == "Remembered payee"

    def test_a_missing_confidence_is_not_weak(self):
        from finance_copilot.pipeline.suggestions import _guess_reason

        assert _guess_reason({"source": "llm", "confidence": None, "subcategory": None}) == "Best match for this kind of transaction"

    def test_a_guess_of_uncategorized_is_not_offered(self, client, conn):
        _pay(conn, "q", "CHAI WALA", "Uncategorized", source="llm", confidence=0.9)
        assert _suggestions(client) == []

    def test_a_bare_payment_with_no_history_has_no_suggestions(self, client, conn):
        _pay(conn, "q", "CHAI WALA")
        assert _suggestions(client) == []

    def test_a_label_seen_in_history_is_listed_once_with_the_history_reason(self, client, conn):
        _history(conn, "CHAI WALA", "Shopping", 2, sub="Groceries")
        _pay(conn, "q", "CHAI WALA", "Shopping", sub="Groceries", source="llm", confidence=0.6, day=30)
        got = _suggestions(client)
        assert [(s["category"], s["subcategory"]) for s in got] == [("Shopping", "Groceries")]
        assert got[0]["reason"] == "You chose this 2 times for CHAI WALA"


class TestCap:
    def test_at_most_three_and_the_guess_keeps_its_place(self, client, conn):
        for n, label in enumerate(["Shopping", "Entertainment", "Health", "Travel"]):
            _history(conn, "CHAI WALA", label, 6 - n, start=n * 6)
        _pay(conn, "q", "CHAI WALA", "Utilities", source="llm", confidence=0.6, day=30)
        got = _suggestions(client)
        assert len(got) == 3
        # Two best-supported labels, then the card's own guess in the last slot.
        assert _ranked(got) == [("Shopping", None), ("Entertainment", None), ("Utilities", None)]

    def test_each_suggestion_is_distinct(self, client, conn):
        _history(conn, "CHAI WALA", "Shopping", 2)
        _history(conn, "CHAI WALA", "Shopping", 1, sub="Groceries", start=10)
        _pay(conn, "q", "CHAI WALA", day=30)
        got = _ranked(_suggestions(client))
        assert len(set(got)) == len(got) == 2


class TestSimilarPayments:
    @staticmethod
    def _embeddings(neighbours):
        """Pretend every payment has a vector and these neighbours are closest."""
        return (
            patch("finance_copilot.pipeline.suggestions.stored_embeddings", side_effect=lambda c, ids: dict.fromkeys(ids, [0.1])),
            patch("finance_copilot.pipeline.suggestions.find_similar", return_value=neighbours),
        )

    def test_the_label_of_the_most_similar_verified_payment_fills_the_gap(self, client, conn):
        _pay(conn, "near", "CHAI POINT", "Shopping", sub="Groceries", day=2)
        _pay(conn, "q", "CHAI WALA", day=30)
        a, b = self._embeddings([{"transaction_id": "near", "distance": 0.1}])
        with a, b:
            got = _suggestions(client)
        assert got == [{"category": "Shopping", "subcategory": "Groceries", "reason": "Similar to CHAI POINT, which you categorised this way"}]

    def test_machine_labelled_and_uncategorized_neighbours_are_ignored(self, client, conn):
        _pay(conn, "guess", "CHAI POINT", "Shopping", source="llm", confidence=0.9, day=2)
        _pay(conn, "uncat", "CHAI HUT", "Uncategorized", day=3)
        _pay(conn, "q", "CHAI WALA", day=30)
        a, b = self._embeddings([
            {"transaction_id": "guess", "distance": 0.1}, {"transaction_id": "uncat", "distance": 0.1},
        ])
        with a, b:
            assert _suggestions(client) == []

    def test_a_neighbour_below_the_similarity_floor_is_ignored(self, client, conn):
        _pay(conn, "far", "BOOK SHOP", "Shopping", day=2)
        _pay(conn, "q", "CHAI WALA", day=30)
        a, b = self._embeddings([{"transaction_id": "far", "distance": 0.7}])
        with a, b:
            assert _suggestions(client) == []

    def test_without_embeddings_the_queue_still_loads(self, client, conn, caplog):
        _pay(conn, "q", "CHAI WALA", "Shopping", source="llm", confidence=0.7)
        import sqlite3

        with patch("finance_copilot.pipeline.suggestions.stored_embeddings",
                   side_effect=sqlite3.OperationalError("no such table: vec_items")), \
                caplog.at_level("WARNING", logger="finance_copilot.pipeline.suggestions"):
            assert _ranked(_suggestions(client)) == [("Shopping", None)]
        assert not caplog.records, "no embeddings is the quiet path"


class TestBoundedQueries:
    def test_the_query_count_does_not_grow_with_the_queue(self, client, conn):
        """Every item has a stored vector and a verified neighbour, so the whole
        similar-payments path runs for each one. The vector searches are one per
        item by design; everything else (history, neighbour labels, payee names)
        is read once for the page, so the count grows by those two per item and no more."""
        from finance_copilot.config import current_embedding_model
        from finance_copilot.db.queries.embeddings import ensure_vec_dimension, upsert_embedding

        ensure_vec_dimension(conn)

        def vec(axis):
            """One payee's payments share a direction; payees are orthogonal."""
            from finance_copilot.config import current_embedding_dim

            v = [0.0] * current_embedding_dim()
            v[axis] = 1.0
            return v

        def statements_for(n: int) -> list[str]:
            conn.execute("DELETE FROM vec_items")
            conn.execute("DELETE FROM embedding_meta")
            conn.execute("DELETE FROM annotations")
            conn.execute("DELETE FROM transactions")
            for i in range(n):
                payee = f"PAYEE {i}"
                _pay(conn, f"near{i}", f"NEAR {i}", "Shopping", day=2)
                _pay(conn, f"q{i}", payee, "Entertainment", source="llm", confidence=0.5, day=30)
                upsert_embedding(conn, f"near{i}", vec(i), current_embedding_model(), "h")
                upsert_embedding(conn, f"q{i}", vec(i), current_embedding_model(), "h")
            conn.commit()
            seen: list[str] = []
            conn.set_trace_callback(seen.append)
            try:
                items = client.get("/api/annotations/review-queue").json()
            finally:
                conn.set_trace_callback(None)
            # The vector path really ran: a neighbour's label is offered.
            assert all(any(s["category"] == "Shopping" for s in it["suggestions"]) for it in items), items[:1]
            # sqlite-vec reports its own bookkeeping as "-- ..." statements; they are not ours.
            return [sql for sql in seen if not sql.startswith("--")]

        small, large = statements_for(5), statements_for(60)
        assert any("vec_items" in sql for sql in large), "the vector path did not run"
        # find_similar is two statements (the index search, then its filter) per item.
        assert len(large) <= len(small) + 2 * (60 - 5) + 2, f"{len(small)} statements for 5 payees but {len(large)} for 60"

    def test_unexpected_errors_in_the_similar_search_are_logged(self, client, conn, caplog):
        _pay(conn, "q", "CHAI WALA", "Shopping", source="llm", confidence=0.7)
        with patch("finance_copilot.pipeline.suggestions.stored_embeddings", side_effect=RuntimeError("boom")), \
                caplog.at_level("WARNING", logger="finance_copilot.pipeline.suggestions"):
            assert _ranked(_suggestions(client)) == [("Shopping", None)]
        assert any("boom" in r.getMessage() and r.levelname == "WARNING" for r in caplog.records)


class TestPayeeAndNote:
    def test_an_item_carries_the_payee_and_the_note_the_user_typed(self, client, conn):
        _pay(conn, "q", "CHAI WALA")
        [item] = client.get("/api/annotations/review-queue").json()
        assert item["payee"] == "CHAI WALA"
        assert item["note"] == "Tea money"

    def test_boilerplate_notes_are_dropped(self, client, conn):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key) "
            "VALUES ('q', 's', '2026-06-01', 100, 'debit', 'UPI/CHAI WALA/123456789012/UPI', 'CHAI WALA')"
        )
        conn.commit()
        [item] = client.get("/api/annotations/review-queue").json()
        assert item["note"] is None


def _donors(n, category, source="manual", **extra):
    return [{"transaction_id": f"d{i}", "category": category, "source": source, "distance": 0.1,
             "similarity": 0.9} | extra for i in range(n)]


class TestWhy:
    """A plain-language `why` per suggested answer, read from the stored trace.
    Never an error: a missing or malformed trace just has no `why`."""

    @staticmethod
    def _why(client, conn, trace, source="llm", label="Shopping", sub=None):
        import json

        _pay(conn, "q", "CHAI WALA", label, sub=sub, source=source, confidence=0.6)
        raw = trace if isinstance(trace, str) or trace is None else json.dumps(trace)
        conn.execute("UPDATE annotations SET reasoning = ? WHERE transaction_id = 'q'", (raw,))
        conn.commit()
        return _suggestions(client)[0].get("why")

    def test_the_models_own_reasoning_is_trimmed_to_two_sentences(self, client, conn):
        text = "It is a tea stall. Small amount paid by UPI. Tea is a food purchase. More words here."
        why = self._why(client, conn, {"stage": "llm", "final_confidence": 0.6, "llm_reasoning": text})
        assert why == "It is a tea stall. Small amount paid by UPI."

    def test_a_long_reasoning_is_cut_at_a_word(self, client, conn):
        text = "word " * 100
        why = self._why(client, conn, {"stage": "llm", "final_confidence": 0.6, "llm_reasoning": text})
        assert len(why) <= 243 and why.endswith("...")

    def test_neighbours_make_a_sentence_when_the_model_gave_none(self, client, conn):
        why = self._why(client, conn, {"stage": "rag_direct", "final_confidence": 0.9, "neighbours": _donors(4, "Food & Dining")},
                        source="rag_direct", label="Food & Dining", sub="Delivery")
        assert why == "4 similar transactions you categorised went under Food & Dining."

    def test_one_neighbour_reads_in_the_singular(self, client, conn):
        why = self._why(client, conn, {"stage": "rag_direct", "final_confidence": 0.9, "neighbours": _donors(1, "Shopping")},
                        source="rag_direct")
        assert why == "1 similar transaction you categorised went under Shopping."

    def test_the_counterparty_prior_makes_a_sentence(self, client, conn):
        trace = {"stage": "rag_prompted", "final_confidence": 0.7, "counterparty_prior_category": "Shopping",
                 "counterparty_prior_n": 5, "counterparty_prior_probability": 0.8}
        why = self._why(client, conn, trace, source="rag_prompted")
        assert why == "Your 5 earlier transactions to CHAI WALA were mostly Shopping."

    def test_a_prior_for_another_category_says_nothing(self, client, conn):
        trace = {"stage": "llm", "final_confidence": 0.7, "counterparty_prior_category": "Health", "counterparty_prior_n": 5}
        assert self._why(client, conn, trace) is None

    @pytest.mark.parametrize(
        ("stage", "source", "text"),
        [
            ("learned_rule", "learned_rule", "You have categorised this payee this way before."),
            ("rule", "rule", "Matches one of the built-in payee patterns."),
            ("user_rule", "user_rule", "Matches a rule you wrote."),
        ],
    )
    def test_rule_stages_use_plain_wording(self, client, conn, stage, source, text):
        from finance_copilot.pipeline.suggestions import why_from_trace

        item = {"category": "Shopping", "subcategory": None}
        assert why_from_trace({"stage": stage, "final_confidence": 1.0}, item) == text

    def test_an_llm_trace_with_nothing_to_say_has_no_why(self, client, conn):
        assert self._why(client, conn, {"stage": "llm", "final_confidence": 0.5}) is None

    @pytest.mark.parametrize("trace", [None, "", "not json", "[1, 2]", "7", '{"stage": 3}', '{"llm_reasoning": 5}', "{}"])
    def test_a_missing_or_malformed_trace_has_no_why_and_no_error(self, client, conn, trace):
        assert self._why(client, conn, trace) is None

    def test_a_blank_reasoning_falls_through_to_the_next_source(self, client, conn):
        trace = {"stage": "rag_direct", "final_confidence": 0.9, "llm_reasoning": "   ", "neighbours": _donors(3, "Shopping")}
        assert self._why(client, conn, trace, source="rag_direct").startswith("3 similar transactions")

    def test_the_why_never_names_a_stage_or_a_percentage(self, client, conn):
        trace = {"stage": "rag_prompted", "final_confidence": 0.62, "neighbours": _donors(3, "Shopping"), "best_similarity": 0.93}
        why = self._why(client, conn, trace, source="rag_prompted")
        assert "%" not in why and "rag" not in why.lower() and "llm" not in why.lower()

    def test_the_why_is_available_with_dev_mode_off(self, client, conn):
        from finance_copilot.db.queries.app_settings import get_dev_mode

        assert get_dev_mode(conn) is False
        trace = {"stage": "llm", "final_confidence": 0.6, "llm_reasoning": "Tea stall."}
        assert self._why(client, conn, trace) == "Tea stall."

    def test_only_the_cards_own_guess_carries_a_why(self, client, conn):
        _history(conn, "CHAI WALA", "Health", 3)
        self._why(client, conn, {"stage": "llm", "final_confidence": 0.6, "llm_reasoning": "Tea stall."})
        got = _suggestions(client)
        assert [("why" in s) for s in got] == [False, True]

    def test_guess_reasons_carry_no_percentage_or_stage_name(self):
        from finance_copilot.pipeline.suggestions import _guess_reason

        for source in ("llm", "model", "rag_prompted", "rag_direct", "learned_rule", "policy", "user_rule", "imported", "x"):
            reason = _guess_reason({"source": source, "confidence": 0.62})
            assert "%" not in reason and "AI guess" not in reason and "RAG" not in reason


class TestWhyFiltersTheModelsWords:
    """The model's free text reaches the card only as clean sentences."""

    ITEM = {"category": "Food & Dining", "subcategory": "Food Delivery", "payee": "SWIGGY"}

    @staticmethod
    def _llm(text, **extra):
        return {"stage": "llm", "final_confidence": 0.6, "llm_reasoning": text} | extra

    @pytest.mark.parametrize(
        "text",
        [
            "The amount of Rs. 450.50 to Swiggy suggests food delivery.",
            "Paid 1,250.00 via UPI to ZOMATO LTD (confidence 0.85).",
            "Exact merchant match, unambiguous category (0.95). Matches the provided examples.",
            "The transaction UPI/BUNDL TECH/412345678901/Payment from Ph is Swiggy's legal entity.",
            "Based on the retrieved similar transactions, the majority is Food.",
            "The embedding score is high. The prompt said so. The model agrees. A neighbour matched. RAG and LLM agree.",
            "Costs 95% less. Priced at \u20b9300.",
            "It is a tea stall that was cut off in the mid...",
        ],
    )
    def test_a_sentence_with_a_number_or_machinery_never_reaches_the_card(self, text):
        from finance_copilot.pipeline.suggestions import why_from_trace

        assert why_from_trace(self._llm(text), self.ITEM) is None

    def test_a_clean_sentence_survives_beside_a_dirty_one(self):
        from finance_copilot.pipeline.suggestions import why_from_trace

        text = "Swiggy is a food delivery app. The amount was Rs. 450 (confidence 0.8). Orders are meals."
        assert why_from_trace(self._llm(text), self.ITEM) == "Swiggy is a food delivery app. Orders are meals."

    def test_abbreviations_do_not_split_a_sentence(self):
        from finance_copilot.pipeline.suggestions import why_from_trace

        text = "The payee is a v. common merchant i.e. a cafe. It sells coffee. Third sentence here."
        assert why_from_trace(self._llm(text), self.ITEM) == "The payee is a v. common merchant i.e. a cafe. It sells coffee."

    def test_a_cut_last_sentence_is_dropped(self):
        from finance_copilot.pipeline.suggestions import why_from_trace

        text = "Swiggy delivers food. It is a popular app and the order was placed late at ni..."
        assert why_from_trace(self._llm(text), self.ITEM) == "Swiggy delivers food."

    def test_nothing_clean_falls_back_to_the_trace_built_sentence(self):
        from finance_copilot.pipeline.suggestions import why_from_trace

        trace = self._llm("Paid 450 to Swiggy.", neighbours=_donors(2, "Food & Dining"))
        assert why_from_trace(trace, self.ITEM) == "2 similar transactions you categorised went under Food & Dining."

    def test_model_words_are_skipped_when_a_gate_rewrote_the_label(self):
        from finance_copilot.pipeline.suggestions import why_from_trace

        item = {"category": "Transfers", "subcategory": "Peer Transfer"}
        trace = self._llm("Payment to a person with the same name, so a self transfer.",
                          caps_applied=["self_transfer_unverified"], calibration_bucket="llm/Self Transfers")
        assert why_from_trace(trace, item) is None

    def test_model_words_are_skipped_when_the_shown_category_is_not_the_models(self):
        from finance_copilot.pipeline.suggestions import why_from_trace

        trace = self._llm("It is a hospital bill.", calibration_bucket="llm/Health")
        assert why_from_trace(trace, self.ITEM) is None
        ok = self._llm("It is a food order.", calibration_bucket="llm/Food & Dining")
        assert why_from_trace(ok, self.ITEM) == "It is a food order."

    def test_only_the_users_own_agreeing_neighbours_are_counted(self):
        from finance_copilot.pipeline.suggestions import why_from_trace

        neighbours = [
            *_donors(1, "Food & Dining"),
            {"transaction_id": "b", "category": "Shopping", "source": "manual", "distance": .1, "similarity": .9},
            {"transaction_id": "c", "category": "Food & Dining", "source": "llm", "distance": .1, "similarity": .9},
            {"transaction_id": "e", "category": "Food & Dining", "source": "manual", "distance": .5, "similarity": .5,
             "below_floor": True},
        ]
        trace = {"stage": "rag_direct", "final_confidence": 0.4, "neighbours": neighbours}
        assert why_from_trace(trace, self.ITEM) == "1 similar transaction you categorised went under Food & Dining."

    def test_without_a_counted_neighbour_the_next_sentence_kind_is_used(self):
        from finance_copilot.pipeline.suggestions import why_from_trace

        trace = {"stage": "rag_direct", "final_confidence": 0.4, "evidence_count": 4,
                 "neighbours": _donors(3, "Shopping") + _donors(1, "Food & Dining", source="llm"),
                 "counterparty_prior_category": "Food & Dining", "counterparty_prior_n": 3}
        assert why_from_trace(trace, self.ITEM) == "Your 3 earlier transactions to SWIGGY were mostly Food & Dining."

    def test_a_subcategory_is_named_only_when_every_donor_carries_it(self):
        from finance_copilot.pipeline.suggestions import why_from_trace

        item = self.ITEM
        yes = {"stage": "rag_direct", "final_confidence": .9,
               "neighbours": _donors(2, "Food & Dining", subcategory="Food Delivery")}
        assert why_from_trace(yes, item) == "2 similar transactions you categorised went under Food & Dining > Food Delivery."


class TestWhyDoesNotRepeatTheReason:
    @pytest.mark.parametrize("source", ["learned_rule"])
    def test_a_rule_card_shows_no_why_beside_its_reason(self, client, conn, source):
        got = TestWhy._why(client, conn, {"stage": source, "final_confidence": 1.0}, source=source)
        assert got is None

    def test_a_built_in_rule_card_keeps_its_why(self, client, conn):
        got = TestWhy._why(client, conn, {"stage": "rule", "final_confidence": 1.0}, source="rule")
        assert got == "Matches one of the built-in payee patterns."
