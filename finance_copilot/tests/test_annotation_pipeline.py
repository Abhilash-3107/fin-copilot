"""Tests for embedding + retrieval + annotation pipeline integration."""
from __future__ import annotations

import json
import sqlite3
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from finance_copilot.config import settings
from finance_copilot.db.connection import init_db
from finance_copilot.db.queries.annotations import get_annotation_by_transaction
from finance_copilot.pipeline.rules import apply_rules

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_conn() -> sqlite3.Connection:
    """In-memory SQLite with schema applied."""
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    init_db(conn)
    return conn


def _insert_statement(conn: sqlite3.Connection, stmt_id: str = "stmt_01") -> str:
    conn.execute(
        "INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES (?, ?, ?, ?)",
        (stmt_id, "test", "1", "2026-01"),
    )
    conn.commit()
    return stmt_id


def _insert_txn(
    conn: sqlite3.Connection,
    txn_id: str,
    description: str,
    upi_note: str = "",
    stmt_id: str = "stmt_01",
    amount: float = 100.0,
    debit_credit: str = "debit",
) -> dict:
    from finance_copilot.pipeline.counterparty import normalize_identity
    upi_meta = json.dumps({"note": upi_note}) if upi_note else None
    conn.execute(
        """INSERT INTO transactions
           (id, statement_id, txn_date, amount, debit_credit, raw_description, upi_meta, counterparty_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        (txn_id, stmt_id, "2026-01-15", amount, debit_credit, description, upi_meta, normalize_identity(description)),
    )
    conn.commit()
    return {"id": txn_id, "raw_description": description, "upi_meta": upi_meta,
            "amount": amount, "debit_credit": debit_credit, "txn_date": "2026-01-15"}


# ---------------------------------------------------------------------------
# Rule engine tests
# ---------------------------------------------------------------------------

class TestRuleEngine:
    def test_swiggy_matches(self):
        txn = {"id": "t1", "raw_description": "UPI/Swiggy/payment", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Food & Dining"
        assert result.subcategory == "Food Delivery"
        assert result.merchant == "Swiggy"

    def test_amazon_matches(self):
        txn = {"id": "t2", "raw_description": "AMAZON PAYMENTS INDIA", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Shopping"

    def test_unknown_returns_none(self):
        txn = {"id": "t3", "raw_description": "Some random description XYZ", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is None

    def test_case_insensitive(self):
        txn = {"id": "t4", "amount": 100.0, "raw_description": "ZOMATO ORDER PAYMENT", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.merchant == "Zomato"

    def test_upi_note_matching(self):
        txn = {
            "id": "t5",
            "raw_description": "UPI transfer", "debit_credit": "debit",
            "upi_meta": json.dumps({"note": "swiggy food order"}),
        }
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Food & Dining"

    def test_confidence_is_095(self):
        txn = {"id": "t6", "raw_description": "Netflix subscription", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.confidence == 0.95

    def test_source_is_rule(self):
        txn = {"id": "t7", "raw_description": "Uber ride payment", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.source == "rule"

    def test_interest_paid_matches_despite_closing_balance_text(self):
        txn = {
            "id": "t-int",
            "raw_description": "Int.Pd:9001234321:01-01-2026 to 31-03-2026 Closing Balance", "debit_credit": "credit",
            "upi_meta": None,
        }
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Income"
        assert result.subcategory == "Interest & Dividends"

    def test_opening_balance_has_no_rule(self):
        # Balance-artifact rows are folded into statement metadata at ingest and
        # never reach annotation; no rule should exist to label them as income.
        txn = {"id": "t-ob", "raw_description": "OPENING BALANCE ...", "debit_credit": "debit", "upi_meta": None}
        assert apply_rules(txn) is None

    def test_irctc_maps_to_travel(self):
        txn = {"id": "t8", "raw_description": "IRCTC ticket booking", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Travel"
        assert result.subcategory == "Train"

    def test_salary_matches_raw_description(self):
        txn = {"id": "t9", "raw_description": "SAL CREDIT ACME CORP", "debit_credit": "credit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Income"

    def test_tags_populated(self):
        txn = {"id": "t10", "raw_description": "Netflix subscription", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert "ott" in result.tags


# ---------------------------------------------------------------------------
# Rule false-positive corpus: substrings that used to fire word-boundary-less
# ---------------------------------------------------------------------------

class TestRuleFalsePositives:
    @pytest.mark.parametrize("description", [
        "INSURANCE PREMIUM COLLECTION AXA",   # 'premium' must not match 'emi'
        "ACCOUNT INFO UPDATE CHARGE",         # 'info' must not match 'nfo'
        "GRANOLA BARS SUPERSTORE",            # 'granola' must not match 'ola'
        "COCA COLA BEVERAGES",                # 'cola' must not match 'ola'
        "NAVI TECHNOLOGIES PAYMENT",          # 'navi' must not match 'vi'
        "COMMITMENT FEE CHARGED",             # 'commitment' must not match 'mmt'
        "REPUBLIC DAY OFFER CASHBACK",        # 'republic' must not match 'lic'
        "PINOLA RESTAURANT BILL",             # 'pinola' must not match 'ola'
    ])
    def test_no_substring_false_positive(self, description):
        txn = {"id": "fp", "raw_description": description, "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        wrong = {"Loan EMI", "Mutual Fund SIP", "Cab & Auto", "Mobile Recharge"}
        assert result is None or result.subcategory not in wrong, (
            f"{description!r} falsely matched {result.category}/{result.subcategory}"
        )

    @pytest.mark.parametrize("description,expected_subcategory", [
        ("HOME LOAN EMI DEBIT", "Loan EMI"),
        ("MUTUAL FUND NFO SUBSCRIPTION", "Mutual Fund SIP"),
        ("OLA RIDE 1234", "Cab & Auto"),
        ("OLACABS BANGALORE", "Cab & Auto"),
        ("VI RECHARGE 299", "Mobile Recharge"),
        ("LIC PREMIUM PAYMENT", "Insurance Premium"),
        ("MMT*FLIGHT BOOKING", None),  # MakeMyTrip rule has no subcategory
    ])
    def test_word_boundary_still_matches(self, description, expected_subcategory):
        txn = {"id": "tp", "raw_description": description, "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None, f"{description!r} should match a rule"
        assert result.subcategory == expected_subcategory


# ---------------------------------------------------------------------------
# LLM client tests (mocked httpx)
# ---------------------------------------------------------------------------

class TestInsecureKeyTransport:
    """4.10: refuse to send a BYOM key over cleartext http to a remote host."""

    def _set(self, monkeypatch, **kw):
        from finance_copilot.config import settings
        for k, v in kw.items():
            monkeypatch.setattr(settings, k, v)

    def test_http_remote_with_key_is_insecure(self, monkeypatch):
        from finance_copilot.pipeline.llm import insecure_key_transport
        self._set(monkeypatch, llm_provider="openai", llm_api_key="sk-x",
                  llm_base_url="http://api.example.com/v1")
        assert insecure_key_transport() is True

    def test_https_remote_is_fine(self, monkeypatch):
        from finance_copilot.pipeline.llm import insecure_key_transport
        self._set(monkeypatch, llm_provider="openai", llm_api_key="sk-x",
                  llm_base_url="https://api.example.com/v1")
        assert insecure_key_transport() is False

    def test_http_localhost_is_fine(self, monkeypatch):
        from finance_copilot.pipeline.llm import insecure_key_transport
        self._set(monkeypatch, llm_provider="openai", llm_api_key="sk-x",
                  llm_base_url="http://localhost:1234/v1")
        assert insecure_key_transport() is False

    def test_no_key_is_fine(self, monkeypatch):
        from finance_copilot.pipeline.llm import insecure_key_transport
        self._set(monkeypatch, llm_provider="openai", llm_api_key="",
                  llm_base_url="http://api.example.com/v1")
        assert insecure_key_transport() is False

    def test_request_builder_refuses_insecure(self, monkeypatch):
        from finance_copilot.pipeline.llm import _build_provider_request
        self._set(monkeypatch, llm_provider="openai", llm_api_key="sk-x",
                  llm_model="gpt-4o-mini", llm_base_url="http://api.example.com/v1")
        with pytest.raises(ValueError, match="cleartext http"):
            _build_provider_request([{"role": "user", "content": "x"}], ["Food & Dining"])


class TestLLMClient:
    def _valid_response_payload(self) -> dict:
        content = json.dumps({
            "category": "Food & Dining",
            "subcategory": "Restaurants",
            "merchant": "Local Eatery",
            "tags": ["food"],
            "confidence": 0.8,
        })
        return {"message": {"content": content}}

    def test_valid_response_parsed(self):
        from finance_copilot.pipeline.llm import AnnotationResponse, annotate_transaction_llm

        txn = {"id": "t1", "raw_description": "Some restaurant", "upi_meta": None,
               "amount": 500, "debit_credit": "debit", "txn_date": "2026-01-15"}
        categories = ["Food & Dining > Restaurants"]

        mock_resp = MagicMock()
        mock_resp.json.return_value = self._valid_response_payload()
        mock_resp.raise_for_status = MagicMock()

        with patch("httpx.post", return_value=mock_resp):
            result = annotate_transaction_llm(txn, categories)

        assert result is not None
        assert isinstance(result, AnnotationResponse)
        assert result.category == "Food & Dining"
        assert result.confidence == 0.8

    def test_invalid_json_returns_none_after_retries(self):
        from finance_copilot.pipeline.llm import annotate_transaction_llm

        txn = {"id": "t1", "raw_description": "mystery", "upi_meta": None,
               "amount": 100, "debit_credit": "debit", "txn_date": "2026-01-15"}

        mock_resp = MagicMock()
        mock_resp.json.return_value = {"message": {"content": "not json at all !!"}}
        mock_resp.raise_for_status = MagicMock()

        with patch("httpx.post", return_value=mock_resp), patch("time.sleep"):
            result = annotate_transaction_llm(txn, ["Food & Dining"], max_retries=2)

        assert result is None

    def test_http_error_raises_unavailable(self):
        """A provider error is about the provider, not this row: it raises so a
        batch can stop calling it (see TestLLMTransportRetries)."""
        import httpx as _httpx

        from finance_copilot.pipeline.llm import LLMUnavailableError, annotate_transaction_llm

        txn = {"id": "t1", "raw_description": "error case", "upi_meta": None,
               "amount": 100, "debit_credit": "debit", "txn_date": "2026-01-15"}

        with patch("httpx.post", side_effect=_httpx.HTTPError("connection refused")), \
             patch("time.sleep"), pytest.raises(LLMUnavailableError):
            annotate_transaction_llm(txn, ["Food & Dining"], max_retries=1)

    def test_read_timeout_fails_the_row_not_the_provider(self):
        """Connected but slow can be this row alone, so it's a timeout for the
        row (the run's guard stops after a couple in a row), not an outage."""
        import httpx as _httpx

        from finance_copilot.pipeline.llm import (
            LLMTimeout,
            LLMUnavailableError,
            annotate_transaction_llm,
        )

        txn = {"id": "t1", "raw_description": "slow response", "upi_meta": None,
               "amount": 100, "debit_credit": "debit", "txn_date": "2026-01-15"}

        with patch("httpx.post", side_effect=_httpx.ReadTimeout("timeout")) as p, \
             patch("time.sleep"), pytest.raises(LLMTimeout, match="no answer within the time limit") as exc:
            annotate_transaction_llm(txn, ["Food & Dining"], max_retries=0)
        assert not isinstance(exc.value, LLMUnavailableError)
        assert p.call_count == 3  # still retried: a cold model load often answers on the next try


# ---------------------------------------------------------------------------
# Pipeline integration tests (in-memory SQLite, mocked LLM)
# ---------------------------------------------------------------------------

class TestAutoAnnotatePipeline:
    def setup_method(self):
        self.conn = _make_conn()
        _insert_statement(self.conn)

    def teardown_method(self):
        self.conn.close()

    def test_rule_only_path(self):
        from finance_copilot.pipeline.annotate import auto_annotate

        _insert_txn(self.conn, "t1", "Swiggy food order")
        result = auto_annotate(self.conn)

        assert result.rule_matched == 1
        assert result.llm_annotated == 0
        assert result.total_processed == 1
        assert result.already_annotated == 0

    def test_annotations_persisted(self):
        from finance_copilot.pipeline.annotate import auto_annotate

        _insert_txn(self.conn, "t2", "Netflix subscription")
        auto_annotate(self.conn)

        ann = get_annotation_by_transaction(self.conn, "t2")
        assert ann is not None
        assert ann["category"] == "Entertainment"

    def test_llm_fallback_path(self):
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        _insert_txn(self.conn, "t3", "unknown vendor xyz 12345")

        llm_result = AnnotationResponse(
            category="Shopping",
            subcategory="General Retail",
            merchant="Unknown Vendor",
            tags=["shopping"],
            confidence=0.7,
        )

        # RAG embedding unavailable → falls through to plain LLM
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("unavailable")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            result = auto_annotate(self.conn)

        assert result.llm_annotated == 1
        assert result.rule_matched == 0
        ann = get_annotation_by_transaction(self.conn, "t3")
        assert ann is not None
        assert ann["category"] == "Shopping"

    def test_llm_failure_counted(self):
        from finance_copilot.pipeline.annotate import auto_annotate

        _insert_txn(self.conn, "t4", "completely unknown merchant 99999")

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("unavailable")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=None):
            result = auto_annotate(self.conn)

        assert result.llm_failed == 1
        assert result.llm_annotated == 0
        assert get_annotation_by_transaction(self.conn, "t4") is None

    def test_skip_already_annotated(self):
        from finance_copilot.db.queries.annotations import insert_annotation
        from finance_copilot.models.annotation import Annotation
        from finance_copilot.pipeline.annotate import auto_annotate

        _insert_txn(self.conn, "t5", "Amazon shopping")
        existing = Annotation(
            transaction_id="t5",
            category="Shopping",
            subcategory="Online Shopping",
            confidence=1.0,
            source="manual",
        )
        insert_annotation(self.conn, existing)
        self.conn.commit()

        result = auto_annotate(self.conn)
        assert result.already_annotated == 1
        assert result.total_processed == 0

    def test_low_confidence_counted(self):
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        _insert_txn(self.conn, "t6", "mystery transaction")

        llm_result = AnnotationResponse(
            category="Uncategorized",
            confidence=0.3,  # below default threshold of 0.85
        )

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("unavailable")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            result = auto_annotate(self.conn)

        assert result.low_confidence == 1

    def test_low_confidence_follows_the_stored_review_bar(self):
        """The count that reaches the Upload page is the one Teach Me uses: the
        bar the user set in Settings, not the config default."""
        from finance_copilot.db.queries.app_settings import set_confidence_threshold
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        _insert_txn(self.conn, "t6b", "mystery transaction two")
        set_confidence_threshold(self.conn, 0.3)
        self.conn.commit()
        llm_result = AnnotationResponse(category="Shopping", subcategory="General Retail", confidence=0.7)

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("unavailable")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            result = auto_annotate(self.conn)

        # 0.7 is below the config default (0.85) but above the bar the user set.
        assert result.low_confidence == 0

    def test_a_confident_uncategorized_answer_is_not_sorted(self, monkeypatch):
        from finance_copilot.db.queries.app_settings import set_confidence_threshold
        monkeypatch.setattr(settings, "confidence_threshold", 0.3)
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        _insert_txn(self.conn, "t6c", "mystery transaction three")
        set_confidence_threshold(self.conn, 0.3)
        self.conn.commit()
        llm_result = AnnotationResponse(category="Uncategorized", confidence=0.99)

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("unavailable")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            result = auto_annotate(self.conn)

        assert result.low_confidence == 1

    def test_filter_by_statement_id(self):
        from finance_copilot.pipeline.annotate import auto_annotate

        _insert_statement(self.conn, "stmt_02")
        _insert_txn(self.conn, "t7", "Zomato order", stmt_id="stmt_01")
        _insert_txn(self.conn, "t8", "Uber ride", stmt_id="stmt_02")

        result = auto_annotate(self.conn, statement_id="stmt_01")
        assert result.total_processed == 1

    def test_filter_by_transaction_ids(self):
        from finance_copilot.pipeline.annotate import auto_annotate

        _insert_txn(self.conn, "t9", "Swiggy food")
        _insert_txn(self.conn, "t10", "Zomato order")

        result = auto_annotate(self.conn, transaction_ids=["t9"])
        assert result.total_processed == 1
        assert result.rule_matched == 1


# ---------------------------------------------------------------------------
# API endpoint test
# ---------------------------------------------------------------------------

class TestAutoAnnotateEndpoint:
    def setup_method(self):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.main import app

        self.conn = _make_conn()
        _insert_statement(self.conn)

        app.dependency_overrides[api_get_db] = lambda: self.conn
        self.client = TestClient(app)

    def teardown_method(self):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.main import app

        app.dependency_overrides.pop(api_get_db, None)
        self.conn.close()

    def test_returns_auto_annotate_result_shape(self):
        response = self.client.post("/api/annotations/auto-annotate", json={})
        assert response.status_code == 200
        data = response.json()
        for key in ("total_processed", "rule_matched", "rag_direct_annotated",
                    "rag_prompted_annotated", "llm_annotated",
                    "llm_failed", "low_confidence", "already_annotated"):
            assert key in data, f"missing key: {key}"

    def test_rule_match_reflected_in_response(self):
        _insert_txn(self.conn, "api_t1", "Netflix subscription")

        response = self.client.post("/api/annotations/auto-annotate", json={})
        assert response.status_code == 200
        data = response.json()
        assert data["rule_matched"] == 1
        assert data["total_processed"] == 1


# ---------------------------------------------------------------------------
# Embed text builder tests
# ---------------------------------------------------------------------------

class TestBuildEmbedText:
    def test_basic(self):
        # Amount is deliberately excluded - it's per-transaction noise that
        # dilutes the merchant signal the retriever depends on.
        from finance_copilot.pipeline.embed import build_embed_text
        txn = {"debit_credit": "debit", "amount": 500.0,
               "raw_description": "SWIGGY ORDER", "counterparty_key": None, "upi_meta": None}
        result = build_embed_text(txn)
        # Lowercased: nomic-embed-text mangles ALL-CAPS bank text.
        assert result == "debit swiggy order"

    def test_with_upi_note(self):
        from finance_copilot.pipeline.embed import build_embed_text
        txn = {"debit_credit": "debit", "amount": 500.0,
               "raw_description": "UPI TRANSFER", "counterparty_key": None,
               "upi_meta": json.dumps({"note": "food order"})}
        result = build_embed_text(txn)
        assert "food order" in result
        assert "500.0" not in result  # amount no longer embedded

    def test_missing_upi_note_key(self):
        from finance_copilot.pipeline.embed import build_embed_text
        txn = {"debit_credit": "credit", "amount": 10000.0,
               "raw_description": "SALARY CREDIT", "counterparty_key": None,
               "upi_meta": json.dumps({"note": None})}
        result = build_embed_text(txn)
        assert result == "credit salary credit"

    def test_strips_upi_reference(self):
        # The rotating numeric ref must be dropped so two visits to the same
        # merchant embed identically.
        from finance_copilot.pipeline.embed import build_embed_text
        a = {"debit_credit": "debit", "amount": 228.0,
             "raw_description": "UPI/SUNRISEC tucksh/400200079190/UPI", "counterparty_key": 'SUNRISEC TUCKSH', "upi_meta": None}
        b = {"debit_credit": "debit", "amount": 805.0,
             "raw_description": "UPI/SUNRISEC tucksh/400200055433/UPI", "counterparty_key": 'SUNRISEC TUCKSH', "upi_meta": None}
        assert build_embed_text(a) == build_embed_text(b) == "debit upi/sunrisec tucksh"

    def test_keeps_meaningful_upi_note(self):
        from finance_copilot.pipeline.embed import build_embed_text
        txn = {"debit_credit": "debit", "amount": 300.0,
               "raw_description": "UPI/ADITYA KUMAR RO/400200095028/movie tickets", "counterparty_key": 'ADITYA KUMAR RO',
               "upi_meta": None}
        assert build_embed_text(txn) == "debit upi/aditya kumar ro/movie tickets"

    def test_non_upi_description_untouched(self):
        from finance_copilot.pipeline.embed import build_embed_text
        txn = {"debit_credit": "debit", "amount": 100.0,
               "raw_description": "PCD/4321/ETERNAL LIMITED/GURGAON180226/16:21", "counterparty_key": None,
               "upi_meta": None}
        assert build_embed_text(txn) == "debit pcd/4321/eternal limited/gurgaon180226/16:21"


# ---------------------------------------------------------------------------
# Few-shot prompt builder tests
# ---------------------------------------------------------------------------

class TestFewShotPrompt:
    def test_prompt_includes_examples(self):
        from finance_copilot.pipeline.llm import _build_fewshot_user_prompt
        txn = {"id": "t1", "raw_description": "food delivery", "upi_meta": None,
               "amount": 500, "debit_credit": "debit", "txn_date": "2026-01-15"}
        examples = [{
            "raw_description": "Swiggy order", "upi_note": "",
            "amount": 450, "debit_credit": "debit",
            "category": "Food & Dining", "subcategory": "Food Delivery",
            "merchant": "Swiggy",
        }]
        result = _build_fewshot_user_prompt(txn, ["Food & Dining"], examples)
        assert "Example 1:" in result
        assert "Swiggy" in result
        assert "Now classify this transaction:" in result
        assert "food delivery" in result

    def test_prompt_shows_category_subcategory(self):
        from finance_copilot.pipeline.llm import _build_fewshot_user_prompt
        txn = {"id": "t1", "raw_description": "some txn", "upi_meta": None,
               "amount": 100, "debit_credit": "debit", "txn_date": "2026-01-15"}
        examples = [{
            "raw_description": "IRCTC booking", "upi_note": "",
            "amount": 800, "debit_credit": "debit",
            "category": "Travel", "subcategory": "Train", "merchant": "IRCTC",
        }]
        result = _build_fewshot_user_prompt(txn, ["Travel"], examples)
        assert "Travel > Train" in result

    def test_empty_examples_still_renders_transaction(self):
        from finance_copilot.pipeline.llm import _build_fewshot_user_prompt
        txn = {"id": "t1", "raw_description": "mystery", "upi_meta": None,
               "amount": 100, "debit_credit": "debit", "txn_date": "2026-01-15"}
        result = _build_fewshot_user_prompt(txn, ["Uncategorized"], [])
        assert "mystery" in result

    def test_prompt_includes_majority_hint_and_guardrail(self):
        from finance_copilot.pipeline.llm import _build_fewshot_user_prompt
        txn = {"id": "t1", "raw_description": "UPI/UNKNOWN NAME/123/UPI", "upi_meta": None,
               "amount": 100, "debit_credit": "debit", "txn_date": "2026-01-15"}
        examples = [{
            "raw_description": "UPI/DRIVER/1/UPI", "upi_note": "",
            "amount": 100, "debit_credit": "debit",
            "category": "Transport", "subcategory": "Cab & Auto", "merchant": None,
        }]
        result = _build_fewshot_user_prompt(
            txn, ["Transport"], examples, majority_category="Transport", majority_count=4
        )
        # Agreement hint surfaces the count and category explicitly
        assert "4 of the examples" in result
        assert "Transport" in result
        # Guardrail discourages off-example categories
        assert "Prefer a category that appears among the examples" in result

    def test_prompt_omits_hint_when_no_majority(self):
        from finance_copilot.pipeline.llm import _build_fewshot_user_prompt
        txn = {"id": "t1", "raw_description": "some txn", "upi_meta": None,
               "amount": 100, "debit_credit": "debit", "txn_date": "2026-01-15"}
        examples = [{
            "raw_description": "x", "upi_note": "", "amount": 1, "debit_credit": "debit",
            "category": "Shopping", "subcategory": None, "merchant": None,
        }]
        result = _build_fewshot_user_prompt(txn, ["Shopping"], examples)
        # No "N of the examples" hint line, but the guardrail still appears
        assert "of the examples above were categorized" not in result
        assert "Prefer a category that appears among the examples" in result


# ---------------------------------------------------------------------------
# RAG pipeline integration tests
# ---------------------------------------------------------------------------

class TestRAGPipeline:
    def setup_method(self):
        self.conn = _make_conn()
        _insert_statement(self.conn)

    def teardown_method(self):
        self.conn.close()

    def _insert_donor(self, txn_id: str, description: str, category: str,
                      subcategory: str | None = None, merchant: str | None = None) -> None:
        """Insert a transaction + annotation to act as a RAG donor."""
        from finance_copilot.db.queries.annotations import insert_annotation
        from finance_copilot.models.annotation import Annotation
        _insert_txn(self.conn, txn_id, description)
        insert_annotation(self.conn, Annotation(
            transaction_id=txn_id,
            category=category,
            subcategory=subcategory,
            merchant=merchant,
            confidence=0.95,
            source="rule",
        ))
        self.conn.commit()

    def test_rag_direct_copies_annotation(self):
        """When cosine similarity >= rag_direct_threshold, annotation is copied directly."""
        from finance_copilot.pipeline.annotate import auto_annotate

        self._insert_donor("donor_1", "Swiggy food order", "Food & Dining", "Food Delivery", "Swiggy")
        _insert_txn(self.conn, "target_1", "unknown food delivery app")

        mock_vec = [0.1] * 768
        # distance=0.05 → similarity=0.95 (above 0.92 threshold)
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=[
                 {"transaction_id": "donor_1", "distance": 0.05},
             ]):
            result = auto_annotate(self.conn, transaction_ids=["target_1"])

        assert result.rag_direct_annotated == 1
        assert result.rag_prompted_annotated == 0
        ann = get_annotation_by_transaction(self.conn, "target_1")
        assert ann is not None
        assert ann["source"] == "rag_direct"
        assert ann["category"] == "Food & Dining"
        assert ann["confidence"] == pytest.approx(0.95)

    def test_rag_prompted_uses_llm_with_examples(self):
        """When similarity is below direct threshold, LLM is called with few-shot examples."""
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        self._insert_donor("donor_2", "Some shop transaction", "Shopping")
        _insert_txn(self.conn, "target_2", "ambiguous merchant name")

        mock_vec = [0.1] * 768
        llm_result = AnnotationResponse(
            category="Shopping", subcategory="General Retail",
            merchant=None, tags=["shopping"], confidence=0.75,
        )
        # distance=0.15 → similarity=0.85 (below 0.92 threshold)
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=[
                 {"transaction_id": "donor_2", "distance": 0.15},
             ]), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm_with_examples", return_value=llm_result):
            result = auto_annotate(self.conn, transaction_ids=["target_2"])

        assert result.rag_prompted_annotated == 1
        assert result.rag_direct_annotated == 0
        ann = get_annotation_by_transaction(self.conn, "target_2")
        assert ann is not None
        assert ann["source"] == "rag_prompted"

    def test_embedding_unavailable_falls_through_to_plain_llm(self):
        """When embedding service is down, pipeline falls through to plain LLM."""
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        _insert_txn(self.conn, "target_3", "mystery transaction xyz")
        llm_result = AnnotationResponse(category="Uncategorized", confidence=0.5)

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("connection refused")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            result = auto_annotate(self.conn, transaction_ids=["target_3"])

        assert result.llm_annotated == 1
        assert result.rag_direct_annotated == 0
        assert result.rag_prompted_annotated == 0

    def test_no_similar_results_falls_through_to_plain_llm(self):
        """When vec_items is empty, RAG finds nothing and plain LLM handles it."""
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        _insert_txn(self.conn, "target_4", "new unique merchant")
        mock_vec = [0.1] * 768
        llm_result = AnnotationResponse(category="Shopping", confidence=0.7)

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=[]), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            result = auto_annotate(self.conn, transaction_ids=["target_4"])

        assert result.llm_annotated == 1

    def test_rule_source_label_is_rule(self):
        """Rules now produce source='rule' instead of 'model'."""
        from finance_copilot.pipeline.annotate import auto_annotate

        _insert_txn(self.conn, "target_5", "Swiggy food order")
        result = auto_annotate(self.conn, transaction_ids=["target_5"])

        ann = get_annotation_by_transaction(self.conn, "target_5")
        assert ann["source"] == "rule"
        assert result.rule_matched == 1


# ---------------------------------------------------------------------------
# rag_prompted off-example backstop + majority hint
# ---------------------------------------------------------------------------

class TestRagPromptedOffExample:
    """The LLM should not get an auto-accepted pass for a category that none of
    the retrieved examples used (the 'invents Peer Transfer' failure)."""

    def setup_method(self):
        self.conn = _make_conn()
        _insert_statement(self.conn)

    def teardown_method(self):
        self.conn.close()

    def _insert_donor(self, txn_id, description, category, subcategory=None, source="manual"):
        from finance_copilot.db.queries.annotations import insert_annotation
        from finance_copilot.models.annotation import Annotation
        _insert_txn(self.conn, txn_id, description)
        insert_annotation(self.conn, Annotation(
            transaction_id=txn_id, category=category, subcategory=subcategory,
            confidence=0.95, source=source,
        ))
        self.conn.commit()

    def test_majority_category_helper(self):
        from finance_copilot.pipeline.annotate import _majority_category
        assert _majority_category([]) == (None, 0)
        assert _majority_category(["Transport", "Transport", "Food & Dining"]) == ("Transport", 2)

    def test_off_example_category_confidence_capped(self):
        """LLM returns 'Transfers' but no example was Transfers → confidence capped
        below threshold so it lands in the review queue rather than auto-accepted."""
        from finance_copilot.config import settings
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        # All donors are Transport - none are Transfers.
        for i in range(4):
            self._insert_donor(f"donor_t{i}", f"UPI/DRIVER {i}/1/UPI", "Transport", "Cab & Auto")
        _insert_txn(self.conn, "target_off", "UPI/UNKNOWN NAME/9/UPI")

        # LLM ignores the examples and picks Transfers (the prior-driven failure).
        llm_result = AnnotationResponse(category="Transfers", subcategory="Peer Transfer", confidence=0.9)
        mock_vec = [0.1] * 768
        similar = [{"transaction_id": f"donor_t{i}", "distance": 0.2} for i in range(4)]

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=similar), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm_with_examples", return_value=llm_result):
            result = auto_annotate(self.conn, transaction_ids=["target_off"])

        ann = get_annotation_by_transaction(self.conn, "target_off")
        assert ann is not None
        assert ann["source"] == "rag_prompted"
        assert ann["category"] == "Transfers"  # not overridden - just distrusted
        assert ann["confidence"] <= settings.rag_offexample_confidence_cap
        assert ann["confidence"] < settings.confidence_threshold
        assert result.low_confidence == 1

    def test_in_example_category_not_capped(self):
        """When the LLM picks a category present in the examples, normal dampening applies."""
        from finance_copilot.config import settings
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        for i in range(4):
            self._insert_donor(f"donor_in{i}", f"UPI/DRIVER {i}/1/UPI", "Transport", "Cab & Auto")
        _insert_txn(self.conn, "target_in", "UPI/SOME NAME/9/UPI")

        llm_result = AnnotationResponse(category="Transport", subcategory="Cab & Auto", confidence=0.9)
        mock_vec = [0.1] * 768
        similar = [{"transaction_id": f"donor_in{i}", "distance": 0.2} for i in range(4)]

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=similar), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm_with_examples", return_value=llm_result):
            auto_annotate(self.conn, transaction_ids=["target_in"])

        ann = get_annotation_by_transaction(self.conn, "target_in")
        assert ann is not None
        assert ann["category"] == "Transport"
        # 0.9 * rag dampen (0.92) = 0.828, well above the off-example cap of 0.5
        assert ann["confidence"] > settings.rag_offexample_confidence_cap

    def test_split_trusted_neighbors_deferred_to_review(self):
        """When trusted donors are split with no clear winner, confidence is capped
        below threshold so the txn routes to review (selective classification).

        Mirrors the real ROHIT YADAV case: a small UPI to an unknown name whose
        amount-neighbors are part Transport (cab), part Transfers (family)."""
        from finance_copilot.config import settings
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        # 2 trusted Transport + 2 trusted Transfers → no clear winner (50/50).
        self._insert_donor("d_cab1", "UPI/DRIVER A/1/UPI", "Transport", "Cab & Auto")
        self._insert_donor("d_cab2", "UPI/DRIVER B/2/UPI", "Transport", "Cab & Auto")
        self._insert_donor("d_fam1", "UPI/SIBLING/3/UPI", "Transfers", "Family")
        self._insert_donor("d_fam2", "UPI/COUSIN/4/UPI", "Transfers", "Family")
        _insert_txn(self.conn, "target_split", "UPI/UNKNOWN PERSON/9/UPI")

        # LLM picks Transfers (in examples, so off-example doesn't fire) AND is
        # itself unsure (raw conf below the defer ceiling) → genuinely undecidable.
        llm_result = AnnotationResponse(category="Transfers", subcategory="Family", confidence=0.7)
        mock_vec = [0.1] * 768
        similar = [
            {"transaction_id": "d_fam1", "distance": 0.20},
            {"transaction_id": "d_cab1", "distance": 0.21},
            {"transaction_id": "d_fam2", "distance": 0.22},
            {"transaction_id": "d_cab2", "distance": 0.23},
        ]
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=similar), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm_with_examples", return_value=llm_result):
            result = auto_annotate(self.conn, transaction_ids=["target_split"])

        ann = get_annotation_by_transaction(self.conn, "target_split")
        assert ann is not None
        assert ann["confidence"] <= settings.rag_defer_confidence_cap
        assert ann["confidence"] < settings.confidence_threshold
        assert result.low_confidence == 1

    def test_clear_trusted_majority_not_deferred(self):
        """A clear trusted majority (>= consensus floor) is not deferred."""
        from finance_copilot.config import settings
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        # 4 trusted Transport vs 0 others → unanimous, well above the floor.
        for i in range(4):
            self._insert_donor(f"d_clear{i}", f"UPI/DRIVER {i}/1/UPI", "Transport", "Cab & Auto")
        _insert_txn(self.conn, "target_clear2", "UPI/NAME/9/UPI")

        llm_result = AnnotationResponse(category="Transport", subcategory="Cab & Auto", confidence=0.7)
        mock_vec = [0.1] * 768
        similar = [{"transaction_id": f"d_clear{i}", "distance": 0.20 + i * 0.01} for i in range(4)]
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=similar), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm_with_examples", return_value=llm_result):
            auto_annotate(self.conn, transaction_ids=["target_clear2"])

        ann = get_annotation_by_transaction(self.conn, "target_clear2")
        assert ann is not None
        # Clear consensus (share=1.0 >= floor) → not deferred even though LLM is unsure.
        assert ann["confidence"] > settings.rag_defer_confidence_cap

    def test_confident_llm_not_deferred_despite_split_neighbors(self):
        """A confident, merchant-grounded LLM answer is NOT deferred even when the
        amount-driven neighbor vote is split (the Zomato/Miya Kebabs case)."""
        from finance_copilot.config import settings
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        # Split trusted donors: 2 Food, 2 Transport.
        self._insert_donor("ds_f1", "UPI/REST A/1/UPI", "Food & Dining", "Restaurants")
        self._insert_donor("ds_f2", "UPI/REST B/2/UPI", "Food & Dining", "Restaurants")
        self._insert_donor("ds_t1", "UPI/DRIVER A/3/UPI", "Transport", "Cab & Auto")
        self._insert_donor("ds_t2", "UPI/DRIVER B/4/UPI", "Transport", "Cab & Auto")
        _insert_txn(self.conn, "target_confident", "UPI/Zomato8759/9/UPI")

        # LLM recognizes the merchant and is confident → must not be deferred.
        llm_result = AnnotationResponse(category="Food & Dining", subcategory="Food Delivery", confidence=0.95)
        mock_vec = [0.1] * 768
        similar = [
            {"transaction_id": "ds_f1", "distance": 0.20},
            {"transaction_id": "ds_t1", "distance": 0.21},
            {"transaction_id": "ds_f2", "distance": 0.22},
            {"transaction_id": "ds_t2", "distance": 0.23},
        ]
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=similar), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm_with_examples", return_value=llm_result):
            auto_annotate(self.conn, transaction_ids=["target_confident"])

        ann = get_annotation_by_transaction(self.conn, "target_confident")
        assert ann is not None
        assert ann["category"] == "Food & Dining"
        assert ann["confidence"] > settings.rag_defer_confidence_cap  # not deferred

    def test_majority_hint_passed_to_llm(self):
        """The example-category majority is forwarded to the LLM call."""
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        for i in range(3):
            self._insert_donor(f"donor_m{i}", f"UPI/DRIVER {i}/1/UPI", "Transport", "Cab & Auto")
        self._insert_donor("donor_other", "UPI/SHOP/1/UPI", "Shopping")
        _insert_txn(self.conn, "target_m", "UPI/NAME/9/UPI")

        llm_result = AnnotationResponse(category="Transport", confidence=0.8)
        mock_vec = [0.1] * 768
        similar = [{"transaction_id": f"donor_m{i}", "distance": 0.2} for i in range(3)]
        similar.append({"transaction_id": "donor_other", "distance": 0.25})

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=similar), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm_with_examples", return_value=llm_result) as llm_mock:
            auto_annotate(self.conn, transaction_ids=["target_m"])

        # majority_category="Transport", majority_count=3 passed positionally
        args, kwargs = llm_mock.call_args
        assert "Transport" in args or kwargs.get("majority_category") == "Transport"


# ---------------------------------------------------------------------------
# Disambiguation rule tests
# ---------------------------------------------------------------------------

class TestDisambiguationRules:
    def test_uber_eats_maps_to_food(self):
        txn = {"id": "t1", "raw_description": "UPI/UBEREATS/PAYMENT", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Food & Dining"
        assert result.subcategory == "Food Delivery"
        assert result.merchant == "Uber Eats"

    def test_uber_food_in_note_maps_to_food(self):
        txn = {"id": "t2", "raw_description": "UPI TRANSFER", "debit_credit": "debit",
               "upi_meta": json.dumps({"note": "uber food order"})}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Food & Dining"

    def test_uber_ride_stays_transport(self):
        txn = {"id": "t3", "raw_description": "Uber ride payment", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Transport"
        assert result.merchant == "Uber"

    def test_amazon_prime_video_maps_to_entertainment(self):
        txn = {"id": "t4", "raw_description": "AMZN prime video subscription", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Entertainment"
        assert result.merchant == "Amazon Prime"

    def test_amazon_prime_membership_maps_to_entertainment(self):
        txn = {"id": "t5", "raw_description": "amazon prime membership", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Entertainment"

    def test_amazon_shopping_stays_shopping(self):
        txn = {"id": "t6", "raw_description": "AMAZON PAYMENTS INDIA shopping order", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Shopping"

    def test_aws_maps_to_finances(self):
        txn = {"id": "t7", "raw_description": "AMZN AWS services payment", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.category == "Finances"
        assert result.merchant == "AWS"

    def test_disambiguation_confidence_is_095(self):
        txn = {"id": "t8", "raw_description": "Uber eats delivery", "debit_credit": "debit", "upi_meta": None}
        result = apply_rules(txn)
        assert result is not None
        assert result.confidence == 0.95


# ---------------------------------------------------------------------------
# Agreement and margin factor unit tests
# ---------------------------------------------------------------------------

class TestAgreementFactor:
    def test_all_agree_returns_one(self):
        from finance_copilot.pipeline.annotate import _compute_agreement_factor
        matches = [
            {"category": "Shopping", "source": "manual"},
            {"category": "Shopping", "source": "manual"},
            {"category": "Shopping", "source": "manual"},
        ]
        assert _compute_agreement_factor(matches, "Shopping") == 1.0

    def test_three_of_five_agree(self):
        from finance_copilot.pipeline.annotate import _compute_agreement_factor
        matches = [
            {"category": "Shopping", "source": "manual"},
            {"category": "Shopping", "source": "manual"},
            {"category": "Shopping", "source": "manual"},
            {"category": "Entertainment", "source": "manual"},
            {"category": "Entertainment", "source": "manual"},
        ]
        factor = _compute_agreement_factor(matches, "Shopping")
        # majority_fraction = 3/5 = 0.6, exponent = 0.3
        expected = 0.6 ** 0.3
        assert abs(factor - expected) < 1e-6

    def test_four_of_five_agree_gentle_penalty(self):
        from finance_copilot.pipeline.annotate import _compute_agreement_factor
        matches = [{"category": "Shopping", "source": "manual"}] * 4 + [{"category": "Transport", "source": "manual"}]
        factor = _compute_agreement_factor(matches, "Shopping")
        expected = 0.8 ** 0.3
        assert abs(factor - expected) < 1e-6
        assert factor > 0.9  # gentle penalty

    def test_one_of_five_agree_strong_penalty(self):
        from finance_copilot.pipeline.annotate import _compute_agreement_factor
        matches = [{"category": "Shopping", "source": "manual"}] + [{"category": "Transport", "source": "manual"}] * 4
        factor = _compute_agreement_factor(matches, "Shopping")
        expected = 0.2 ** 0.3
        assert abs(factor - expected) < 1e-6
        assert factor < 0.7  # significant penalty


class TestMarginFactor:
    def test_no_different_category_returns_one(self):
        from finance_copilot.pipeline.annotate import _compute_margin_factor
        assert _compute_margin_factor(0.05, None) == 1.0

    def test_large_margin_returns_one(self):
        from finance_copilot.pipeline.annotate import _compute_margin_factor
        assert _compute_margin_factor(0.05, 0.15) == 1.0  # margin=0.10 >= 0.08

    def test_zero_margin_returns_085(self):
        from finance_copilot.pipeline.annotate import _compute_margin_factor
        factor = _compute_margin_factor(0.05, 0.05)  # margin=0
        assert abs(factor - 0.85) < 1e-6

    def test_half_margin_interpolates(self):
        from finance_copilot.pipeline.annotate import _compute_margin_factor
        # margin = 0.04, rag_margin_safe = 0.08 → midpoint → 0.85 + 0.075 = 0.925
        factor = _compute_margin_factor(0.05, 0.09)  # margin=0.04
        assert abs(factor - 0.925) < 1e-6

    def test_exact_safe_margin_returns_one(self):
        from finance_copilot.pipeline.annotate import _compute_margin_factor
        factor = _compute_margin_factor(0.05, 0.13)  # margin=0.08 exactly
        assert abs(factor - 1.0) < 1e-6


# ---------------------------------------------------------------------------
# Donor-pool dedup + source-weighted voting
# ---------------------------------------------------------------------------

class TestDonorVoting:
    def test_donor_weight_trusted_vs_machine(self):
        from finance_copilot.config import settings
        from finance_copilot.pipeline.annotate import _donor_weight
        assert _donor_weight("manual") == 1.0
        assert _donor_weight("rule") == 1.0
        assert _donor_weight("imported") == 1.0
        assert _donor_weight("llm") == settings.rag_machine_donor_weight
        assert _donor_weight("rag_prompted") == settings.rag_machine_donor_weight
        assert _donor_weight(None) == settings.rag_machine_donor_weight

    def test_counterparty_key_prefers_vpa(self):
        from finance_copilot.pipeline.annotate import _counterparty_key
        match = {
            "transaction_id": "x", "distance": 0.1,
            "annotation": {"merchant": "District Dining"},
            "upi_meta": json.dumps({"vpa": "dist@hdfc"}),
            "raw_description": "UPI/DISTRICT DINING/1/UPI", "debit_credit": "debit",
        }
        assert _counterparty_key(match) == "vpa:dist@hdfc"

    def test_counterparty_key_falls_back_to_merchant(self):
        from finance_copilot.pipeline.annotate import _counterparty_key
        match = {
            "transaction_id": "x", "distance": 0.1,
            "annotation": {"merchant": "District Dining"},
            "upi_meta": None, "raw_description": "UPI/DD/1/UPI", "debit_credit": "debit",
        }
        assert _counterparty_key(match) == "merchant:district dining"

    def test_dedup_collapses_recurring_merchant(self):
        """3 instances of the same merchant collapse to one (nearest) vote."""
        from finance_copilot.pipeline.annotate import _dedup_donors
        matches = [
            {"transaction_id": "a", "distance": 0.30, "category": "Food & Dining",
             "source": "rag_prompted", "annotation": {"merchant": "District Dining"},
             "upi_meta": None, "raw_description": "x", "debit_credit": "debit"},
            {"transaction_id": "b", "distance": 0.20, "category": "Food & Dining",
             "source": "rag_prompted", "annotation": {"merchant": "District Dining"},
             "upi_meta": None, "raw_description": "x", "debit_credit": "debit"},
            {"transaction_id": "c", "distance": 0.25, "category": "Food & Dining",
             "source": "rag_prompted", "annotation": {"merchant": "District Dining"},
             "upi_meta": None, "raw_description": "x", "debit_credit": "debit"},
            {"transaction_id": "d", "distance": 0.22, "category": "Transport",
             "source": "manual", "annotation": {"merchant": "Some Driver"},
             "upi_meta": None, "raw_description": "y", "debit_credit": "debit"},
        ]
        deduped = _dedup_donors(matches)
        assert len(deduped) == 2  # one District Dining + one driver
        dd = [m for m in deduped if m["annotation"]["merchant"] == "District Dining"][0]
        assert dd["distance"] == 0.20  # kept the nearest instance

    def test_weighted_vote_human_beats_repeated_machine(self):
        """One human Transport label outweighs three machine Food labels of the
        same merchant after dedup + source weighting (the RAMESH case)."""
        from finance_copilot.pipeline.annotate import _dedup_donors, _weighted_trusted_vote
        matches = [
            {"transaction_id": "f1", "distance": 0.20, "category": "Food & Dining",
             "source": "rag_prompted", "annotation": {"merchant": "District Dining"},
             "upi_meta": None, "raw_description": "x", "debit_credit": "debit"},
            {"transaction_id": "f2", "distance": 0.25, "category": "Food & Dining",
             "source": "rag_prompted", "annotation": {"merchant": "District Dining"},
             "upi_meta": None, "raw_description": "x", "debit_credit": "debit"},
            {"transaction_id": "f3", "distance": 0.30, "category": "Food & Dining",
             "source": "rag_prompted", "annotation": {"merchant": "District Dining"},
             "upi_meta": None, "raw_description": "x", "debit_credit": "debit"},
            {"transaction_id": "t1", "distance": 0.22, "category": "Transport",
             "source": "manual", "annotation": {"merchant": "Driver"},
             "upi_meta": None, "raw_description": "y", "debit_credit": "debit"},
        ]
        deduped = _dedup_donors(matches)
        winner, share, trusted = _weighted_trusted_vote(deduped)
        # After dedup: Food (machine, 0.25) vs Transport (manual, 1.0) → Transport wins.
        assert winner == "Transport"
        assert share > 0.5
        assert trusted == 1.0

    def test_weighted_vote_split_has_low_share(self):
        from finance_copilot.pipeline.annotate import _weighted_trusted_vote
        matches = [
            {"category": "Transport", "source": "manual", "distance": 0.2,
             "annotation": {}, "upi_meta": None},
            {"category": "Transfers", "source": "manual", "distance": 0.2,
             "annotation": {}, "upi_meta": None},
        ]
        winner, share, trusted = _weighted_trusted_vote(matches)
        assert share == 0.5  # tied → below the consensus floor
        assert trusted == 2.0

    def test_weighted_vote_empty(self):
        from finance_copilot.pipeline.annotate import _weighted_trusted_vote
        assert _weighted_trusted_vote([]) == (None, 0.0, 0.0)


# ---------------------------------------------------------------------------
# Novelty gate tests
# ---------------------------------------------------------------------------

class TestNoveltyGate:
    def setup_method(self):
        self.conn = _make_conn()
        _insert_statement(self.conn)

    def teardown_method(self):
        self.conn.close()

    def test_high_distance_falls_through_to_plain_llm(self):
        """When best similarity < rag_similarity_floor, skip RAG and use plain LLM."""
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        _insert_txn(self.conn, "target_novel", "completely novel merchant xyz")
        llm_result = AnnotationResponse(category="Uncategorized", confidence=0.5)
        mock_vec = [0.1] * 768
        # distance=0.40 → similarity=0.60, below floor of 0.65
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=[
                 {"transaction_id": "some_donor", "distance": 0.40},
             ]), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            result = auto_annotate(self.conn, transaction_ids=["target_novel"])

        assert result.llm_annotated == 1
        assert result.rag_direct_annotated == 0
        assert result.rag_prompted_annotated == 0

    def test_above_floor_proceeds_to_rag(self):
        """When best similarity >= rag_similarity_floor, RAG proceeds normally."""
        from finance_copilot.db.queries.annotations import insert_annotation
        from finance_copilot.models.annotation import Annotation
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        # Insert a real donor so _build_examples_from_similar returns examples
        _insert_txn(self.conn, "donor_known", "known merchant description")
        insert_annotation(self.conn, Annotation(
            transaction_id="donor_known", category="Shopping", confidence=0.95, source="rule",
        ))
        self.conn.commit()

        _insert_txn(self.conn, "target_known", "somewhat known merchant")
        llm_result = AnnotationResponse(category="Shopping", confidence=0.75)
        mock_vec = [0.1] * 768
        # distance=0.30 → similarity=0.70, above floor of 0.65
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=[
                 {"transaction_id": "donor_known", "distance": 0.30},
             ]), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm_with_examples", return_value=llm_result):
            result = auto_annotate(self.conn, transaction_ids=["target_known"])

        # RAG proceeds (rag_prompted path used since similarity < rag_direct_threshold)
        assert result.rag_prompted_annotated == 1
        assert result.llm_annotated == 0


# ---------------------------------------------------------------------------
# LLM dampening tests
# ---------------------------------------------------------------------------

class TestLLMDampening:
    def setup_method(self):
        self.conn = _make_conn()
        _insert_statement(self.conn)

    def teardown_method(self):
        self.conn.close()

    def test_plain_llm_confidence_dampened(self):
        """Plain LLM confidence is multiplied by llm_confidence_dampen (0.85)."""
        from finance_copilot.db.queries.annotations import get_annotation_by_transaction
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        _insert_txn(self.conn, "t_llm", "mystery vendor")
        llm_result = AnnotationResponse(category="Shopping", confidence=0.9)

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("unavailable")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            auto_annotate(self.conn, transaction_ids=["t_llm"])

        ann = get_annotation_by_transaction(self.conn, "t_llm")
        assert ann is not None
        assert abs(ann["confidence"] - round(0.9 * 0.85, 4)) < 1e-4

    def test_rag_prompted_confidence_dampened(self):
        """RAG prompted confidence is multiplied by llm_confidence_dampen_rag (0.92)."""
        from finance_copilot.db.queries.annotations import (
            get_annotation_by_transaction,
            insert_annotation,
        )
        from finance_copilot.models.annotation import Annotation
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        # Insert a real donor so _build_examples_from_similar returns examples
        _insert_txn(self.conn, "donor_rag", "known shopping vendor")
        insert_annotation(self.conn, Annotation(
            transaction_id="donor_rag", category="Shopping", confidence=0.95, source="rule",
        ))
        self.conn.commit()

        _insert_txn(self.conn, "t_rag", "ambiguous vendor")
        llm_result = AnnotationResponse(category="Shopping", confidence=0.9)
        mock_vec = [0.1] * 768

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=[
                 {"transaction_id": "donor_rag", "distance": 0.15},  # below rag_direct_threshold
             ]), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm_with_examples", return_value=llm_result):
            auto_annotate(self.conn, transaction_ids=["t_rag"])

        ann = get_annotation_by_transaction(self.conn, "t_rag")
        assert ann is not None
        assert abs(ann["confidence"] - round(0.9 * 0.92, 4)) < 1e-4


# ---------------------------------------------------------------------------
# RAG direct confidence with agreement + margin factors
# ---------------------------------------------------------------------------

class TestRAGDirectAmbiguity:
    def setup_method(self):
        self.conn = _make_conn()
        _insert_statement(self.conn)

    def teardown_method(self):
        self.conn.close()

    def _insert_donor(self, txn_id, description, category, source="rule"):
        from finance_copilot.db.queries.annotations import insert_annotation
        from finance_copilot.models.annotation import Annotation
        _insert_txn(self.conn, txn_id, description)
        insert_annotation(self.conn, Annotation(
            transaction_id=txn_id, category=category, confidence=0.95, source=source,
        ))
        self.conn.commit()

    def test_rag_direct_discounted_when_category_disagreement(self):
        """When top-K matches disagree on category, rag_direct confidence is penalized."""
        from finance_copilot.db.queries.annotations import get_annotation_by_transaction
        from finance_copilot.pipeline.annotate import auto_annotate

        self._insert_donor("donor_shop_1", "online shopping", "Shopping")
        self._insert_donor("donor_shop_2", "buy stuff", "Shopping")
        self._insert_donor("donor_shop_3", "retail purchase", "Shopping")
        self._insert_donor("donor_ent_1", "streaming service", "Entertainment")
        self._insert_donor("donor_ent_2", "video subscription", "Entertainment")

        _insert_txn(self.conn, "target_ambig", "ambiguous vendor payment")
        mock_vec = [0.1] * 768
        # distance=0.06 → cosine_similarity=0.94 (above rag_direct_threshold=0.92)
        similar = [
            {"transaction_id": "donor_shop_1", "distance": 0.06},
            {"transaction_id": "donor_shop_2", "distance": 0.07},
            {"transaction_id": "donor_shop_3", "distance": 0.08},
            {"transaction_id": "donor_ent_1", "distance": 0.08},
            {"transaction_id": "donor_ent_2", "distance": 0.09},
        ]
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=similar):
            auto_annotate(self.conn, transaction_ids=["target_ambig"])

        ann = get_annotation_by_transaction(self.conn, "target_ambig")
        assert ann is not None
        # 3/5 agreement → factor ≈ 0.858, plus margin factor
        # Confidence must be below raw cosine_similarity (0.94)
        assert ann["confidence"] < 0.94

    def test_rag_direct_unpenalized_when_all_agree(self):
        """When all top-K matches agree on category, confidence equals cosine similarity."""
        from finance_copilot.db.queries.annotations import get_annotation_by_transaction
        from finance_copilot.pipeline.annotate import auto_annotate

        for i in range(3):
            self._insert_donor(f"donor_a{i}", f"food delivery {i}", "Food & Dining")

        _insert_txn(self.conn, "target_clear", "food order")
        mock_vec = [0.1] * 768
        similar = [
            {"transaction_id": "donor_a0", "distance": 0.05},
            {"transaction_id": "donor_a1", "distance": 0.06},
            {"transaction_id": "donor_a2", "distance": 0.07},
        ]
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=similar):
            auto_annotate(self.conn, transaction_ids=["target_clear"])

        ann = get_annotation_by_transaction(self.conn, "target_clear")
        assert ann is not None
        # All agree, no different category → both factors = 1.0
        assert abs(ann["confidence"] - round(0.95, 4)) < 1e-4

    def _run(self, target_id, description, similar):
        from finance_copilot.db.queries.annotations import get_annotation_by_transaction
        from finance_copilot.pipeline.annotate import auto_annotate

        _insert_txn(self.conn, target_id, description)
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=[0.1] * 768), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=similar):
            auto_annotate(self.conn, transaction_ids=[target_id])
        ann = get_annotation_by_transaction(self.conn, target_id)
        return ann, json.loads(ann["reasoning"])

    def test_far_neighbours_are_not_dissenting_evidence(self):
        """A taught merchant at similarity 1.0 auto-accepts even when top-K is padded
        with unrelated merchants below the similarity floor (the PVR case)."""
        # A built-in rule's label: one the user gave would settle the payee before retrieval.
        self._insert_donor("pvr_old", "UPI/GALAXY CINEMAS/100000000001/UPI", "Entertainment")
        self._insert_donor("air", "UPI/AIR INDIA LIMIT/400200047514/Pay", "Travel")
        self._insert_donor("rapido", "UPI/Rapido/400200071271/UPI", "Transport")
        ann, trace = self._run("pvr_new", "UPI/GALAXY CINEMAS/400200102947/UPI", [
            {"transaction_id": "pvr_old", "distance": 0.0},
            {"transaction_id": "air", "distance": 0.68},
            {"transaction_id": "rapido", "distance": 0.72},
        ])
        assert ann["source"] == "rag_direct"
        assert ann["confidence"] == 1.0
        assert trace["agreement_factor"] == 1.0
        assert [n["below_floor"] for n in trace["neighbours"]] == [False, True, True]

    def test_near_different_category_still_penalizes(self):
        """A dissenting donor above the floor is real evidence and still counts."""
        self._insert_donor("a", "merchant alpha", "Shopping", source="manual")
        self._insert_donor("b", "merchant alpha two", "Entertainment", source="manual")
        ann, _ = self._run("t", "merchant alpha three", [
            {"transaction_id": "a", "distance": 0.0},
            {"transaction_id": "b", "distance": 0.2},  # similarity 0.80 >= floor
        ])
        assert ann["confidence"] < 1.0

    def test_machine_neighbour_cannot_veto_at_full_weight(self):
        self._insert_donor("human", "merchant beta", "Shopping", source="manual")
        self._insert_donor("guess", "merchant beta llm", "Travel", source="llm")
        ann, trace = self._run("t", "merchant beta again", [
            {"transaction_id": "human", "distance": 0.0},
            {"transaction_id": "guess", "distance": 0.2},
        ])
        # Weighted agreement: 1.0 / (1.0 + rag_machine_donor_weight).
        expected = (1.0 / (1.0 + settings.rag_machine_donor_weight)) ** settings.rag_agreement_exponent
        assert abs(trace["agreement_factor"] - round(expected, 4)) < 1e-4

    def _history(self, labels):
        desc = "UPI/RAVI KUMAR SHA/{}/UPI"
        for i, cat in enumerate(labels):
            self._insert_donor(f"h{i}", desc.format(f"11111111111{i}"), cat, source="manual")
        return self._run("target", desc.format("444444444444"), [{"transaction_id": "h0", "distance": 0.0}])

    def test_split_verified_history_goes_to_a_human(self):
        ann, trace = self._history(["Food & Dining", "Housing"])
        assert ann["confidence"] <= settings.rag_defer_confidence_cap
        assert "counterparty_conflict" in trace["caps_applied"]

    def test_history_pointing_elsewhere_goes_to_a_human(self):
        # Nearest donor says Food, but the user mostly labels this payee Housing.
        ann, trace = self._history(["Food & Dining", "Housing", "Housing"])
        assert "counterparty_conflict" in trace["caps_applied"]

    def test_one_stray_label_does_not_lock_a_merchant_out(self):
        ann, trace = self._history(["Food & Dining"] * 8 + ["Shopping"])
        assert "counterparty_conflict" in trace["caps_applied"]
        # The bar is 90%: one more answer the usual way and the payee is remembered again.
        self._insert_donor("h9", "UPI/RAVI KUMAR SHA/111111111119/UPI", "Food & Dining", source="manual")
        ann, _ = self._run("next", "UPI/RAVI KUMAR SHA/555555555555/UPI", [{"transaction_id": "h0", "distance": 0.0}])
        assert (ann["source"], ann["confidence"]) == ("learned_rule", settings.learned_rule_confidence)

    def test_refund_from_the_payee_is_not_a_conflict(self):
        desc = "UPI/HEALWELL CLINIC/{}/UPI"
        self._insert_donor("p1", desc.format("111111111111"), "Health", source="manual")
        self._insert_donor("p2", desc.format("222222222222"), "Health", source="manual")
        self._insert_donor("rf", desc.format("333333333333"), "Income", source="manual")
        self.conn.execute("UPDATE transactions SET txn_date = '2026-01-01' WHERE id IN ('p1','p2','rf')")
        self.conn.execute("UPDATE transactions SET debit_credit = 'credit' WHERE id = 'rf'")
        self.conn.commit()
        ann, trace = self._run("p3", desc.format("444444444444"), [{"transaction_id": "p1", "distance": 0.0}])
        assert (ann["source"], ann["category"]) == ("learned_rule", "Health")
        assert trace["caps_applied"] == []


# ---------------------------------------------------------------------------
# UPI metadata extraction + known-person matching
# ---------------------------------------------------------------------------

class TestUpiParsing:
    NOISE = ["UPI", "NA", "NO REMARKS", "-"]

    def _parse(self, raw):
        from finance_copilot.parsers.upi import parse_upi_description
        result = parse_upi_description(raw, self.NOISE)
        return json.loads(result) if result else None

    def test_vpa_ref_note_extracted(self):
        meta = self._parse("UPI/merchant@okaxis/400200031676/food order")
        assert meta == {
            "vpa": "merchant@okaxis", "ref": "400200031676", "note": "food order",
            "bank": None, "shape": "upi/name/ref/note",
        }

    def test_bank_prefixed_layout(self):
        # Kotak from June 2026: an IFSC bank prefix sits between payee and ref.
        meta = self._parse("UPI/Blue Tokai Cof/YESB/400200182137/UPI")
        assert meta == {
            "vpa": None, "ref": "400200182137", "note": None,
            "bank": "YESB", "shape": "upi/name/bank/ref/note",
        }

    def test_ref_as_last_segment_is_not_a_note(self):
        meta = self._parse("UPI/Agoda Company P/400200031676")
        assert meta["ref"] == "400200031676"
        assert meta["note"] is None

    def test_noise_note_is_none(self):
        meta = self._parse("UPI/someone@ybl/12345678/NA")
        assert meta["vpa"] == "someone@ybl"
        assert meta["note"] is None

    def test_non_upi_returns_none(self):
        assert self._parse("NEFT TRANSFER FROM ACME") is None

    def test_no_vpa_or_ref(self):
        meta = self._parse("UPI/SOME SHOP/groceries")
        assert meta == {
            "vpa": None, "ref": None, "note": "groceries", "bank": None, "shape": "unrecognized",
        }


class TestKnownPersonMatching:
    def _people(self):
        return [("Rahul", "rahul@okaxis", None)]

    def test_exact_vpa_match(self):
        from finance_copilot.pipeline.annotate import _match_known_person
        txn = {"id": "t1", "raw_description": "UPI/rahul@okaxis/400200031676/dinner", "debit_credit": "debit", "counterparty_key": 'RAHUL@OKAXIS',
               "upi_meta": json.dumps({"vpa": "rahul@okaxis", "ref": "400200031676", "note": "dinner"})}
        result = _match_known_person(txn, self._people())
        assert result is not None
        assert result.merchant == "Rahul"
        assert result.subcategory == "Peer Transfer"

    def test_different_vpa_does_not_substring_match(self):
        """'rahul@okaxis' must not match 'notrahul@okaxis' when a VPA is present."""
        from finance_copilot.pipeline.annotate import _match_known_person
        txn = {"id": "t2", "raw_description": "UPI/notrahul@okaxis/12345678/x", "debit_credit": "debit", "counterparty_key": 'NOTRAHUL@OKAXIS',
               "upi_meta": json.dumps({"vpa": "notrahul@okaxis", "ref": "12345678", "note": "x"})}
        assert _match_known_person(txn, self._people()) is None

    def test_legacy_rows_fall_back_to_substring(self):
        from finance_copilot.pipeline.annotate import _match_known_person
        txn = {"id": "t3", "raw_description": "IMPS rahul@okaxis transfer", "debit_credit": "debit", "counterparty_key": None, "upi_meta": None}
        result = _match_known_person(txn, self._people())
        assert result is not None
        assert result.merchant == "Rahul"

    def test_family_relationship_maps_to_family_subcategory(self):
        from finance_copilot.pipeline.annotate import _match_known_person
        txn = {"id": "t4", "raw_description": "UPI/aditya@oksbi/1/rent", "debit_credit": "debit", "counterparty_key": 'ADITYA@OKSBI',
               "upi_meta": json.dumps({"vpa": "aditya@oksbi", "ref": "1", "note": "rent"})}
        result = _match_known_person(txn, [("Aditya", "aditya@oksbi", "dad")])
        assert result is not None
        assert result.category == "Transfers"
        assert result.subcategory == "Family"
        assert "family" in result.tags

    def test_non_family_relationship_stays_peer_transfer(self):
        from finance_copilot.pipeline.annotate import _match_known_person
        txn = {"id": "t5", "raw_description": "UPI/rahul@okaxis/1/x", "debit_credit": "debit", "counterparty_key": 'RAHUL@OKAXIS',
               "upi_meta": json.dumps({"vpa": "rahul@okaxis", "ref": "1", "note": "x"})}
        result = _match_known_person(txn, [("Rahul", "rahul@okaxis", "friend")])
        assert result is not None
        assert result.subcategory == "Peer Transfer"


# ---------------------------------------------------------------------------
# Stage-4 description dedup cache
# ---------------------------------------------------------------------------

class TestLLMDescriptionDedup:
    def test_identical_descriptions_call_llm_once(self):
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        conn = _make_conn()
        _insert_statement(conn)
        for i in range(3):
            _insert_txn(conn, f"dup{i}", "NACH RECURRING GYM FEE", amount=999.0)

        llm_result = AnnotationResponse(category="Personal Care", confidence=0.8)
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("down")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result) as llm_mock:
            result = auto_annotate(conn)

        assert llm_mock.call_count == 1
        assert result.llm_annotated == 3
        for i in range(3):
            assert get_annotation_by_transaction(conn, f"dup{i}")["category"] == "Personal Care"
        conn.close()

    def test_progress_callback_reports_each_transaction(self):
        from finance_copilot.pipeline.annotate import auto_annotate

        conn = _make_conn()
        _insert_statement(conn)
        _insert_txn(conn, "p1", "Netflix subscription")
        _insert_txn(conn, "p2", "Swiggy order")

        calls = []
        auto_annotate(conn, progress_cb=lambda done, total: calls.append((done, total)))
        assert calls == [(1, 2), (2, 2)]
        conn.close()


# ---------------------------------------------------------------------------
# Category validation tests (enum schema + server-side normalization)
# ---------------------------------------------------------------------------

CATEGORY_LIST = [
    "Food & Dining", "Food & Dining > Restaurants", "Food & Dining > Groceries",
    "Shopping", "Shopping > Online Shopping",
    "Transport", "Transfers", "Entertainment", "Uncategorized",
]


class TestCategoryValidation:
    def test_top_level_categories_collapse(self):
        from finance_copilot.pipeline.llm import top_level_categories
        tops = top_level_categories(CATEGORY_LIST)
        assert tops == ["Food & Dining", "Shopping", "Transport", "Transfers",
                        "Entertainment", "Uncategorized"]

    def test_schema_constrains_category_enum(self):
        from finance_copilot.pipeline.llm import _response_schema
        schema = _response_schema(CATEGORY_LIST)
        assert schema["properties"]["category"]["enum"] == [
            "Food & Dining", "Shopping", "Transport", "Transfers",
            "Entertainment", "Uncategorized",
        ]

    def test_empty_category_list_leaves_schema_unconstrained(self):
        from finance_copilot.pipeline.llm import _response_schema
        schema = _response_schema([])
        assert "enum" not in schema["properties"]["category"]

    def test_exact_category_passes_through(self):
        from finance_copilot.pipeline.annotate import _normalize_category
        assert _normalize_category("Shopping", CATEGORY_LIST) == "Shopping"

    def test_case_mismatch_normalized(self):
        from finance_copilot.pipeline.annotate import _normalize_category
        assert _normalize_category("shopping", CATEGORY_LIST) == "Shopping"

    def test_partial_name_normalized(self):
        from finance_copilot.pipeline.annotate import _normalize_category
        assert _normalize_category("Food", CATEGORY_LIST) == "Food & Dining"

    def test_close_misspelling_normalized(self):
        from finance_copilot.pipeline.annotate import _normalize_category
        assert _normalize_category("Entertainmnet", CATEGORY_LIST) == "Entertainment"

    def test_hallucinated_category_falls_back(self):
        from finance_copilot.pipeline.annotate import _normalize_category
        assert _normalize_category("Subscriptions", CATEGORY_LIST) == "Uncategorized"

    def test_hallucinated_category_persisted_as_uncategorized(self):
        """End-to-end: LLM returns a made-up category, stored row is valid."""
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        conn = _make_conn()
        _insert_statement(conn)
        _insert_txn(conn, "t_hallu", "weird merchant qqq")
        llm_result = AnnotationResponse(category="Crypto Stuff", confidence=0.9)

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("down")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            auto_annotate(conn)

        ann = get_annotation_by_transaction(conn, "t_hallu")
        assert ann["category"] == "Uncategorized"
        conn.close()


# ---------------------------------------------------------------------------
# Bayesian calibration math
# ---------------------------------------------------------------------------

class TestCalibration:
    def setup_method(self):
        self.conn = _make_conn()

    def teardown_method(self):
        self.conn.close()

    def _record(self, n, feedback_type, source="llm", category="Shopping"):
        from finance_copilot.db.queries.feedback_stats import record_feedback
        for _ in range(n):
            record_feedback(self.conn, source, category, feedback_type)
        self.conn.commit()

    def test_no_feedback_returns_static_base(self):
        from finance_copilot.config import settings
        from finance_copilot.pipeline.calibration import get_calibrated_dampening
        assert get_calibrated_dampening(self.conn, "llm", "Shopping") == pytest.approx(settings.llm_confidence_dampen)
        assert get_calibrated_dampening(self.conn, "rag_prompted", "Shopping") == pytest.approx(settings.llm_confidence_dampen_rag)

    @pytest.mark.parametrize("source", ["rule", "rag_direct", "manual"])
    def test_undampened_sources_return_one(self, source):
        from finance_copilot.pipeline.calibration import get_calibrated_dampening
        assert get_calibrated_dampening(self.conn, source, "Shopping") == 1.0

    def test_confirmations_raise_dampening(self):
        from finance_copilot.pipeline.calibration import get_calibrated_dampening
        self._record(5, "confirmed")
        # prior: alpha=0.85*5=4.25, beta=0.75; +5 confirmed → 9.25/10
        assert get_calibrated_dampening(self.conn, "llm", "Shopping") == pytest.approx(0.925)

    def test_corrections_lower_dampening(self):
        from finance_copilot.pipeline.calibration import get_calibrated_dampening
        self._record(5, "corrected")
        # alpha=4.25, beta=0.75+5 → 4.25/10
        assert get_calibrated_dampening(self.conn, "llm", "Shopping") == pytest.approx(0.425)

    def test_refinements_count_half(self):
        from finance_copilot.pipeline.calibration import get_calibrated_dampening
        self._record(2, "refined")
        # alpha=4.25+1, beta=0.75 → 5.25/6
        assert get_calibrated_dampening(self.conn, "llm", "Shopping") == pytest.approx(5.25 / 6.0)

    def test_feedback_is_scoped_per_source_and_category(self):
        from finance_copilot.config import settings
        from finance_copilot.pipeline.calibration import get_calibrated_dampening
        self._record(5, "corrected", source="llm", category="Shopping")
        # other category and other source unaffected
        assert get_calibrated_dampening(self.conn, "llm", "Travel") == pytest.approx(settings.llm_confidence_dampen)
        assert get_calibrated_dampening(self.conn, "rag_prompted", "Shopping") == pytest.approx(settings.llm_confidence_dampen_rag)

    def test_single_event_does_not_swing_score(self):
        from finance_copilot.config import settings
        from finance_copilot.pipeline.calibration import get_calibrated_dampening
        self._record(1, "corrected")
        value = get_calibrated_dampening(self.conn, "llm", "Shopping")
        assert abs(value - settings.llm_confidence_dampen) < 0.15


# ---------------------------------------------------------------------------
# System prompt calibration test
# ---------------------------------------------------------------------------

class TestSystemPromptCalibration:
    def test_system_prompt_contains_calibration_guidance(self):
        from finance_copilot.pipeline.llm import _SYSTEM_PROMPT
        assert "0.95" in _SYSTEM_PROMPT
        assert "0.85" in _SYSTEM_PROMPT
        assert "0.70" in _SYSTEM_PROMPT
        assert "conservative" in _SYSTEM_PROMPT.lower()


# ---------------------------------------------------------------------------
# Embeddings API endpoint tests
# ---------------------------------------------------------------------------

class TestEmbeddingsEndpoint:
    def setup_method(self):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.main import app

        self.conn = _make_conn()
        _insert_statement(self.conn)
        app.dependency_overrides[api_get_db] = lambda: self.conn
        self.client = TestClient(app)

    def teardown_method(self):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.main import app
        app.dependency_overrides.pop(api_get_db, None)
        self.conn.close()

    def test_generate_returns_counts(self):
        with patch("finance_copilot.api.routes.embeddings.refresh_embeddings",
                   return_value={"embedded": 3, "model": "m"}):
            response = self.client.post("/api/embeddings/generate", json={})
        assert response.status_code == 200
        assert response.json() == {"embedded": 3}

    def test_generate_with_statement_id(self):
        with patch("finance_copilot.api.routes.embeddings.refresh_embeddings",
                   return_value={"embedded": 5, "model": "m"}) as mock_embed:
            response = self.client.post("/api/embeddings/generate", json={"statement_id": "stmt_01"})
        assert response.status_code == 200
        mock_embed.assert_called_once()
        call_kwargs = mock_embed.call_args
        assert call_kwargs[0][1] == "stmt_01" or call_kwargs[1].get("statement_id") == "stmt_01"

    def test_stats_endpoint_shape(self):
        response = self.client.get("/api/embeddings/stats/stmt_01")
        assert response.status_code == 200
        data = response.json()
        assert "total" in data
        assert "embedded" in data
        assert "annotated" in data

    def test_stats_returns_zero_counts_for_empty_statement(self):
        response = self.client.get("/api/embeddings/stats/stmt_01")
        assert response.status_code == 200
        data = response.json()
        assert data["total"] == 0
        assert data["embedded"] == 0
        assert data["annotated"] == 0


# ---------------------------------------------------------------------------
# Dev-mode reasoning trace
# ---------------------------------------------------------------------------

class TestReasoningTrace:
    """The pipeline always captures a per-annotation reasoning trace into the
    reasoning column; dev mode (the runtime app_settings value) only gates
    whether the API surfaces it."""

    def setup_method(self):
        self.conn = _make_conn()
        _insert_statement(self.conn)

    def teardown_method(self):
        self.conn.close()

    def _enable_dev_mode(self):
        from finance_copilot.db.queries.app_settings import set_dev_mode
        set_dev_mode(self.conn, True)
        self.conn.commit()

    def _stored_reasoning(self, txn_id: str):
        ann = get_annotation_by_transaction(self.conn, txn_id)
        assert ann is not None
        return ann.get("reasoning"), ann

    def test_trace_captured_even_with_dev_mode_off(self):
        """Traces are stored unconditionally so flipping dev mode on later
        explains past decisions; only the API surface is gated."""
        from finance_copilot.pipeline.annotate import auto_annotate

        _insert_txn(self.conn, "t_off", "Swiggy food order")
        auto_annotate(self.conn, transaction_ids=["t_off"])

        reasoning, _ = self._stored_reasoning("t_off")
        assert reasoning is not None
        assert json.loads(reasoning)["stage"] == "rule"

    def test_rule_trace_captured(self):
        from finance_copilot.pipeline.annotate import auto_annotate

        self._enable_dev_mode()
        _insert_txn(self.conn, "t_rule", "Netflix subscription")
        auto_annotate(self.conn, transaction_ids=["t_rule"])

        reasoning, ann = self._stored_reasoning("t_rule")
        assert reasoning is not None
        trace = json.loads(reasoning)
        assert trace["stage"] == "rule"
        assert trace["matched_rule"]  # merchant or category
        assert trace["final_confidence"] == pytest.approx(ann["confidence"])

    def test_rag_prompted_trace_has_neighbours_and_llm_reasoning(self):
        from finance_copilot.db.queries.annotations import insert_annotation
        from finance_copilot.models.annotation import Annotation
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        self._enable_dev_mode()
        _insert_txn(self.conn, "donor_tr", "known shopping vendor")
        insert_annotation(self.conn, Annotation(
            transaction_id="donor_tr", category="Shopping", confidence=0.95, source="rule",
        ))
        self.conn.commit()
        _insert_txn(self.conn, "t_rag", "ambiguous vendor")

        llm_result = AnnotationResponse(
            category="Shopping", confidence=0.8, reasoning="Looks like a retail purchase.",
        )
        mock_vec = [0.1] * 768
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", return_value=mock_vec), \
             patch("finance_copilot.pipeline.annotate.find_similar", return_value=[
                 {"transaction_id": "donor_tr", "distance": 0.15},
             ]), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm_with_examples", return_value=llm_result):
            auto_annotate(self.conn, transaction_ids=["t_rag"])

        reasoning, ann = self._stored_reasoning("t_rag")
        assert reasoning is not None
        trace = json.loads(reasoning)
        assert trace["stage"] == "rag_prompted"
        assert len(trace["neighbours"]) >= 1
        assert trace["neighbours"][0]["category"] == "Shopping"
        assert trace["neighbours"][0]["similarity"] == pytest.approx(0.85)
        assert trace["llm_reasoning"] == "Looks like a retail purchase."
        assert trace["raw_confidence"] == pytest.approx(0.8)
        assert trace["final_confidence"] == pytest.approx(ann["confidence"])
        # New trace fields: threshold snapshot, routing trail, prompt content.
        assert trace["thresholds"]["rag_direct_threshold"] == pytest.approx(0.92)
        assert trace["thresholds"]["confidence_threshold"] == pytest.approx(0.85)
        assert any(s.startswith("rule:") for s in trace["skips"])
        assert any("rag_direct" in s for s in trace["skips"])
        assert trace["embed_text"]
        assert len(trace["prompt_examples"]) == 1
        assert trace["prompt_examples"][0]["category"] == "Shopping"
        assert trace["majority_category"] == "Shopping"
        assert trace["calibration_bucket"] == "rag_prompted/Shopping"

    def test_plain_llm_trace_has_dampening(self):
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        self._enable_dev_mode()
        _insert_txn(self.conn, "t_plain", "mystery vendor xyz")
        llm_result = AnnotationResponse(
            category="Shopping", confidence=0.9, reasoning="No close history; best guess.",
        )
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("down")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            auto_annotate(self.conn, transaction_ids=["t_plain"])

        reasoning, ann = self._stored_reasoning("t_plain")
        trace = json.loads(reasoning)
        assert trace["stage"] == "llm"
        assert trace["raw_confidence"] == pytest.approx(0.9)
        assert trace["dampening_factor"] is not None
        assert trace["llm_reasoning"] == "No close history; best guess."
        assert trace["final_confidence"] == pytest.approx(ann["confidence"])
        # Routing trail explains why RAG never happened.
        assert any("embedding failed" in s for s in trace["skips"])
        assert trace["calibration_bucket"] == "llm/Shopping"
        assert trace["thresholds"]["confidence_threshold"] == pytest.approx(0.85)

    def test_llm_telemetry_lands_in_trace(self):
        """AnnotationResult telemetry (model, prompt tokens, truncation flag,
        verbalized vs logprob confidence) is carried into the stored trace."""
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResult

        _insert_txn(self.conn, "t_tel", "mystery vendor telemetry")
        llm_result = AnnotationResult(
            category="Shopping", confidence=0.9312, reasoning="why",
            model_name="qwen3.5:4b", prompt_tokens=1990, prompt_truncated=True,
            verbalized_confidence=0.9, logprob_confidence=0.9312,
        )
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("down")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            auto_annotate(self.conn, transaction_ids=["t_tel"])

        reasoning, _ = self._stored_reasoning("t_tel")
        trace = json.loads(reasoning)
        assert trace["llm_model"] == "qwen3.5:4b"
        assert trace["prompt_tokens"] == 1990
        assert trace["prompt_truncated"] is True
        assert trace["verbalized_confidence"] == pytest.approx(0.9)
        assert trace["logprob_confidence"] == pytest.approx(0.9312)

    def test_review_queue_endpoint_exposes_trace_in_dev_mode(self):
        """The review-queue endpoint parses the stored JSON only when dev_mode is on."""
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.db.queries.app_settings import set_dev_mode
        from finance_copilot.main import app
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResponse

        self._enable_dev_mode()
        _insert_txn(self.conn, "t_q", "mystery vendor for queue")
        llm_result = AnnotationResponse(category="Uncategorized", confidence=0.3,
                                        reasoning="Weak signal.")
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("down")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            auto_annotate(self.conn, transaction_ids=["t_q"])

        app.dependency_overrides[api_get_db] = lambda: self.conn
        try:
            client = TestClient(app)
            resp = client.get("/api/annotations/review-queue")
            assert resp.status_code == 200
            item = next(i for i in resp.json() if i["transaction_id"] == "t_q")
            assert item["reasoning"] is not None
            assert item["reasoning"]["stage"] == "llm"

            # Dev mode off → no reasoning field leaks out.
            set_dev_mode(self.conn, False)
            self.conn.commit()
            resp = client.get("/api/annotations/review-queue")
            item = next(i for i in resp.json() if i["transaction_id"] == "t_q")
            assert "reasoning" not in item
        finally:
            app.dependency_overrides.pop(api_get_db, None)


class TestRunSummary:
    """The run-level summary aggregates stored traces into a stage funnel,
    distributions, and near-miss lists; the endpoint is gated behind dev mode."""

    def setup_method(self):
        self.conn = _make_conn()
        _insert_statement(self.conn)

    def teardown_method(self):
        self.conn.close()

    def _annotate_mixed(self):
        """A rule hit (auto-accepted) + a low-confidence llm miss (routed to
        review), so the funnel spans two stages and the review path is exercised."""
        from finance_copilot.pipeline.annotate import auto_annotate
        from finance_copilot.pipeline.llm import AnnotationResult

        _insert_txn(self.conn, "s_rule", "Netflix subscription")
        _insert_txn(self.conn, "s_llm", "mystery vendor zzz")
        # Verbalized 0.5 → after ~0.85 dampening lands well below the review
        # threshold, i.e. a clear review-queue miss regardless of exact factor.
        llm_result = AnnotationResult(
            category="Shopping", confidence=0.5, reasoning="guess",
            model_name="m", prompt_tokens=900, prompt_truncated=False,
        )
        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("down")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", return_value=llm_result):
            auto_annotate(self.conn, transaction_ids=["s_rule", "s_llm"])

    def test_run_summary_funnel_and_histograms(self):
        from finance_copilot.pipeline.run_summary import run_summary

        self._annotate_mixed()
        s = run_summary(self.conn)
        assert s["total"] == 2
        stages = {row["stage"]: row for row in s["stage_funnel"]}
        assert stages["rule"]["count"] == 1
        assert stages["rule"]["auto_accepted"] == 1
        assert stages["llm"]["count"] == 1
        assert stages["llm"]["review"] == 1
        assert s["review_count"] == 1
        assert s["auto_accepted_count"] == 1
        assert sum(s["confidence"]["counts"]) == 2
        assert s["truncated"] is False

    def test_run_summary_truncates_and_flags(self, monkeypatch):
        # 4.3: beyond the scan cap the summary reports truncated=True and only
        # aggregates the capped window rather than scanning the whole corpus.
        from finance_copilot.config import settings
        from finance_copilot.db.queries.annotations import insert_annotation
        from finance_copilot.models.annotation import Annotation
        from finance_copilot.pipeline.run_summary import run_summary

        monkeypatch.setattr(settings, "run_summary_max_rows", 3)
        for i in range(5):
            _insert_txn(self.conn, f"c{i}", f"vendor {i}")
            insert_annotation(self.conn, Annotation(
                transaction_id=f"c{i}", category="Shopping", confidence=0.9, source="llm",
            ))
        self.conn.commit()

        s = run_summary(self.conn)
        assert s["truncated"] is True
        assert s["scan_cap"] == 3
        assert s["total"] == 3  # only the capped window is aggregated

    def test_run_summary_near_miss_confidence(self):
        """A model annotation whose confidence sits just under the review
        threshold is surfaced as a near-auto-accept tuning candidate."""
        from finance_copilot.db.queries.annotations import insert_annotation
        from finance_copilot.models.annotation import Annotation
        from finance_copilot.pipeline.run_summary import run_summary

        _insert_txn(self.conn, "s_near", "borderline vendor")
        # rag_direct is inserted un-dampened, so we control the exact confidence:
        # 0.82 is within the 0.05 band below the 0.85 review threshold.
        insert_annotation(self.conn, Annotation(
            transaction_id="s_near", category="Shopping", confidence=0.82,
            source="rag_direct",
        ))
        self.conn.commit()

        s = run_summary(self.conn)
        assert any(m["transaction_id"] == "s_near" for m in s["near_miss_confidence"])

    def test_run_summary_endpoint_gated_by_dev_mode(self):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.db.queries.app_settings import set_dev_mode
        from finance_copilot.main import app

        self._annotate_mixed()
        app.dependency_overrides[api_get_db] = lambda: self.conn
        try:
            client = TestClient(app)
            # Dev mode off → 404.
            assert client.get("/api/annotations/run-summary").status_code == 404
            set_dev_mode(self.conn, True)
            self.conn.commit()
            resp = client.get("/api/annotations/run-summary")
            assert resp.status_code == 200
            assert resp.json()["total"] == 2
        finally:
            app.dependency_overrides.pop(api_get_db, None)


class TestConfigEndpoint:
    def setup_method(self):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.main import app
        self.conn = _make_conn()
        app.dependency_overrides[api_get_db] = lambda: self.conn
        self.client = TestClient(app)

    def teardown_method(self):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.main import app
        app.dependency_overrides.pop(api_get_db, None)
        self.conn.close()

    def test_config_defaults_to_env_when_unset(self):
        """With no stored row, GET falls back to the DEV_MODE env default (False)."""
        with patch("finance_copilot.config.settings.dev_mode", False):
            resp = self.client.get("/api/config")
        assert resp.status_code == 200
        assert resp.json()["dev_mode"] is False

    def test_put_toggles_and_persists(self):
        """PUT writes app_settings; subsequent GET reflects it regardless of env."""
        put = self.client.put("/api/config", json={"dev_mode": True})
        assert put.status_code == 200
        assert put.json()["dev_mode"] is True

        # Even with the env default False, the stored value wins.
        with patch("finance_copilot.config.settings.dev_mode", False):
            assert self.client.get("/api/config").json()["dev_mode"] is True

        self.client.put("/api/config", json={"dev_mode": False})
        assert self.client.get("/api/config").json()["dev_mode"] is False

    def test_stored_value_overrides_env(self):
        from finance_copilot.db.queries.app_settings import set_dev_mode
        set_dev_mode(self.conn, True)
        self.conn.commit()
        with patch("finance_copilot.config.settings.dev_mode", False):
            assert self.client.get("/api/config").json()["dev_mode"] is True


# ---------------------------------------------------------------------------
# Stage-1 person-history gate
# ---------------------------------------------------------------------------

class TestPersonHistoryGate:
    """The known-person rule keeps 0.95 only when the person's own history does
    not contradict Transfers; an established non-Transfers prior routes to review."""

    def _conn_with_history(self, category: str, n: int):
        conn = _make_conn()
        _insert_statement(conn)
        for i in range(n):
            txn_id = f"hist{i}"
            conn.execute(
                """INSERT INTO transactions
                   (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key)
                   VALUES (?, 'stmt_01', ?, 100.0, 'debit', ?, 'PRIYA MALHOTRA')""",
                (txn_id, f"2026-01-{i+1:02d}", "UPI/PRIYA MALHOTRA/1234567890/UPI"),
            )
            conn.execute(
                """INSERT INTO annotations (id, transaction_id, category, confidence, source)
                   VALUES (?, ?, ?, 1.0, 'manual')""",
                (f"ann{i}", txn_id, category),
            )
        conn.commit()
        return conn

    def _txn(self):
        return {"id": "t_new", "raw_description": "UPI/PRIYA MALHOTRA/9999999999/UPI", "debit_credit": "debit", "counterparty_key": 'PRIYA MALHOTRA',
                "upi_meta": json.dumps({"vpa": "priya@okhdfc", "ref": "9", "note": ""}),
                "txn_date": "2026-02-01", "amount": 500.0}

    def _people(self):
        return [("Priya", "priya@okhdfc", None)]

    def test_non_transfers_history_routes_to_review(self):
        from finance_copilot.config import settings
        from finance_copilot.pipeline.annotate import rule_annotation
        conn = self._conn_with_history("Entertainment", 4)
        result, trace = rule_annotation(conn, self._txn(), self._people(), as_of="2026-02-01")
        assert result is not None
        assert result.category == "Transfers"  # label never changed, only routing
        assert result.confidence <= settings.rag_defer_confidence_cap
        assert "person_history_disagrees" in trace.caps_applied

    def test_transfers_history_keeps_fast_path(self):
        from finance_copilot.pipeline.annotate import rule_annotation
        conn = self._conn_with_history("Transfers", 4)
        result, trace = rule_annotation(conn, self._txn(), self._people(), as_of="2026-02-01")
        assert result.confidence == 0.95
        assert trace.caps_applied == []

    def test_cold_start_keeps_fast_path(self):
        from finance_copilot.pipeline.annotate import rule_annotation
        conn = _make_conn()
        _insert_statement(conn)
        result, trace = rule_annotation(conn, self._txn(), self._people(), as_of="2026-02-01")
        assert result.confidence == 0.95

    def test_keyword_rule_not_gated(self):
        from finance_copilot.pipeline.annotate import rule_annotation
        conn = self._conn_with_history("Entertainment", 4)
        txn = {"id": "t_kw", "raw_description": "Swiggy food order", "counterparty_key": None, "upi_meta": None,
               "txn_date": "2026-02-01", "amount": 300.0, "debit_credit": "debit"}
        result, trace = rule_annotation(conn, txn, [], as_of=None)
        assert result is not None
        assert result.confidence == 0.95


class TestPersonTokenMatching:
    """person_token_matches: explicit token semantics (VPA vs name fragment)."""

    def _m(self, token, vpa=None, key=None, desc=""):
        from finance_copilot.db.queries.people import person_token_matches
        return person_token_matches(token, vpa, key, desc)

    def test_name_token_prefix_matches_counterparty_word(self):
        assert self._m("meena", key="MEENA VERMA")
        assert self._m("priya", key="PRIYA MALHOTRA")

    def test_name_token_matches_second_word_prefix(self):
        assert self._m("verma", key="MEENA VERMA")

    def test_name_token_does_not_substring_match_merchant(self):
        # old behavior: 'priya' in 'upi/vapriya foods/...' would fire
        assert not self._m("priya", key="VAPRIYA FOODS", desc="upi/vapriya foods/123/upi")

    def test_short_token_no_longer_fires_mid_word(self):
        assert not self._m("ma", key="IMRAN ALI SO NA", desc="upi/imran ali so na/1/salaman")
        assert self._m("ma", key="MA KITCHEN")  # still a legitimate word prefix

    def test_vpa_token_exact_only_when_vpa_present(self):
        assert self._m("rahul@okaxis", vpa="rahul@okaxis")
        assert not self._m("rahul@okaxis", vpa="notrahul@okaxis")

    def test_vpa_token_falls_back_to_desc_substring_without_vpa(self):
        assert self._m("rahul@okaxis", desc="imps rahul@okaxis transfer")

    def test_name_token_word_boundary_fallback_without_key(self):
        assert self._m("meena", desc="imps to meena verma ref 12")
        assert not self._m("meena", desc="imps to notmeena ref 12")


# ---------------------------------------------------------------------------
# Learned merchant memory (stage 1.5)
# ---------------------------------------------------------------------------

class TestLearnedRules:
    def _conn(self):
        conn = _make_conn()
        _insert_statement(conn)
        return conn

    def _add(self, conn, txn_id, key, category, source="manual", subcategory=None,
             merchant=None, tags="", txn_date="2026-01-10", annotated_at="2026-01-10",
             debit_credit="debit"):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key) "
            "VALUES (?, 'stmt_01', ?, 100.0, ?, ?, ?)",
            (txn_id, txn_date, debit_credit, f"UPI/{key}/1/UPI", key),
        )
        conn.execute(
            "INSERT INTO annotations (id, transaction_id, category, subcategory, merchant, tags, confidence, source, annotated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, 1.0, ?, ?)",
            (f"ann_{txn_id}", txn_id, category, subcategory, merchant, tags, source, annotated_at),
        )
        conn.commit()

    def test_promotes_at_support_and_purity(self):
        from finance_copilot.db.queries.learned_rules import lookup_learned_rule
        conn = self._conn()
        for i in range(3):
            self._add(conn, f"s{i}", "SWIGGY", "Food & Dining", subcategory="Delivery", merchant="Swiggy")
        rule = lookup_learned_rule(conn, "SWIGGY", "debit", before_txn_date="2099-01-01")
        assert rule is not None
        assert rule.category == "Food & Dining"
        assert rule.subcategory == "Delivery"
        assert rule.merchant == "Swiggy"
        assert rule.support == 3 and rule.total == 3 and rule.purity == 1.0

    def test_suppressed_rule_not_returned(self):
        from finance_copilot.db.queries.learned_rules import (
            list_learned_rules,
            lookup_learned_rule,
            restore_learned_rule,
            suppress_learned_rule,
        )
        conn = self._conn()
        for i in range(3):
            self._add(conn, f"s{i}", "SWIGGY", "Food & Dining", merchant="Swiggy")
        assert lookup_learned_rule(conn, "SWIGGY", "debit", before_txn_date="2099-01-01") is not None

        suppress_learned_rule(conn, "SWIGGY", "debit")
        conn.commit()
        assert lookup_learned_rule(conn, "SWIGGY", "debit", before_txn_date="2099-01-01") is None
        assert all(r.counterparty_key != "SWIGGY" for r in list_learned_rules(conn))

        # Idempotent, and restore brings it back.
        suppress_learned_rule(conn, "SWIGGY", "debit")
        assert restore_learned_rule(conn, "SWIGGY", "debit") is True
        assert restore_learned_rule(conn, "SWIGGY", "debit") is False
        conn.commit()
        assert lookup_learned_rule(conn, "SWIGGY", "debit", before_txn_date="2099-01-01") is not None

    def test_refund_neither_breaks_nor_receives_the_payment_rule(self):
        """A rule is per counterparty and direction: a merchant's refund credit
        doesn't dilute its payment rule, and the payment rule never labels refunds."""
        from finance_copilot.db.queries.learned_rules import list_learned_rules, lookup_learned_rule
        conn = self._conn()
        for i in range(3):
            self._add(conn, f"p{i}", "PRACTO TECHNOLO", "Health")
        self._add(conn, "r0", "PRACTO TECHNOLO", "Income", debit_credit="credit")
        debit_rule = lookup_learned_rule(conn, "PRACTO TECHNOLO", "debit", before_txn_date="2099-01-01")
        assert debit_rule is not None and debit_rule.category == "Health" and debit_rule.purity == 1.0
        credit_rule = lookup_learned_rule(conn, "PRACTO TECHNOLO", "credit", before_txn_date="2099-01-01")
        assert credit_rule.category == "Income"
        listed = list_learned_rules(conn)
        assert [(r.direction, r.category) for r in listed] == [("debit", "Health"), ("credit", "Income")]

    def test_below_support_not_promoted_once_labels_disagree(self):
        from finance_copilot.db.queries.learned_rules import lookup_learned_rule
        conn = self._conn()
        self._add(conn, "s0", "SWIGGY", "Food & Dining")
        self._add(conn, "s1", "SWIGGY", "Food & Dining")
        assert lookup_learned_rule(conn, "SWIGGY", "debit", before_txn_date="2099-01-01").support == 2
        self._add(conn, "s2", "SWIGGY", "Shopping")
        assert lookup_learned_rule(conn, "SWIGGY", "debit", before_txn_date="2099-01-01") is None

    def test_low_purity_not_promoted(self):
        from finance_copilot.db.queries.learned_rules import lookup_learned_rule
        conn = self._conn()
        # 3 Food, 2 Shopping → purity 0.6 < 0.9
        for i in range(3):
            self._add(conn, f"f{i}", "MIXED", "Food & Dining")
        for i in range(2):
            self._add(conn, f"sh{i}", "MIXED", "Shopping")
        assert lookup_learned_rule(conn, "MIXED", "debit", before_txn_date="2099-01-01") is None

    def test_machine_labels_do_not_promote(self):
        from finance_copilot.db.queries.learned_rules import lookup_learned_rule
        conn = self._conn()
        for i in range(4):
            self._add(conn, f"m{i}", "BOTMERCH", "Shopping", source="llm")
        assert lookup_learned_rule(conn, "BOTMERCH", "debit", before_txn_date="2099-01-01") is None  # no verified labels

    def test_causal_cutoff_excludes_future_labels(self):
        from finance_copilot.db.queries.learned_rules import lookup_learned_rule
        conn = self._conn()
        for i in range(3):
            self._add(conn, f"c{i}", "SWIGGY", "Food & Dining", txn_date=f"2026-02-0{i+1}")
        # Scoring a txn dated before the history sees nothing.
        assert lookup_learned_rule(conn, "SWIGGY", "debit", before_txn_date="2026-01-15") is None
        # Dated after, it fires.
        assert lookup_learned_rule(conn, "SWIGGY", "debit", before_txn_date="2026-03-01") is not None

    def test_excludes_self(self):
        from finance_copilot.db.queries.learned_rules import lookup_learned_rule
        conn = self._conn()
        self._add(conn, "e0", "SWIGGY", "Food & Dining")
        assert lookup_learned_rule(conn, "SWIGGY", "debit", before_txn_date="2099-01-01", exclude_transaction_id="e0") is None

    def test_list_matches_per_key_lookup(self):
        # 4.2: the single-query listing must agree exactly with the per-key
        # lookup for every counterparty, promoted or not.
        from finance_copilot.db.queries.learned_rules import list_learned_rules, lookup_learned_rule
        conn = self._conn()
        for i in range(3):  # promoted
            self._add(conn, f"sw{i}", "SWIGGY", "Food & Dining", merchant="Swiggy")
        for i in range(4):  # promoted, higher support → sorts first
            self._add(conn, f"li{i}", "LICIOUS", "Food & Dining", merchant="Licious")
        for i in range(3):  # low purity → not promoted
            self._add(conn, f"mf{i}", "MIXED", "Food & Dining")
        for i in range(2):
            self._add(conn, f"ms{i}", "MIXED", "Shopping")
        self._add(conn, "bot0", "BOTMERCH", "Shopping", source="llm")  # unverified

        listed = list_learned_rules(conn)
        # Only the two established keys appear, support-desc.
        assert [r.counterparty_key for r in listed] == ["LICIOUS", "SWIGGY"]
        for r in listed:
            direct = lookup_learned_rule(conn, r.counterparty_key, "debit", before_txn_date="2099-01-01")
            assert direct is not None
            assert (r.category, r.subcategory, r.merchant, r.support, r.total, r.purity) == (
                direct.category, direct.subcategory, direct.merchant,
                direct.support, direct.total, direct.purity,
            )
        for key in ("MIXED", "BOTMERCH"):
            assert lookup_learned_rule(conn, key, "debit", before_txn_date="2099-01-01") is None
            assert all(r.counterparty_key != key for r in listed)

    def test_pipeline_stage_applies_when_enabled(self, monkeypatch):
        from finance_copilot.config import settings
        from finance_copilot.pipeline.annotate import rule_annotation
        monkeypatch.setattr(settings, "learned_rule_enabled", True)
        conn = self._conn()
        for i in range(3):
            self._add(conn, f"s{i}", "KANAK SWEETS", "Food & Dining", merchant="Kanak Sweets",
                      txn_date="2026-01-05")
        txn = {"id": "new", "raw_description": "UPI/KANAK SWEETS/9/UPI", "counterparty_key": "KANAK SWEETS",
               "upi_meta": None, "txn_date": "2026-02-01", "amount": 400.0, "debit_credit": "debit"}
        result, trace = rule_annotation(conn, txn, [], as_of=None)
        assert result is not None
        assert result.source == "learned_rule"
        assert result.category == "Food & Dining"
        assert trace.stage == "learned_rule"

    def test_pipeline_stage_inert_when_disabled(self, monkeypatch):
        from finance_copilot.config import settings
        from finance_copilot.pipeline.annotate import rule_annotation
        monkeypatch.setattr(settings, "learned_rule_enabled", False)
        conn = self._conn()
        for i in range(3):
            self._add(conn, f"s{i}", "KANAK SWEETS", "Food & Dining")
        txn = {"id": "new", "raw_description": "UPI/KANAK SWEETS/9/UPI", "counterparty_key": "KANAK SWEETS",
               "upi_meta": None, "txn_date": "2026-02-01", "amount": 400.0, "debit_credit": "debit"}
        result, trace = rule_annotation(conn, txn, [], as_of=None)
        assert result is None  # falls through to RAG

    def test_person_rule_takes_priority(self, monkeypatch):
        from finance_copilot.config import settings
        from finance_copilot.pipeline.annotate import rule_annotation
        monkeypatch.setattr(settings, "learned_rule_enabled", True)
        conn = self._conn()
        # Even if a merchant-style history exists, a known person wins stage 1.
        for i in range(3):
            self._add(conn, f"s{i}", "MEENA VERMA", "Food & Dining")
        txn = {"id": "new", "raw_description": "UPI/MEENA VERMA/9/UPI",
               "counterparty_key": "MEENA VERMA", "upi_meta": None,
               "txn_date": "2026-02-01", "amount": 100.0, "debit_credit": "debit"}
        result, _ = rule_annotation(conn, txn, [("ma", "meena", None)], as_of=None)
        assert result.source == "rule"
        assert result.subcategory == "Peer Transfer"


class TestInsertAnnotationNoClobber:
    """insert_annotation must never overwrite an existing annotation's history."""

    def setup_method(self):
        self.conn = _make_conn()
        _insert_statement(self.conn)

    def teardown_method(self):
        self.conn.close()

    def test_insert_returns_true_then_false_on_conflict(self):
        from finance_copilot.db.queries.annotations import insert_annotation
        from finance_copilot.models.annotation import Annotation

        _insert_txn(self.conn, "tx", "Amazon shopping")
        first = insert_annotation(self.conn, Annotation(
            transaction_id="tx", category="Shopping", confidence=1.0, source="manual",
        ))
        second = insert_annotation(self.conn, Annotation(
            transaction_id="tx", category="Food & Dining", confidence=0.3, source="llm",
        ))
        assert first is True
        assert second is False

    def test_conflict_preserves_original_row(self):
        from finance_copilot.db.queries.annotations import (
            get_annotation_by_transaction,
            insert_annotation,
            update_annotation,
        )
        from finance_copilot.models.annotation import Annotation

        _insert_txn(self.conn, "tx", "Amazon shopping")
        insert_annotation(self.conn, Annotation(
            transaction_id="tx", category="Shopping", confidence=1.0, source="llm",
        ))
        # A manual edit records original_source; a later machine insert must not wipe it.
        ann = get_annotation_by_transaction(self.conn, "tx")
        update_annotation(self.conn, ann["id"], {"category": "Groceries"})
        self.conn.commit()

        insert_annotation(self.conn, Annotation(
            transaction_id="tx", category="Travel", confidence=0.2, source="llm",
        ))
        after = get_annotation_by_transaction(self.conn, "tx")
        assert after["category"] == "Groceries"       # manual edit survives
        assert after["source"] == "manual"
        assert after["original_source"] == "llm"       # history intact
