"""API route tests: annotation PATCH/confirm semantics, feedback recording, upload dedup."""
from __future__ import annotations

import sqlite3
import tempfile
from datetime import date
from pathlib import Path
from unittest.mock import call, patch

import pytest
from fastapi.testclient import TestClient

from finance_copilot.db.connection import init_db
from finance_copilot.db.queries.annotations import get_annotation_by_transaction, insert_annotation
from finance_copilot.models.annotation import Annotation


def _make_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    init_db(conn)
    return conn


def _seed_annotated_txn(conn, txn_id="t1", ann_id="a1", source="llm", **ann_fields):
    conn.execute(
        "INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')"
    )
    conn.execute(
        """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
           VALUES (?, 's1', '2026-01-15', 100.0, 'debit', 'SOME MERCHANT')""",
        (txn_id,),
    )
    defaults = dict(
        transaction_id=txn_id, category="Shopping", subcategory="Online Shopping",
        merchant="SomeShop", tags="shopping", confidence=0.7, source=source,
    )
    defaults.update(ann_fields)
    ann = Annotation(id=ann_id, **defaults)
    insert_annotation(conn, ann)
    conn.commit()
    return ann


@pytest.fixture
def client_conn():
    from finance_copilot.api.deps import get_db as api_get_db
    from finance_copilot.main import app

    conn = _make_conn()
    app.dependency_overrides[api_get_db] = lambda: conn
    # Embedding service isn't available in tests - stub the best-effort embed call.
    # No context manager on TestClient: lifespan would migrate the real settings.db_path.
    # Background re-embeds open their own connection to settings.db_path (the
    # real ledger in a dev checkout) - never let a test reach it.
    with patch("finance_copilot.actions.write_labels.embed_transaction", return_value=False) as embed_mock, \
            patch("finance_copilot.api.routes.annotations._embed_in_background"):
        client = TestClient(app)
        yield client, conn, embed_mock
    app.dependency_overrides.pop(api_get_db, None)
    conn.close()


class TestHealthLocalEmbeddings:
    """Pythons without onnxruntime wheels install without fastembed; health says so."""

    @pytest.mark.parametrize("installed", [True, False])
    def test_reports_whether_builtin_embeddings_can_run(self, client_conn, installed):
        client, _, _ = client_conn
        with patch(
            "finance_copilot.pipeline.embed.local_embeddings_installed", return_value=installed
        ):
            assert client.get("/api/health").json()["local_embeddings_available"] is installed

    def test_local_provider_without_fastembed_is_unavailable(self, client_conn, monkeypatch):
        from finance_copilot.config import settings
        client, _, _ = client_conn
        monkeypatch.setattr(settings, "embedding_provider", "local")
        with patch(
            "finance_copilot.pipeline.embed.local_embeddings_installed", return_value=False
        ):
            assert client.get("/api/health").json()["embeddings"] == "unavailable"


class TestHealthSaysWhatSortingUses:
    """With no model to ask, the health message says so in the app's own words."""

    def test_no_model_means_rules_and_remembered_payees_only(self, client_conn, monkeypatch):
        from finance_copilot.config import settings
        client, _, _ = client_conn
        monkeypatch.setattr(settings, "llm_provider", "none")
        message = client.get("/api/health").json()["ai_message"]
        assert message.startswith("Only your rules and remembered payees are categorising")

    def test_an_unreachable_ollama_says_the_same(self, client_conn, monkeypatch):
        from finance_copilot.config import settings
        client, _, _ = client_conn
        monkeypatch.setattr(settings, "llm_provider", "ollama")
        # Never ask a real Ollama: the answer must not depend on this machine.
        with patch("finance_copilot.main.httpx.get", side_effect=OSError("refused")):
            message = client.get("/api/health").json()["ai_message"]
        assert "Ollama isn't reachable" in message
        assert "rules and remembered payees" in message


class TestApiTokenGate:
    """4.9: when settings.api_token is set, /api requests (except health) need it."""

    def test_no_token_configured_allows_everything(self, client_conn):
        client, conn, _ = client_conn
        assert client.get("/api/categories").status_code == 200
        assert client.get("/api/health").json()["auth_required"] is False

    def test_token_required_when_configured(self, client_conn, monkeypatch):
        from finance_copilot.config import settings
        client, conn, _ = client_conn
        monkeypatch.setattr(settings, "api_token", "s3cret")

        # Health is always reachable and advertises that auth is on.
        health = client.get("/api/health")
        assert health.status_code == 200
        assert health.json()["auth_required"] is True

        # A protected route is blocked without the token, allowed with it.
        assert client.get("/api/categories").status_code == 401
        assert client.get("/api/categories", headers={"Authorization": "Bearer wrong"}).status_code == 401
        ok = client.get("/api/categories", headers={"Authorization": "Bearer s3cret"})
        assert ok.status_code == 200
        # X-API-Token header works too.
        assert client.get("/api/categories", headers={"X-API-Token": "s3cret"}).status_code == 200

    @pytest.mark.parametrize("path", ["/docs", "/redoc", "/openapi.json"])
    def test_api_docs_gated_when_token_set(self, client_conn, monkeypatch, path):
        # Review M3: the schema routes live outside /api/ and bypassed the gate.
        from finance_copilot.config import settings
        client, _, _ = client_conn
        assert client.get(path).status_code == 200
        monkeypatch.setattr(settings, "api_token", "s3cret")
        assert client.get(path).status_code == 401
        assert client.get(path, headers={"X-API-Token": "s3cret"}).status_code == 200

    def test_token_compared_in_constant_time(self, client_conn, monkeypatch):
        from finance_copilot.config import settings
        client, _, _ = client_conn
        monkeypatch.setattr(settings, "api_token", "s3cret")
        with patch("finance_copilot.main.secrets.compare_digest", wraps=__import__("secrets").compare_digest) as cmp:
            assert client.get("/api/categories", headers={"X-API-Token": "s3cret"}).status_code == 200
        # Asked twice: by the check for other web pages, then by the token gate.
        assert cmp.call_args_list == [call(b"s3cret", b"s3cret")] * 2
        # Non-ASCII junk must be a clean 401, not a 500 from compare_digest.
        assert client.get("/api/categories", headers={"Authorization": b"Bearer t\xc3\xb6ken"}).status_code == 401


class TestAnnotationPatch:
    def test_patch_updates_field(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn)
        resp = client.patch("/api/annotations/a1", json={"category": "Entertainment"})
        assert resp.status_code == 200
        assert resp.json()["category"] == "Entertainment"

    def test_patch_explicit_null_clears_nullable_field(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn)
        resp = client.patch("/api/annotations/a1", json={"subcategory": None, "merchant": None})
        assert resp.status_code == 200
        body = resp.json()
        assert body["subcategory"] is None
        assert body["merchant"] is None

    def test_patch_omitted_fields_untouched(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn)
        resp = client.patch("/api/annotations/a1", json={"category": "Entertainment"})
        body = resp.json()
        assert body["subcategory"] == "Online Shopping"
        assert body["merchant"] == "SomeShop"

    def test_patch_null_category_rejected(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn)
        resp = client.patch("/api/annotations/a1", json={"category": None})
        assert resp.status_code == 422

    def test_patch_preserves_original_source(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, source="rag_direct")
        resp = client.patch("/api/annotations/a1", json={"category": "Entertainment"})
        body = resp.json()
        assert body["source"] == "manual"
        assert body["original_source"] == "rag_direct"

    def test_second_patch_keeps_first_original_source(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, source="llm")
        client.patch("/api/annotations/a1", json={"category": "Entertainment"})
        resp = client.patch("/api/annotations/a1", json={"category": "Travel"})
        assert resp.json()["original_source"] == "llm"

    def test_patch_404(self, client_conn):
        client, _, _ = client_conn
        resp = client.patch("/api/annotations/nope", json={"category": "X"})
        assert resp.status_code == 404

    def test_patch_triggers_embedding(self, client_conn):
        client, conn, embed_mock = client_conn
        _seed_annotated_txn(conn)
        client.patch("/api/annotations/a1", json={"category": "Entertainment"})
        embed_mock.assert_called_once_with(conn, "t1")


class TestFeedbackRecording:
    def _feedback_rows(self, conn):
        return {
            (r["source"], r["category"]): dict(r)
            for r in conn.execute("SELECT * FROM feedback_stats").fetchall()
        }

    @pytest.mark.parametrize("source", ["llm", "rag_prompted", "rag_direct", "rule"])
    def test_correction_recorded_for_all_model_sources(self, client_conn, source):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, source=source)
        client.patch("/api/annotations/a1", json={"category": "Entertainment"})
        rows = self._feedback_rows(conn)
        assert rows[(source, "Shopping")]["corrected"] == 1

    def test_confirm_recorded_for_rag_direct(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, source="rag_direct")
        resp = client.post("/api/annotations/a1/confirm", json={"category": "Shopping"})
        assert resp.status_code == 200
        rows = self._feedback_rows(conn)
        assert rows[("rag_direct", "Shopping")]["confirmed"] == 1

    def test_manual_source_records_no_feedback(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, source="manual")
        client.patch("/api/annotations/a1", json={"category": "Entertainment"})
        assert self._feedback_rows(conn) == {}


class TestJsonTags:
    def test_tags_with_commas_round_trip(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn)
        resp = client.patch("/api/annotations/a1", json={"tags": ["food, delivery", "weekend"]})
        assert resp.json()["tags"] == ["food, delivery", "weekend"]
        # And through the list endpoint too
        rows = client.get("/api/transactions?include=annotation").json()
        assert rows[0]["tags"] == ["food, delivery", "weekend"]

    def test_legacy_comma_string_still_parses(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, tags="food,delivery")  # pre-migration format
        rows = client.get("/api/transactions?include=annotation").json()
        assert rows[0]["tags"] == ["food", "delivery"]

    def test_clearing_tags_stores_empty_array(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn)
        resp = client.patch("/api/annotations/a1", json={"tags": []})
        assert resp.json()["tags"] == []
        raw = conn.execute("SELECT tags FROM annotations WHERE id='a1'").fetchone()[0]
        assert raw == "[]"


class TestCategoryIds:
    def test_insert_resolves_ids(self, client_conn):
        _, conn, _ = client_conn
        _seed_annotated_txn(conn, category="Shopping", subcategory="Online Shopping")
        row = conn.execute("SELECT category_id, subcategory_id FROM annotations WHERE id='a1'").fetchone()
        assert row["category_id"] == "cat_shopping"
        assert row["subcategory_id"] == "cat_shop_online"

    def test_insert_with_free_text_subcategory_leaves_id_null(self, client_conn):
        _, conn, _ = client_conn
        _seed_annotated_txn(conn, category="Shopping", subcategory="LLM Made This Up")
        row = conn.execute("SELECT category_id, subcategory_id FROM annotations WHERE id='a1'").fetchone()
        assert row["category_id"] == "cat_shopping"
        assert row["subcategory_id"] is None

    def test_patch_updates_ids(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn)
        client.patch("/api/annotations/a1", json={"category": "Entertainment", "subcategory": "Movies & OTT"})
        row = conn.execute("SELECT category_id, subcategory_id FROM annotations WHERE id='a1'").fetchone()
        assert row["category_id"] == "cat_entertainment"
        assert row["subcategory_id"] == "cat_ent_movies"

    def test_patch_unknown_category_rejected(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn)
        resp = client.patch("/api/annotations/a1", json={"category": "Subscriptions"})
        assert resp.status_code == 422

    def test_patch_subcategory_must_belong_to_category(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn)
        resp = client.patch(
            "/api/annotations/a1",
            json={"category": "Entertainment", "subcategory": "Groceries"},
        )
        assert resp.status_code == 422

    def test_create_unknown_category_rejected(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, txn_id="t9", ann_id="a9")
        conn.execute(
            """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
               VALUES ('t_new', 's1', '2026-01-16', 50.0, 'debit', 'X')"""
        )
        conn.commit()
        resp = client.post("/api/annotations", json={
            "transaction_id": "t_new", "category": "Nope", "source": "manual",
        })
        assert resp.status_code == 422

    def test_create_on_already_annotated_txn_conflicts(self, client_conn):
        # POST must not silently overwrite an existing annotation (4.5); it 409s
        # so the caller PATCHes instead of losing original_source/reasoning.
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, txn_id="t1", ann_id="a1", source="llm")
        resp = client.post("/api/annotations", json={
            "transaction_id": "t1", "category": "Shopping", "source": "manual",
        })
        assert resp.status_code == 409


class TestConfirmFlow:
    def test_confirm_sets_confidence_and_provenance(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, source="llm", confidence=0.6)
        resp = client.post("/api/annotations/a1/confirm", json={"category": "Shopping"})
        body = resp.json()
        assert body["confidence"] == 1.0
        assert body["source"] == "manual"
        assert body["original_source"] == "llm"

    def test_confirm_refuses_a_label_the_user_did_not_see(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, source="llm", confidence=0.6)
        resp = client.post("/api/annotations/a1/confirm", json={"category": "Travel"})
        assert resp.status_code == 409
        assert conn.execute("SELECT source FROM annotations WHERE id = 'a1'").fetchone()[0] == "llm"


class TestReviewSnooze:
    """4.15: skipping snoozes an item out of the queue persistently, with a
    surfaced count and a restore-all path."""

    def test_the_counts_name_no_limit_on_taking_an_answer_back(self, client_conn):
        client, _, _ = client_conn
        got = client.get("/api/annotations/review-queue/counts").json()
        assert not {"undo_retain_days", "undo_retain_answers"} & set(got)

    def test_skip_removes_from_queue_and_counts(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, txn_id="t1", ann_id="a1", source="llm", confidence=0.6)

        assert any(i["annotation_id"] == "a1" for i in client.get("/api/annotations/review-queue").json())

        resp = client.post("/api/annotations/review-queue/skip", json={"transaction_id": "t1"})
        assert resp.status_code == 200

        # Gone from the queue, counted as snoozed.
        assert all(i["annotation_id"] != "a1" for i in client.get("/api/annotations/review-queue").json())
        assert client.get("/api/annotations/review-queue/counts").json()["set_aside"] == 1

    def test_unsnooze_restores(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, txn_id="t1", ann_id="a1", source="llm", confidence=0.6)
        client.post("/api/annotations/review-queue/skip", json={"transaction_id": "t1"})

        resp = client.post("/api/annotations/review-queue/unsnooze")
        assert resp.json()["restored"] == 1
        assert any(i["annotation_id"] == "a1" for i in client.get("/api/annotations/review-queue").json())
        assert client.get("/api/annotations/review-queue/counts").json()["set_aside"] == 0

    def test_skip_unknown_transaction_404s(self, client_conn):
        client, _, _ = client_conn
        assert client.post("/api/annotations/review-queue/skip", json={"transaction_id": "nope"}).status_code == 404

    def test_correction_clears_snooze(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, txn_id="t1", ann_id="a1", source="llm", confidence=0.6)
        client.post("/api/annotations/review-queue/skip", json={"transaction_id": "t1"})
        # Correcting the annotation should drop the lingering snooze flag.
        client.patch("/api/annotations/a1", json={"category": "Food & Dining"})
        assert client.get("/api/annotations/review-queue/counts").json()["set_aside"] == 0


class TestTransactionsList:
    def _seed_many(self, conn, n=5):
        conn.execute(
            "INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')"
        )
        for i in range(n):
            conn.execute(
                """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
                   VALUES (?, 's1', ?, 50.0, 'debit', ?)""",
                (f"t{i}", f"2026-01-{10 + i:02d}", f"TXN {i}"),
            )
        conn.commit()

    def test_include_annotation_single_request(self, client_conn):
        client, conn, _ = client_conn
        self._seed_many(conn, 2)
        insert_annotation(conn, Annotation(
            id="a0", transaction_id="t0", category="Shopping", confidence=0.9, source="rule",
        ))
        conn.commit()

        rows = client.get("/api/transactions?include=annotation").json()
        by_id = {r["id"]: r for r in rows}
        assert by_id["t0"]["annotation_id"] == "a0"
        assert by_id["t0"]["category"] == "Shopping"
        assert by_id["t1"]["annotation_id"] is None

    def test_plain_list_has_no_annotation_columns(self, client_conn):
        client, conn, _ = client_conn
        self._seed_many(conn, 1)
        rows = client.get("/api/transactions").json()
        assert "annotation_id" not in rows[0]

    def test_cursor_pagination(self, client_conn):
        client, conn, _ = client_conn
        self._seed_many(conn, 5)
        # Default sort is newest-first (date desc), tie-broken by id.
        page1 = client.get("/api/transactions?limit=2").json()
        assert [r["id"] for r in page1] == ["t4", "t3"]
        page2 = client.get(f"/api/transactions?limit=2&after={page1[-1]['id']}").json()
        assert [r["id"] for r in page2] == ["t2", "t1"]
        page3 = client.get(f"/api/transactions?limit=2&after={page2[-1]['id']}").json()
        assert [r["id"] for r in page3] == ["t0"]

    def test_ascending_sort_by_date(self, client_conn):
        client, conn, _ = client_conn
        self._seed_many(conn, 3)
        rows = client.get("/api/transactions?order=asc").json()
        assert [r["id"] for r in rows] == ["t0", "t1", "t2"]

    def test_unknown_cursor_ignored(self, client_conn):
        client, conn, _ = client_conn
        self._seed_many(conn, 2)
        rows = client.get("/api/transactions?after=missing&limit=10").json()
        assert len(rows) == 2

    def test_amount_filter_and_amount_sort(self, client_conn):
        client, conn, _ = client_conn
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','t','1','2026-01')")
        for i, amt in enumerate([10.0, 500.0, 2000.0]):
            conn.execute(
                "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                "VALUES (?, 's1', '2026-01-10', ?, 'debit', ?)",
                (f"a{i}", amt, f"row {i}"),
            )
        conn.commit()
        # min/max window keeps only the middle row.
        mid = client.get("/api/transactions?min_amount=100&max_amount=1000").json()
        assert [r["id"] for r in mid] == ["a1"]
        # Sort by amount ascending.
        asc = client.get("/api/transactions?sort=amount&order=asc").json()
        assert [r["amount"] for r in asc] == [10.0, 500.0, 2000.0]

    def test_bulk_set_category(self, client_conn):
        client, conn, _ = client_conn
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','t','1','2026-01')")
        for i in range(3):
            conn.execute(
                "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                "VALUES (?, 's1', '2026-01-10', 10.0, 'debit', ?)",
                (f"b{i}", f"row {i}"),
            )
        conn.commit()
        # One already annotated by a model; two unannotated.
        insert_annotation(conn, Annotation(id="pre", transaction_id="b0", category="Shopping", confidence=0.4, source="llm"))
        conn.commit()

        resp = client.post("/api/annotations/bulk-category", json={
            "transaction_ids": ["b0", "b1", "b2"], "category": "Food & Dining", "subcategory": "Restaurants",
        })
        assert resp.json()["updated"] == 3
        rows = client.get("/api/transactions?include=annotation").json()
        by_id = {r["id"]: r for r in rows}
        for tid in ("b0", "b1", "b2"):
            assert by_id[tid]["category"] == "Food & Dining"
            assert by_id[tid]["subcategory"] == "Restaurants"
            assert by_id[tid]["source"] == "manual"
        # The pre-existing model label's history is preserved.
        assert by_id["b0"]["original_source"] == "llm"

    def test_bulk_skips_ids_that_no_longer_exist(self, client_conn):
        # Review M1: a transaction deleted since the page loaded used to trip the
        # annotations FK and 500 the whole batch.
        client, conn, _ = client_conn
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','t','1','2026-01')")
        conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) VALUES ('b0','s1','2026-01-10',10.0,'debit','x')")
        conn.commit()
        resp = client.post("/api/annotations/bulk-category", json={
            "transaction_ids": ["b0", "gone"], "category": "Food & Dining",
        })
        assert resp.status_code == 200
        assert {k: v for k, v in resp.json().items() if k != "change_id"} == {"updated": 1, "skipped": ["gone"]}
        assert get_annotation_by_transaction(conn, "b0")["category"] == "Food & Dining"

    def test_bulk_all_unknown_ids(self, client_conn):
        client, _, _ = client_conn
        resp = client.post("/api/annotations/bulk-category", json={
            "transaction_ids": ["x", "y"], "category": "Food & Dining",
        })
        assert {k: v for k, v in resp.json().items() if k != "change_id"} == {"updated": 0, "skipped": ["x", "y"]}

    def test_bulk_reembeds_after_responding(self, client_conn):
        # Review M2: re-embedding ran inline, one provider call per row.
        client, conn, embed_mock = client_conn
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','t','1','2026-01')")
        for i in range(3):
            conn.execute(
                "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                "VALUES (?, 's1', '2026-01-10', 10.0, 'debit', 'x')", (f"b{i}",))
        conn.commit()
        with patch("finance_copilot.api.routes.annotations._embed_in_background") as bg:
            client.post("/api/annotations/bulk-category", json={
                "transaction_ids": ["b0", "b1", "b2", "gone"], "category": "Food & Dining",
            })
        embed_mock.assert_not_called()
        bg.assert_called_once()
        with patch("finance_copilot.actions.write_labels.embed_transactions") as embed_many:
            bg.call_args.args[0](conn)
        assert embed_many.call_args.args[1] == ["b0", "b1", "b2"]

    def test_bulk_unknown_category_rejected(self, client_conn):
        client, conn, _ = client_conn
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','t','1','2026-01')")
        conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) VALUES ('b0','s1','2026-01-10',10.0,'debit','x')")
        conn.commit()
        resp = client.post("/api/annotations/bulk-category", json={"transaction_ids": ["b0"], "category": "Nope"})
        assert resp.status_code == 422


class TestTransactionsFilters:
    def _seed(self, conn):
        conn.execute(
            "INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')"
        )
        rows = [
            ("t_food", "UPI-SWIGGY-ORDER", '{"note": "friday biryani"}'),
            ("t_shop", "UPI-AMAZN-PAY", None),
            ("t_bare", "NEFT SALARY CREDIT", None),
        ]
        for txn_id, desc, upi_meta in rows:
            conn.execute(
                """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, upi_meta)
                   VALUES (?, 's1', '2026-01-15', 100.0, 'debit', ?, ?)""",
                (txn_id, desc, upi_meta),
            )
        insert_annotation(conn, Annotation(
            id="a_food", transaction_id="t_food", category="Food & Dining",
            merchant="Swiggy", confidence=0.9, source="rule",
        ))
        insert_annotation(conn, Annotation(
            id="a_shop", transaction_id="t_shop", category="Shopping",
            merchant="Amazon", confidence=0.7, source="llm",
        ))
        conn.commit()

    def _ids(self, client, query):
        return {r["id"] for r in client.get(f"/api/transactions?{query}").json()}

    def test_q_matches_description(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        assert self._ids(client, "q=swiggy") == {"t_food"}

    def test_q_matches_annotated_merchant(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        assert self._ids(client, "q=amazon") == {"t_shop"}

    def test_q_matches_upi_note(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        assert self._ids(client, "q=biryani") == {"t_food"}

    def test_q_like_wildcards_are_literal(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        assert self._ids(client, "q=%25") == set()  # '%' matches nothing literally

    def test_q_matches_amount(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)  # all rows are 100.0
        assert self._ids(client, "q=100") == {"t_food", "t_shop", "t_bare"}

    def test_q_amount_tolerates_rupee_and_commas(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        assert self._ids(client, "q=%E2%82%B9100") == {"t_food", "t_shop", "t_bare"}

    def test_q_whole_rupees_match_the_rupee_part(self, client_conn):
        # Review L2: "1200" should find ₹1,200.50, as the comment always promised;
        # a query with paise stays exact.
        client, conn, _ = client_conn
        self._seed(conn)
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
            "VALUES ('t_paise', 's1', '2026-01-15', 1200.5, 'debit', 'X'), "
            "('t_round', 's1', '2026-01-15', 1200.0, 'debit', 'Y'), "
            "('t_next', 's1', '2026-01-15', 1201.0, 'debit', 'Z')"
        )
        conn.commit()
        assert self._ids(client, "q=1200") == {"t_paise", "t_round"}
        assert self._ids(client, "q=1,200") == {"t_paise", "t_round"}
        assert self._ids(client, "q=1200.50") == {"t_paise"}
        assert self._ids(client, "q=1200.00") == {"t_round"}

    def test_q_non_matching_amount_empty(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        assert self._ids(client, "q=999") == set()

    def test_category_filter_multi(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        got = self._ids(client, "category=Food%20%26%20Dining,Shopping")
        assert got == {"t_food", "t_shop"}
        assert self._ids(client, "category=Shopping") == {"t_shop"}

    def test_source_filter(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        assert self._ids(client, "source=llm") == {"t_shop"}

    def test_merchant_filter_exact(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        assert self._ids(client, "merchant=Swiggy") == {"t_food"}

    def test_filters_compose_with_pagination(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        page1 = client.get("/api/transactions?category=Food%20%26%20Dining,Shopping&limit=1").json()
        assert len(page1) == 1
        page2 = client.get(
            f"/api/transactions?category=Food%20%26%20Dining,Shopping&limit=1&after={page1[0]['id']}"
        ).json()
        assert len(page2) == 1
        assert {page1[0]["id"], page2[0]["id"]} == {"t_food", "t_shop"}

    def test_facets_lists_scope_categories_and_sources(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        facets = client.get("/api/transactions/facets").json()
        # t_bare has no annotation, so Uncategorized is offered as a filter.
        assert facets["categories"] == ["Food & Dining", "Shopping", "Uncategorized"]
        assert facets["sources"] == ["llm", "rule"]

    def test_facets_omit_uncategorized_when_everything_is_sorted(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        conn.execute("DELETE FROM transactions WHERE id = 't_bare'")
        conn.commit()
        facets = client.get("/api/transactions/facets").json()
        assert facets["categories"] == ["Food & Dining", "Shopping"]

    def test_uncategorized_filter_includes_unannotated_rows(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        # A row annotated Uncategorized and one with no annotation at all are
        # the same bucket; a real label (Miscellaneous) is not.
        conn.execute(
            """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
               VALUES ('t_unc', 's1', '2026-01-16', 50.0, 'debit', 'MYSTERY')"""
        )
        conn.execute(
            """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
               VALUES ('t_misc', 's1', '2026-01-17', 60.0, 'debit', 'ODD')"""
        )
        insert_annotation(conn, Annotation(
            id="a_unc", transaction_id="t_unc", category="Uncategorized",
            confidence=0.1, source="llm",
        ))
        insert_annotation(conn, Annotation(
            id="a_misc", transaction_id="t_misc", category="Miscellaneous",
            confidence=0.5, source="manual",
        ))
        conn.commit()
        assert self._ids(client, "category=Uncategorized") == {"t_bare", "t_unc"}
        assert self._ids(client, "category=Uncategorized,Shopping") == {"t_bare", "t_unc", "t_shop"}
        assert self._ids(client, "category=Miscellaneous") == {"t_misc"}

    def test_summary_describes_exactly_the_filtered_rows(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        conn.execute(
            """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
               VALUES ('t_in', 's1', '2026-01-20', 250.5, 'credit', 'REFUND')"""
        )
        conn.commit()
        for query in ("", "category=Uncategorized", "category=Shopping", "q=swiggy",
                      "month=2026-01&min_amount=200", "month=2025-12"):
            rows = client.get(f"/api/transactions?{query}").json()
            summary = client.get(f"/api/transactions/summary?{query}").json()
            assert summary == {
                "count": len(rows),
                "money_out": round(sum(r["amount"] for r in rows if r["debit_credit"] == "debit"), 2),
                "money_in": round(sum(r["amount"] for r in rows if r["debit_credit"] == "credit"), 2),
            }, query
        everything = client.get("/api/transactions/summary").json()
        assert everything == {"count": 4, "money_out": 300.0, "money_in": 250.5}

    def test_facets_respect_month_scope(self, client_conn):
        client, conn, _ = client_conn
        self._seed(conn)
        facets = client.get("/api/transactions/facets?month=2025-12").json()
        assert facets == {"categories": [], "sources": []}


class TestCategoryAccuracy:
    """4.19: per-category accuracy from human feedback, weakest first + sample size."""

    def _feedback(self, conn, category, confirmed, corrected, source="llm"):
        conn.execute(
            "INSERT INTO feedback_stats (source, category, confirmed, refined, corrected) VALUES (?, ?, ?, 0, ?)",
            (source, category, confirmed, corrected),
        )
        conn.commit()

    def test_ranks_weakest_first_with_sample_size(self, client_conn):
        client, conn, _ = client_conn
        self._feedback(conn, "Shopping", confirmed=9, corrected=1)   # 90%
        self._feedback(conn, "Miscellaneous", confirmed=2, corrected=6)  # 25%
        self._feedback(conn, "Food & Dining", confirmed=5, corrected=0)  # 100%
        rows = client.get("/api/annotations/accuracy").json()
        assert [r["category"] for r in rows] == ["Miscellaneous", "Shopping", "Food & Dining"]
        misc = rows[0]
        assert misc["reviewed"] == 8 and misc["changed"] == 6
        assert abs(misc["accuracy"] - 0.25) < 1e-6

    def test_below_min_reviews_excluded(self, client_conn):
        client, conn, _ = client_conn
        self._feedback(conn, "Travel", confirmed=1, corrected=1)  # only 2 reviews < 3
        rows = client.get("/api/annotations/accuracy").json()
        assert all(r["category"] != "Travel" for r in rows)


class TestCategoryManagement:
    """4.13: add / rename / merge subcategories, keeping annotation names in sync."""

    def _parent(self, client):
        cats = client.get("/api/categories").json()
        return next(c for c in cats if c["name"] == "Food & Dining" and c["parent_id"] is None)

    def test_add_top_level_category(self, client_conn):
        client, conn, _ = client_conn
        resp = client.post("/api/categories", json={"name": "  Pet   Care "})
        assert resp.status_code == 201
        assert resp.json()["name"] == "Pet Care"
        cats = client.get("/api/categories").json()
        assert any(c["name"] == "Pet Care" and c["parent_id"] is None for c in cats)

    def test_add_category_rejects_duplicate_and_empty(self, client_conn):
        client, conn, _ = client_conn
        assert client.post("/api/categories", json={"name": "food & dining"}).status_code == 422
        assert client.post("/api/categories", json={"name": "   "}).status_code == 422

    def test_new_category_usable_for_annotation(self, client_conn):
        client, conn, _ = client_conn
        client.post("/api/categories", json={"name": "Pet Care"})
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','t','1','2026-01')")
        conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                     "VALUES ('tx','s1','2026-01-10',10.0,'debit','x')")
        conn.commit()
        resp = client.post("/api/annotations", json={"transaction_id": "tx", "category": "Pet Care", "source": "manual"})
        assert resp.status_code in (200, 201)
        row = conn.execute("SELECT category, category_id FROM annotations WHERE transaction_id='tx'").fetchone()
        assert row["category"] == "Pet Care" and row["category_id"]

    def test_add_subcategory(self, client_conn):
        client, conn, _ = client_conn
        parent = self._parent(client)
        resp = client.post("/api/categories/subcategories", json={"parent_id": parent["id"], "name": "Street Food"})
        assert resp.status_code == 201
        cats = client.get("/api/categories").json()
        assert any(c["name"] == "Street Food" and c["parent_id"] == parent["id"] for c in cats)

    def test_add_duplicate_rejected(self, client_conn):
        client, conn, _ = client_conn
        parent = self._parent(client)
        client.post("/api/categories/subcategories", json={"parent_id": parent["id"], "name": "Zzz"})
        dup = client.post("/api/categories/subcategories", json={"parent_id": parent["id"], "name": "zzz"})
        assert dup.status_code == 422

    def test_rename_cascades_to_annotations(self, client_conn):
        client, conn, _ = client_conn
        parent = self._parent(client)
        sub_id = client.post(
            "/api/categories/subcategories", json={"parent_id": parent["id"], "name": "Takeout"}
        ).json()["id"]
        # Annotate a txn with the new subcategory (resolves subcategory_id).
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','t','1','2026-01')")
        conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                     "VALUES ('tx','s1','2026-01-10',10.0,'debit','x')")
        conn.commit()
        client.post("/api/annotations", json={
            "transaction_id": "tx", "category": "Food & Dining", "subcategory": "Takeout", "source": "manual",
        })
        client.patch(f"/api/categories/subcategories/{sub_id}", json={"name": "Takeaway"})
        row = conn.execute("SELECT subcategory FROM annotations WHERE transaction_id='tx'").fetchone()
        assert row["subcategory"] == "Takeaway"

    def test_merge_repoints_annotations(self, client_conn):
        client, conn, _ = client_conn
        parent = self._parent(client)
        a = client.post("/api/categories/subcategories", json={"parent_id": parent["id"], "name": "SrcSub"}).json()["id"]
        b = client.post("/api/categories/subcategories", json={"parent_id": parent["id"], "name": "TgtSub"}).json()["id"]
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','t','1','2026-01')")
        conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                     "VALUES ('tx','s1','2026-01-10',10.0,'debit','x')")
        conn.commit()
        client.post("/api/annotations", json={
            "transaction_id": "tx", "category": "Food & Dining", "subcategory": "SrcSub", "source": "manual",
        })
        resp = client.post(f"/api/categories/subcategories/{a}/merge", json={"target_id": b})
        assert resp.json()["moved"] == 1
        # Source gone, annotation now points at target.
        cats = client.get("/api/categories").json()
        assert all(c["id"] != a for c in cats)
        row = conn.execute("SELECT subcategory, subcategory_id FROM annotations WHERE transaction_id='tx'").fetchone()
        assert row["subcategory"] == "TgtSub" and row["subcategory_id"] == b


class TestDataManagement:
    """4.14: delete-everything wipes user data but keeps the seeded categories."""

    def test_delete_all_wipes_user_data_keeps_categories(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, txn_id="t1", ann_id="a1")
        conn.execute("INSERT INTO people (id, name, upi) VALUES ('p1','x','x@u')")
        conn.commit()
        cats_before = conn.execute("SELECT COUNT(*) FROM categories").fetchone()[0]
        assert cats_before > 0

        resp = client.post("/api/data/delete-all")
        assert resp.status_code == 200

        assert conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM annotations").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM people").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM statements").fetchone()[0] == 0
        # The taxonomy survives so the app still has categories to assign.
        assert conn.execute("SELECT COUNT(*) FROM categories").fetchone()[0] == cats_before


class TestStatementBalanceCheck:
    """4.20: the statements list reports per-statement running-balance
    reconciliation so the parser's rigor becomes a visible trust signal."""

    def _seed_chain(self, conn, stmt_id, rows):
        # rows: list of (amount, debit_credit, running_balance)
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES (?, 'test', '1', '2026-01')",
            (stmt_id,),
        )
        for i, (amt, dc, bal) in enumerate(rows):
            conn.execute(
                """INSERT INTO transactions
                   (id, statement_id, txn_date, amount, debit_credit, raw_description, running_balance)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (f"{stmt_id}_{i}", stmt_id, f"2026-01-{10 + i:02d}", amt, dc, f"row {i}", bal),
            )
        conn.commit()

    def _check_for(self, client, stmt_id):
        body = client.get("/api/statements").json()
        return next(s["balance_check"] for s in body if s["id"] == stmt_id)

    def test_consistent_chain_is_balanced(self, client_conn):
        client, conn, _ = client_conn
        # 1000 → -200 debit → 800 → +50 credit → 850. Two consecutive checks, both OK.
        self._seed_chain(conn, "s_ok", [(0.0, "credit", 1000.0), (200.0, "debit", 800.0), (50.0, "credit", 850.0)])
        chk = self._check_for(client, "s_ok")
        assert chk["checked"] == 2
        assert chk["consistent"] == 2
        assert chk["balanced"] is True

    def test_broken_chain_flagged(self, client_conn):
        client, conn, _ = client_conn
        # Second step claims 800 but 1000 - 200 credit would be 1200; mismatch.
        self._seed_chain(conn, "s_bad", [(0.0, "credit", 1000.0), (200.0, "credit", 800.0)])
        chk = self._check_for(client, "s_bad")
        assert chk["checked"] == 1
        assert chk["consistent"] == 0
        assert chk["balanced"] is False

    def test_no_balances_reports_nothing_to_check(self, client_conn):
        client, conn, _ = client_conn
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s_nb','t','1','2026-01')"
        )
        conn.execute(
            """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
               VALUES ('s_nb_0','s_nb','2026-01-10', 10.0, 'debit', 'x')"""
        )
        conn.commit()
        chk = self._check_for(client, "s_nb")
        assert chk["checked"] == 0
        assert chk["balanced"] is True


class TestStatementDeleteCascade:
    def _seed_statement_with_data(self, conn, stmt_id="s_del"):
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES (?, 'test', '1', '2026-01')",
            (stmt_id,),
        )
        conn.execute(
            """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
               VALUES (?, ?, '2026-01-10', 10.0, 'debit', 'D')""",
            (f"{stmt_id}_t", stmt_id),
        )
        insert_annotation(conn, Annotation(
            id=f"{stmt_id}_a", transaction_id=f"{stmt_id}_t",
            category="Shopping", confidence=0.9, source="rule",
        ))
        conn.execute(
            "INSERT INTO embedding_meta (id, transaction_id, model_version) VALUES (?, ?, 'm')",
            (f"{stmt_id}_e", f"{stmt_id}_t"),
        )
        conn.commit()

    def test_delete_removes_transactions_annotations_embeddings(self, client_conn):
        client, conn, _ = client_conn
        self._seed_statement_with_data(conn)
        # An unrelated statement must survive
        self._seed_statement_with_data(conn, stmt_id="s_keep")

        resp = client.delete("/api/statements/s_del")
        assert resp.status_code == 200

        def count(table, col, val):
            return conn.execute(f"SELECT COUNT(*) FROM {table} WHERE {col} = ?", (val,)).fetchone()[0]

        assert count("statements", "id", "s_del") == 0
        assert count("transactions", "statement_id", "s_del") == 0
        assert count("annotations", "transaction_id", "s_del_t") == 0
        assert count("embedding_meta", "transaction_id", "s_del_t") == 0
        # unrelated data intact
        assert count("transactions", "statement_id", "s_keep") == 1
        assert count("annotations", "transaction_id", "s_keep_t") == 1

    def test_delete_statement_with_transaction_link(self, client_conn):
        # transaction_links references transactions(id) with no ON DELETE CASCADE;
        # with foreign_keys=ON, deleting the statement's transactions raises an FK
        # violation (HTTP 500) unless the links are cleared first. The link crosses
        # a statement boundary to also cover the "kept" side.
        client, conn, _ = client_conn
        self._seed_statement_with_data(conn, stmt_id="s_del")
        self._seed_statement_with_data(conn, stmt_id="s_keep")
        a, b = sorted(("s_del_t", "s_keep_t"))
        conn.execute(
            "INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('lnk', ?, ?, 'refund')",
            (a, b),
        )
        conn.commit()

        resp = client.delete("/api/statements/s_del")
        assert resp.status_code == 200
        assert conn.execute("SELECT COUNT(*) FROM transaction_links WHERE id='lnk'").fetchone()[0] == 0
        # The surviving statement and its transaction are untouched.
        assert conn.execute("SELECT COUNT(*) FROM transactions WHERE id='s_keep_t'").fetchone()[0] == 1

    def test_reset_keeps_statement_and_transactions(self, client_conn):
        client, conn, _ = client_conn
        self._seed_statement_with_data(conn)
        resp = client.delete("/api/statements/s_del/data")
        assert resp.status_code == 200
        assert conn.execute("SELECT COUNT(*) FROM statements WHERE id='s_del'").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM transactions WHERE statement_id='s_del'").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM annotations WHERE transaction_id='s_del_t'").fetchone()[0] == 0

    def test_delete_missing_statement_404(self, client_conn):
        client, _, _ = client_conn
        assert client.delete("/api/statements/nope").status_code == 404


class TestAnnotationJobs:
    @pytest.fixture
    def file_db_client(self, tmp_path, monkeypatch):
        """File-backed DB: the background job opens its own connection, so the
        usual shared in-memory connection can't be used here."""
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.config import settings
        from finance_copilot.db import connection as dbc
        from finance_copilot.main import app

        db_path = str(tmp_path / "jobs.db")
        monkeypatch.setattr(settings, "db_path", db_path)
        conn = dbc.get_migrated_db(db_path)  # apply migrations

        def override():
            c = dbc.get_connection(db_path)
            try:
                yield c
            finally:
                c.close()

        app.dependency_overrides[api_get_db] = override
        yield TestClient(app), conn
        app.dependency_overrides.pop(api_get_db, None)
        conn.close()

    def test_job_runs_and_reports_progress(self, file_db_client):
        client, conn = file_db_client
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')"
        )
        conn.execute(
            """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
               VALUES ('t1', 's1', '2026-01-15', 199.0, 'debit', 'Netflix subscription')"""
        )
        conn.commit()

        resp = client.post("/api/annotations/auto-annotate/jobs", json={})
        assert resp.status_code == 202
        job_id = resp.json()["job_id"]

        # TestClient runs BackgroundTasks before returning, so the job is done
        job = client.get(f"/api/annotations/jobs/{job_id}").json()
        assert job["status"] == "completed"
        assert job["processed"] == job["total"] == 1
        assert job["result"]["rule_matched"] == 1

        ann = conn.execute("SELECT * FROM annotations WHERE transaction_id='t1'").fetchone()
        assert ann["category"] == "Entertainment"

    def test_unknown_job_404(self, file_db_client):
        client, _ = file_db_client
        assert client.get("/api/annotations/jobs/missing").status_code == 404

    def test_get_job_reaps_orphan(self, file_db_client):
        """Polling a zombie 'running' job (worker died, server up) resolves it to
        'failed' rather than spinning forever."""
        client, conn = file_db_client
        conn.execute(
            "INSERT INTO annotation_jobs (id, status, total, processed, updated_at) "
            "VALUES ('zombie','running',95,72, datetime('now','-4 days'))"
        )
        conn.commit()
        job = client.get("/api/annotations/jobs/zombie").json()
        assert job["status"] == "failed"
        assert "did not finish" in job["error"]

    def test_poll_does_not_block_on_live_worker_write_lock(self, file_db_client):
        """A live worker holds the write lock across a slow LLM call. Polling
        must not need that lock when nothing is stale, or the poll waits out
        busy_timeout and 500s with "database is locked" mid-run."""
        import time

        from finance_copilot.db import connection as dbc

        client, conn = file_db_client
        conn.execute(
            "INSERT INTO annotation_jobs (id, status, total, processed, updated_at) "
            "VALUES ('live','running',101,65, datetime('now'))"
        )
        conn.commit()

        from finance_copilot.config import settings

        worker = dbc.get_connection(settings.db_path)
        worker.execute("PRAGMA busy_timeout=0")
        # Uncommitted progress UPDATE, as the worker leaves it during an LLM call
        worker.execute("UPDATE annotation_jobs SET processed=66 WHERE id='live'")
        try:
            started = time.monotonic()
            resp = client.get("/api/annotations/jobs/live")
            assert resp.status_code == 200
            assert resp.json()["status"] == "running"
            assert client.get("/api/annotations/jobs?active=1").status_code == 200
            assert time.monotonic() - started < 2
        finally:
            worker.rollback()
            worker.close()

    def test_other_writers_are_not_blocked_while_worker_calls_llm(self, file_db_client):
        """While the worker waits on the model, another connection (a manual
        label, Teach me) must get the write lock at once. Two quick rule matches
        leave a throttled progress write and a batched insert pending, the shape
        that used to stay uncommitted into the LLM call."""
        import sqlite3 as _sqlite3

        from finance_copilot.config import settings
        from finance_copilot.db import connection as dbc
        from finance_copilot.pipeline.llm import AnnotationResponse

        client, conn = file_db_client
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')"
        )
        for tid, desc in [("r1", "Netflix subscription"), ("r2", "Swiggy food order"), ("u1", "zqx unknown vendor")]:
            conn.execute(
                "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                "VALUES (?, 's1', '2026-01-15', 199.0, 'debit', ?)",
                (tid, desc),
            )
        conn.commit()

        lock_errors = []

        def llm(_txn, _cats):
            other = dbc.get_connection(settings.db_path)
            other.execute("PRAGMA busy_timeout=0")
            try:
                other.execute("BEGIN IMMEDIATE")  # take the write lock, fail at once if held
                other.rollback()
            except _sqlite3.OperationalError as e:
                lock_errors.append(str(e))
            finally:
                other.close()
            return AnnotationResponse(category="Shopping", confidence=0.7)

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("no embedder")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm", side_effect=llm):
            job_id = client.post("/api/annotations/auto-annotate/jobs", json={}).json()["job_id"]

        job = client.get(f"/api/annotations/jobs/{job_id}").json()
        assert lock_errors == []
        assert job["status"] == "completed"
        assert job["result"]["rule_matched"] == 2
        assert job["result"]["llm_annotated"] == 1
        assert job["result"]["llm_error"] is None

    def test_job_completes_with_llm_error_when_provider_down(self, file_db_client):
        """A dead provider doesn't fail the job: rules still apply, the rest is
        left for the user, and the result says why."""
        from finance_copilot.pipeline.llm import LLMUnavailableError

        client, conn = file_db_client
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')"
        )
        for tid, desc in [("r1", "Netflix subscription"), ("u1", "zqx vendor one"), ("u2", "zqx vendor two")]:
            conn.execute(
                "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
                "VALUES (?, 's1', '2026-01-15', 199.0, 'debit', ?)",
                (tid, desc),
            )
        conn.commit()

        with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("no embedder")), \
             patch("finance_copilot.pipeline.annotate.annotate_transaction_llm",
                   side_effect=LLMUnavailableError("can't reach the provider after 3 attempts")) as llm:
            job_id = client.post("/api/annotations/auto-annotate/jobs", json={}).json()["job_id"]

        job = client.get(f"/api/annotations/jobs/{job_id}").json()
        assert llm.call_count == 1
        assert job["status"] == "completed"
        assert job["processed"] == job["total"] == 3
        assert job["result"]["rule_matched"] == 1
        assert job["result"]["llm_failed"] == 2
        assert "can't reach the provider" in job["result"]["llm_error"]

    def test_live_worker_is_never_reaped_however_quiet(self, file_db_client):
        """A slow live worker (cold model load, long retry, big download) keeps
        its job; only an in-flight row with no worker in this process is an orphan."""
        from finance_copilot.api import live_jobs

        client, conn = file_db_client
        for job_id in ("slow", "orphan"):
            conn.execute(
                "INSERT INTO annotation_jobs (id, status, updated_at) "
                "VALUES (?, 'running', datetime('now','-1 hour'))",
                (job_id,),
            )
        conn.commit()

        with patch.object(live_jobs, "_live", {"slow"}):
            assert client.get("/api/annotations/jobs/slow").json()["status"] == "running"
            orphan = client.get("/api/annotations/jobs/orphan").json()
        assert orphan["status"] == "failed"
        assert "did not finish" in orphan["error"]

    def test_every_job_worker_registers_as_live(self):
        from finance_copilot.api.routes.annotations import _run_annotation_job
        from finance_copilot.api.routes.embeddings import _run_reembed_job
        from finance_copilot.api.routes.local_llm import _run_download_job

        for worker in (_run_annotation_job, _run_reembed_job, _run_download_job):
            assert hasattr(worker, "__wrapped__"), worker.__name__

    def test_live_registration_lasts_exactly_the_worker_run(self):
        from finance_copilot.api.live_jobs import live_job_ids, tracks_live_job

        seen = []

        @tracks_live_job
        def worker(job_id):
            seen.append(live_job_ids())
            raise RuntimeError("worker crashed")

        with pytest.raises(RuntimeError):
            worker("j1")
        assert seen == [["j1"]]
        assert live_job_ids() == []

    def test_second_start_says_what_it_reattached_to(self, file_db_client):
        """The single-job guard hands back the in-flight job; the response must
        say so, and what kind and scope it is, so the UI never shows a re-embed's
        or another statement's result as this run's."""
        client, conn = file_db_client
        conn.execute(
            "INSERT INTO annotation_jobs (id, kind, status, updated_at) "
            "VALUES ('re', 'reembed', 'running', datetime('now'))"
        )
        conn.commit()

        resp = client.post("/api/annotations/auto-annotate/jobs", json={"statement_id": "s9"})
        assert resp.json() == {
            "job_id": "re", "status": "running", "kind": "reembed", "statement_id": None, "attached": True,
        }

    def test_job_connection_waits_longer_for_the_lock(self, file_db_client):
        from finance_copilot.api.routes.annotations import _open_job_connection

        c = _open_job_connection()
        try:
            assert c.execute("PRAGMA busy_timeout").fetchone()[0] == 30_000
        finally:
            c.close()

    def test_active_jobs_listing_for_reattach(self, file_db_client):
        """GET /jobs?active=1 returns the in-flight job so the UI can re-attach
        its progress card after a reload; a fresh live job is returned, a stale
        one is reaped and excluded."""
        client, conn = file_db_client
        conn.execute(
            "INSERT INTO annotation_jobs (id, status, total, processed, updated_at) "
            "VALUES ('live','running',10,3, datetime('now'))"
        )
        conn.execute(
            "INSERT INTO annotation_jobs (id, status, updated_at) "
            "VALUES ('old_done','completed', datetime('now','-1 hour'))"
        )
        conn.commit()
        active = client.get("/api/annotations/jobs?active=1").json()
        assert [j["id"] for j in active] == ["live"]

    def test_inflight_job_is_not_duplicated(self, file_db_client):
        """A second start request re-attaches to a running job instead of
        launching a duplicate, which would burn duplicate LLM calls and could
        overwrite a manual label created mid-run."""
        client, conn = file_db_client
        conn.execute(
            "INSERT INTO annotation_jobs (id, status, total, processed) VALUES ('running1','running',10,4)"
        )
        conn.commit()

        resp = client.post("/api/annotations/auto-annotate/jobs", json={})
        assert resp.json()["job_id"] == "running1"
        assert resp.json()["status"] == "running"

        count = conn.execute("SELECT COUNT(*) AS n FROM annotation_jobs").fetchone()["n"]
        assert count == 1

    def test_stale_inflight_job_is_failed_not_reattached(self, file_db_client):
        """A 'running' row whose heartbeat went quiet is an orphan (its worker
        died). Re-attaching to it would block annotation forever; a new start
        request must fail it and launch a fresh job."""
        client, conn = file_db_client
        conn.execute(
            "INSERT INTO annotation_jobs (id, status, total, processed, updated_at) "
            "VALUES ('zombie','running',95,72, datetime('now','-4 days'))"
        )
        conn.commit()

        resp = client.post("/api/annotations/auto-annotate/jobs", json={})
        assert resp.status_code == 202
        assert resp.json()["job_id"] != "zombie"

        zombie = conn.execute("SELECT status, error FROM annotation_jobs WHERE id='zombie'").fetchone()
        assert zombie["status"] == "failed"
        assert "did not finish" in zombie["error"]

    def test_startup_requeues_sorting_and_fails_the_other_kinds(self, file_db_client):
        """Restarting the server settles every in-flight job, even a fresh one -
        a single-process app can't have live jobs at boot. A sorting job, waiting
        or interrupted mid-run, goes back in line (it skips payments already
        labelled, so running it again finishes the statement). A queued or
        running re-embed or download lost its thread, so it fails."""
        from finance_copilot.api.routes.annotations import reap_interrupted_jobs

        client, conn = file_db_client
        conn.execute("INSERT INTO annotation_jobs (id, status) VALUES ('q1','queued')")
        conn.execute("INSERT INTO annotation_jobs (id, status, total, processed) VALUES ('r1','running',10,4)")
        conn.execute("INSERT INTO annotation_jobs (id, status, kind) VALUES ('qe','queued','reembed')")
        conn.execute("INSERT INTO annotation_jobs (id, status, kind) VALUES ('re','running','reembed')")
        conn.commit()

        assert reap_interrupted_jobs(conn) == 2
        statuses = {
            row["id"]: row["status"]
            for row in conn.execute("SELECT id, status FROM annotation_jobs").fetchall()
        }
        assert statuses == {"q1": "queued", "r1": "queued", "qe": "failed", "re": "failed"}
        assert "app closed" in conn.execute("SELECT error FROM annotation_jobs WHERE id='re'").fetchone()[0]

    def test_startup_runs_the_sorting_jobs_left_queued(self, file_db_client):
        """The lifespan starts the runner, which picks up a job queued before
        the restart and runs it; the app stops it cleanly on shutdown."""
        import time

        from finance_copilot.api.routes.annotations import runner
        from finance_copilot.main import app

        client, conn = file_db_client
        conn.execute("INSERT INTO annotation_jobs (id, status) VALUES ('q2','queued')")
        conn.execute("INSERT INTO annotation_jobs (id, status) VALUES ('r2','running')")
        conn.commit()
        with TestClient(app):
            assert runner.alive
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                statuses = [r[0] for r in conn.execute("SELECT status FROM annotation_jobs WHERE id IN ('q2','r2')")]
                if all(status == "completed" for status in statuses):
                    break
                time.sleep(0.05)
        assert not runner.alive
        assert conn.execute("SELECT status FROM annotation_jobs WHERE id='q2'").fetchone()[0] == "completed"
        # The sort the restart interrupted is run again, not lost.
        assert conn.execute("SELECT status FROM annotation_jobs WHERE id='r2'").fetchone()[0] == "completed"


class TestStatementUploadDedup:
    def _fake_parser(self):
        from finance_copilot.models.transaction import Transaction
        from finance_copilot.parsers.base import StatementParser

        class FakeParser(StatementParser):
            bank_name = "fake"
            version = "1"

            def detect(self, path, password=None):
                return True

            def parse(self, path, password=None):
                # Spans two months on purpose - period metadata must cover both
                return [
                    Transaction(txn_date=date(2026, 1, 5), amount=100.0,
                                debit_credit="debit", raw_description="TEST TXN 1"),
                    Transaction(txn_date=date(2026, 3, 2), amount=50.0,
                                debit_credit="credit", raw_description="TEST TXN 2"),
                ]

        return FakeParser()

    def test_same_file_twice_raises_duplicate(self):
        from finance_copilot.pipeline.ingest import DuplicateStatementError, ingest_pdf

        conn = _make_conn()
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp.write(b"%PDF fake content")
            path = tmp.name

        with patch("finance_copilot.pipeline.ingest.detect_parser", return_value=self._fake_parser()):
            stmt = ingest_pdf(path, conn=conn)
            assert stmt.file_sha256 is not None
            with pytest.raises(DuplicateStatementError):
                ingest_pdf(path, conn=conn)

        txn_count = conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0]
        assert txn_count == 2
        Path(path).unlink()
        conn.close()

    def test_period_metadata_covers_all_transactions(self):
        from finance_copilot.pipeline.ingest import ingest_pdf

        conn = _make_conn()
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
            tmp.write(b"%PDF period test")
            path = tmp.name

        with patch("finance_copilot.pipeline.ingest.detect_parser", return_value=self._fake_parser()):
            stmt = ingest_pdf(path, conn=conn)

        assert stmt.statement_month == "2026-01"
        row = conn.execute("SELECT period_start, period_end FROM statements WHERE id = ?", (stmt.id,)).fetchone()
        assert row["period_start"] == "2026-01-05"
        assert row["period_end"] == "2026-03-02"
        Path(path).unlink()
        conn.close()

    def test_upload_route_returns_409(self, client_conn):
        client, conn, _ = client_conn
        # The sorting job an upload queues opens its own connection to the
        # real db path; this test is about the dedup, so it must not run.
        with patch("finance_copilot.pipeline.ingest.detect_parser", return_value=self._fake_parser()), \
                patch("finance_copilot.api.routes.annotations._run_annotation_job"):
            files = {"file": ("stmt.pdf", b"%PDF same bytes", "application/pdf")}
            first = client.post("/api/statements/upload", files=files)
            assert first.status_code == 200
            second = client.post("/api/statements/upload", files=files)
            assert second.status_code == 409


# ---------------------------------------------------------------------------
# Apply-to-similar
# ---------------------------------------------------------------------------

def _seed_upi_txn(conn, txn_id, ann_id, name, source="llm", category="Miscellaneous", date="2026-01-10"):
    from finance_copilot.pipeline.counterparty import normalize_identity

    conn.execute(
        "INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')"
    )
    raw_description = f"UPI/{name}/123456789012/UPI"
    # Populate counterparty_key exactly as production ingest does, so the
    # indexed same-counterparty lookup in /similar is exercised faithfully.
    conn.execute(
        """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key)
           VALUES (?, 's1', ?, 250.0, 'debit', ?, ?)""",
        (txn_id, date, raw_description, normalize_identity(raw_description)),
    )
    ann = Annotation(id=ann_id, transaction_id=txn_id, category=category,
                     confidence=0.5, source=source)
    insert_annotation(conn, ann)
    conn.commit()


class TestApplyToSimilar:
    """Embedding service is stubbed out in tests, so candidates come from the
    same-counterparty-identity path - which must work without embeddings."""

    def test_similar_lists_same_identity_machine_rows(self, client_conn):
        client, conn, _ = client_conn
        _seed_upi_txn(conn, "t1", "a1", "PRIYA MALHOTRA", source="manual", category="Entertainment")
        _seed_upi_txn(conn, "t2", "a2", "PRIYA MALHOTRA", source="llm", category="Miscellaneous")
        _seed_upi_txn(conn, "t3", "a3", "OTHER PERSON", source="llm", category="Miscellaneous")
        resp = client.get("/api/annotations/a1/similar")
        assert resp.status_code == 200
        items = resp.json()
        assert [i["transaction_id"] for i in items] == ["t2"]
        assert items[0]["differs"] is True

    def test_similar_never_offers_human_rows(self, client_conn):
        client, conn, _ = client_conn
        _seed_upi_txn(conn, "t1", "a1", "PRIYA MALHOTRA", source="manual", category="Entertainment")
        _seed_upi_txn(conn, "t2", "a2", "PRIYA MALHOTRA", source="manual", category="Transfers")
        resp = client.get("/api/annotations/a1/similar")
        assert resp.json() == []

    def test_apply_copies_label_and_records_feedback(self, client_conn):
        client, conn, _ = client_conn
        _seed_upi_txn(conn, "t1", "a1", "PRIYA MALHOTRA", source="manual", category="Entertainment")
        _seed_upi_txn(conn, "t2", "a2", "PRIYA MALHOTRA", source="llm", category="Miscellaneous")
        resp = client.post("/api/annotations/a1/apply-to-similar", json={"transaction_ids": ["t2"]})
        assert resp.status_code == 200
        assert {k: v for k, v in resp.json().items() if k != "change_id"} == {"applied": 1, "skipped": 0}
        row = conn.execute("SELECT * FROM annotations WHERE id='a2'").fetchone()
        assert row["category"] == "Entertainment"
        assert row["source"] == "manual"
        assert row["original_source"] == "llm"
        assert row["confidence"] == 1.0
        fb = conn.execute(
            "SELECT corrected FROM feedback_stats WHERE source='llm' AND category='Miscellaneous'"
        ).fetchone()
        assert fb["corrected"] == 1

    def test_apply_skips_human_targets(self, client_conn):
        client, conn, _ = client_conn
        _seed_upi_txn(conn, "t1", "a1", "PRIYA MALHOTRA", source="manual", category="Entertainment")
        _seed_upi_txn(conn, "t2", "a2", "PRIYA MALHOTRA", source="manual", category="Transfers")
        resp = client.post("/api/annotations/a1/apply-to-similar", json={"transaction_ids": ["t2"]})
        assert {k: v for k, v in resp.json().items() if k != "change_id"} == {"applied": 0, "skipped": 1}
        row = conn.execute("SELECT category FROM annotations WHERE id='a2'").fetchone()
        assert row["category"] == "Transfers"


class TestLearnedRulesEndpoint:
    def test_lists_established_merchants_only(self, client_conn):
        client, conn, _ = client_conn
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')")
        # SWIGGY: 3 verified Food, ONEOFF: 1 → remembered. MIXED: 1 against 1 → not.
        for i in range(3):
            conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key) VALUES (?, 's1', '2026-01-10', 100, 'debit', ?, 'SWIGGY')", (f"sw{i}", f"UPI/SWIGGY/{i}/UPI"))
            conn.execute("INSERT INTO annotations (id, transaction_id, category, confidence, source) VALUES (?, ?, 'Food & Dining', 1.0, 'manual')", (f"a{i}", f"sw{i}"))
        conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key) VALUES ('o0', 's1', '2026-01-10', 50, 'debit', 'UPI/ONEOFF/1/UPI', 'ONEOFF')")
        conn.execute("INSERT INTO annotations (id, transaction_id, category, confidence, source) VALUES ('ao', 'o0', 'Shopping', 1.0, 'manual')")
        for i, category in enumerate(("Shopping", "Travel")):
            conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key) VALUES (?, 's1', '2026-01-10', 50, 'debit', ?, 'MIXED')", (f"m{i}", f"UPI/MIXED/{i}/UPI"))
            conn.execute("INSERT INTO annotations (id, transaction_id, category, confidence, source) VALUES (?, ?, ?, 1.0, 'manual')", (f"am{i}", f"m{i}", category))
        conn.commit()
        resp = client.get("/api/annotations/learned-rules")
        assert resp.status_code == 200
        rows = resp.json()
        assert [r["counterparty_key"] for r in rows] == ["SWIGGY", "ONEOFF"]
        assert rows[0]["support"] == 3 and rows[0]["category"] == "Food & Dining"

    def test_names_the_payee_the_way_the_rest_of_the_app_does(self, client_conn):
        client, conn, _ = client_conn
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')")
        for i in range(3):
            conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key) VALUES (?, 's1', '2026-01-10', 100, 'debit', ?, 'CHAI WALA CORNER')", (f"c{i}", f"UPI/CHAI WALA CORNER/50157191952{i}/PAYTM QR/tea"))
            conn.execute("INSERT INTO annotations (id, transaction_id, category, confidence, source) VALUES (?, ?, 'Food & Dining', 1.0, 'manual')", (f"ac{i}", f"c{i}"))
        conn.commit()
        row = client.get("/api/annotations/learned-rules").json()[0]
        # The rule is keyed by the internal counterparty key; a person reads the payee name.
        assert row["counterparty_key"] == "CHAI WALA CORNER"
        assert row["payee"] == "CHAI WALA CORNER"
        # A name the user gave the payee wins.
        from finance_copilot.db.queries.payee import set_payee_name

        set_payee_name(conn, "CHAI WALA CORNER", "Chai Wala Corner")
        conn.commit()
        assert client.get("/api/annotations/learned-rules").json()[0]["payee"] == "Chai Wala Corner"

    def test_dismiss_removes_rule_from_listing(self, client_conn):
        client, conn, _ = client_conn
        conn.execute("INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')")
        for i in range(3):
            conn.execute("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key) VALUES (?, 's1', '2026-01-10', 100, 'debit', ?, 'SWIGGY')", (f"sw{i}", f"UPI/SWIGGY/{i}/UPI"))
            conn.execute("INSERT INTO annotations (id, transaction_id, category, confidence, source) VALUES (?, ?, 'Food & Dining', 1.0, 'manual')", (f"a{i}", f"sw{i}"))
        conn.commit()
        assert client.get("/api/annotations/learned-rules").json()

        resp = client.delete("/api/annotations/learned-rules/SWIGGY?direction=debit")
        assert resp.status_code == 200 and resp.json()["change_id"]
        assert client.get("/api/annotations/learned-rules").json() == []
        # Idempotent.
        assert client.delete("/api/annotations/learned-rules/SWIGGY?direction=debit").json() == {"change_id": None}


class TestPeopleRelationship:
    def test_create_and_update_relationship(self, client_conn):
        client, conn, _ = client_conn
        resp = client.post("/api/people", json={"name": "Aditya", "upi": "aditya@oksbi", "relationship": "dad"})
        assert resp.status_code == 201
        pid = resp.json()["id"]
        assert resp.json()["relationship"] == "dad"

        upd = client.patch(f"/api/people/{pid}", json={"name": "Aditya", "upi": "aditya@oksbi", "relationship": "father"})
        assert upd.status_code == 200
        assert upd.json()["relationship"] == "father"

        # Clearing the relationship.
        cleared = client.patch(f"/api/people/{pid}", json={"name": "Aditya", "upi": "aditya@oksbi", "relationship": None})
        assert cleared.json()["relationship"] is None


class TestPeoplePatchLeavesOmittedFieldsAlone:
    """A PATCH changes what it names. The People page used to send {name, upi}
    and the relationship was written back as NULL ("dad" became nothing)."""

    def _person(self, client):
        return client.post(
            "/api/people", json={"name": "Aditya", "upi": "aditya@oksbi", "relationship": "dad"}
        ).json()["id"]

    def test_editing_the_match_keeps_the_relationship(self, client_conn):
        client, _, _ = client_conn
        pid = self._person(client)
        resp = client.patch(f"/api/people/{pid}", json={"upi": "aditya2@oksbi"})
        assert resp.status_code == 200
        assert resp.json()["upi"] == "aditya2@oksbi"
        assert resp.json()["relationship"] == "dad"
        assert resp.json()["name"] == "Aditya"

    def test_editing_the_relationship_keeps_name_and_match(self, client_conn):
        client, _, _ = client_conn
        pid = self._person(client)
        resp = client.patch(f"/api/people/{pid}", json={"relationship": "father"})
        assert (resp.json()["name"], resp.json()["upi"], resp.json()["relationship"]) == (
            "Aditya", "aditya@oksbi", "father",
        )

    def test_an_explicit_null_still_clears(self, client_conn):
        client, _, _ = client_conn
        pid = self._person(client)
        assert client.patch(f"/api/people/{pid}", json={"relationship": None}).json()["relationship"] is None
        assert client.patch(f"/api/people/{pid}", json={"upi": None}).json()["upi"] is None

    def test_a_blank_name_is_still_refused_and_an_unknown_person_is_404(self, client_conn):
        client, _, _ = client_conn
        pid = self._person(client)
        assert client.patch(f"/api/people/{pid}", json={"name": "  "}).status_code == 422
        assert client.patch("/api/people/nope", json={"relationship": "x"}).status_code == 404

    def test_a_legacy_short_match_does_not_block_editing_another_field(self, client_conn):
        client, conn, _ = client_conn
        conn.execute("INSERT INTO people (id, name, upi) VALUES ('old', 'Old Friend', 'ab')")
        conn.commit()
        assert client.patch("/api/people/old", json={"relationship": "friend"}).status_code == 200
        assert client.patch("/api/people/old", json={"upi": "ab"}).status_code == 422


class TestSimultaneousCreates:
    """Two requests at once must not both pass the duplicate check and both insert."""

    @pytest.fixture
    def file_db(self, tmp_path, monkeypatch):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.config import settings
        from finance_copilot.db import connection as dbc
        from finance_copilot.main import app

        db_path = str(tmp_path / "race.db")
        monkeypatch.setattr(settings, "db_path", db_path)
        conn = dbc.get_migrated_db(db_path)

        def override():
            c = dbc.get_connection(db_path)
            try:
                yield c
            finally:
                c.close()

        app.dependency_overrides[api_get_db] = override
        yield app, conn
        app.dependency_overrides.pop(api_get_db, None)
        conn.close()

    @staticmethod
    def _slow(monkeypatch, module, name):
        """Hold the duplicate check open after it answered, so a second request
        that is not locked out gets through the same check before the first inserts."""
        import time

        real = getattr(module, name)

        def slow(*args, **kwargs):
            found = real(*args, **kwargs)
            time.sleep(0.3)
            return found

        monkeypatch.setattr(module, name, slow)

    @staticmethod
    def _fire(app, calls):
        import threading

        results = [None] * len(calls)

        def run(i, call):
            results[i] = call(TestClient(app)).status_code

        threads = [threading.Thread(target=run, args=(i, c)) for i, c in enumerate(calls)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        return sorted(results)

    def test_two_creates_of_one_group_make_one(self, file_db, monkeypatch):
        from finance_copilot.actions import write_groups

        app, conn = file_db
        self._slow(monkeypatch, write_groups, "find_group_by_name")
        post = lambda c: c.post("/api/groups", json={"name": "Goa"})  # noqa: E731
        assert self._fire(app, [post, post]) == [201, 409]
        assert conn.execute("SELECT COUNT(*) FROM transaction_groups").fetchone()[0] == 1

    def test_two_creates_of_one_person_make_one(self, file_db, monkeypatch):
        from finance_copilot.actions import write_people

        app, conn = file_db
        self._slow(monkeypatch, write_people, "find_duplicate_person")
        post = lambda c: c.post("/api/people", json={"name": "Neha", "upi": "neha@paytm"})  # noqa: E731
        assert self._fire(app, [post, post]) == [201, 409]
        assert conn.execute("SELECT COUNT(*) FROM people").fetchone()[0] == 1

    def test_two_renames_to_one_group_name_leave_one(self, file_db, monkeypatch):
        from finance_copilot.actions import write_groups

        app, conn = file_db
        client = TestClient(app)
        a = client.post("/api/groups", json={"name": "A"}).json()["id"]
        b = client.post("/api/groups", json={"name": "B"}).json()["id"]
        self._slow(monkeypatch, write_groups, "find_group_by_name")
        rename = lambda gid: (lambda c: c.patch(f"/api/groups/{gid}", json={"name": "Same"}))  # noqa: E731
        assert self._fire(app, [rename(a), rename(b)]) == [200, 409]
        assert conn.execute("SELECT COUNT(*) FROM transaction_groups WHERE name = 'Same'").fetchone()[0] == 1

    def test_two_edits_to_one_person_identity_leave_one(self, file_db, monkeypatch):
        from finance_copilot.actions import write_people

        app, conn = file_db
        client = TestClient(app)
        a = client.post("/api/people", json={"name": "Neha", "upi": "a@paytm"}).json()["id"]
        b = client.post("/api/people", json={"name": "Neha", "upi": "b@paytm"}).json()["id"]
        self._slow(monkeypatch, write_people, "find_duplicate_person")
        edit = lambda pid: (lambda c: c.patch(f"/api/people/{pid}", json={"upi": "same@paytm"}))  # noqa: E731
        assert self._fire(app, [edit(a), edit(b)]) == [200, 409]
        assert conn.execute("SELECT COUNT(*) FROM people WHERE upi = 'same@paytm'").fetchone()[0] == 1


class TestPeopleBalance:
    def test_people_list_carries_one_balance_and_its_group_parts(self, client_conn):
        client, conn, _ = client_conn
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')"
        )
        for txn_id in ("t1", "t2"):
            conn.execute(
                """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
                   VALUES (?, 's1', '2026-01-10', 880, 'debit', 'STAY')""",
                (txn_id,),
            )
        conn.commit()
        neha = client.post("/api/people", json={"name": "Neha"}).json()["id"]
        client.post("/api/people", json={"name": "Idle"})
        for name, txn_id in (("Stay", "t1"), ("Dinner", "t2")):
            gid = client.post("/api/groups", json={"name": name}).json()["id"]
            client.post(f"/api/groups/{gid}/members", json={"transaction_id": txn_id, "people": [neha]})

        people = {p["name"]: p for p in client.get("/api/people").json()}
        assert people["Neha"]["balance"] == 880.0
        assert sorted(p["net"] for p in people["Neha"]["balance_by_group"]) == [440.0, 440.0]
        assert set(people["Neha"]["balance_by_group"][0]) == {"group_id", "group_name", "net"}
        assert set(people["Neha"]["stats"]) == {"matched", "sent", "received"}
        assert people["Idle"]["balance"] == 0 and people["Idle"]["balance_by_group"] == []


class TestPeopleListKeepsEveryone:
    def _setup(self, client, conn, month="2026-01"):
        conn.execute(
            "INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')"
        )
        for txn_id in ("t1", "t2"):
            conn.execute(
                """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
                   VALUES (?, 's1', ?, 880, 'debit', 'STAY')""",
                (txn_id, f"{month}-10"),
            )
        conn.commit()
        gid = client.post("/api/groups", json={"name": "Stay"}).json()["id"]
        return gid

    def test_a_raw_name_tag_is_listed_read_only_with_its_balance(self, client_conn):
        client, conn, _ = client_conn
        gid = self._setup(client, conn)
        client.post(f"/api/groups/{gid}/members", json={"transaction_id": "t1", "people": ["Alice"]})
        rows = client.get("/api/people").json()
        alice = next(p for p in rows if p["name"] == "Alice")
        assert alice["tag_only"] is True and alice["balance"] == 440.0
        assert alice["balance_by_group"][0]["group_name"] == "Stay"
        assert [p["name"] for p in client.get("/api/people?q=ali").json()] == ["Alice"]
        assert client.get("/api/people?q=zzz").json() == []

    def test_deleting_a_tagged_person_keeps_their_balance_under_their_name(self, client_conn):
        client, conn, _ = client_conn
        gid = self._setup(client, conn)
        neha = client.post("/api/people", json={"name": "Neha"}).json()["id"]
        client.post(f"/api/groups/{gid}/members", json={"transaction_id": "t1", "people": [neha]})
        assert client.delete(f"/api/people/{neha}").status_code == 200
        rows = client.get("/api/people").json()
        assert [(p["name"], p["balance"], p["tag_only"]) for p in rows] == [("Neha", 440.0, True)]
        card = client.get(f"/api/groups/{gid}").json()["summary"]["settle_up"][0]
        assert (card["name"], card["net"]) == ("Neha", 440.0)

    def test_deleting_a_person_tagged_in_a_closed_month_still_works(self, client_conn):
        client, conn, _ = client_conn
        gid = self._setup(client, conn)
        neha = client.post("/api/people", json={"name": "Neha"}).json()["id"]
        client.post(f"/api/groups/{gid}/members", json={"transaction_id": "t1", "people": [neha]})
        conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-01', '{}')")
        conn.commit()
        assert client.delete(f"/api/people/{neha}").status_code == 200
        assert client.get("/api/people").json()[0]["balance"] == 440.0


class TestPeopleBalanceMatchesCards:
    def test_a_part_under_half_a_rupee_is_in_neither_the_card_nor_the_balance(self, client_conn):
        client, conn, _ = client_conn
        conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')")
        for txn_id, amount in (("t1", 0.66), ("t2", 880)):
            conn.execute(
                """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
                   VALUES (?, 's1', '2026-01-10', ?, 'debit', 'X')""",
                (txn_id, amount),
            )
        conn.commit()
        neha = client.post("/api/people", json={"name": "Neha"}).json()["id"]
        shown = 0.0
        for name, txn_id in (("Tiny", "t1"), ("Stay", "t2")):
            gid = client.post("/api/groups", json={"name": name}).json()["id"]
            client.post(f"/api/groups/{gid}/members", json={"transaction_id": txn_id, "people": [neha]})
            shown += sum(s["net"] for s in client.get(f"/api/groups/{gid}").json()["summary"]["settle_up"])
        person = client.get("/api/people").json()[0]
        assert person["balance"] == round(shown, 2) == 440.0
        assert [g["group_name"] for g in person["balance_by_group"]] == ["Stay"]


class TestOneGroupPerPayment:
    def test_a_payment_already_in_another_group_is_refused_naming_it(self, client_conn):
        client, conn, _ = client_conn
        conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')")
        conn.execute("""INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
                        VALUES ('t1', 's1', '2026-01-10', 100, 'debit', 'X')""")
        conn.commit()
        a = client.post("/api/groups", json={"name": "Stay"}).json()["id"]
        b = client.post("/api/groups", json={"name": "Cab"}).json()["id"]
        assert client.post(f"/api/groups/{a}/members", json={"transaction_id": "t1"}).status_code == 201
        refused = client.post(f"/api/groups/{b}/members", json={"transaction_id": "t1"})
        assert refused.status_code == 409
        assert refused.json()["detail"] == "That transaction is already in Stay. Remove it there first."
        assert conn.execute("SELECT COUNT(*) FROM transaction_group_members").fetchone()[0] == 1
        # Adding it again to the same group stays harmless.
        assert client.post(f"/api/groups/{a}/members", json={"transaction_id": "t1"}).status_code == 201


class TestClosedMonthGroupMembers:
    def _closed(self, client, conn):
        conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-10')")
        conn.execute("""INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
                        VALUES ('t1', 's1', '2026-10-10', 100, 'debit', 'X')""")
        conn.commit()
        gid = client.post("/api/groups", json={"name": "Stay"}).json()["id"]
        return gid

    def test_add_retype_and_remove_name_the_month(self, client_conn):
        client, conn, _ = client_conn
        gid = self._closed(client, conn)
        client.post(f"/api/groups/{gid}/members", json={"transaction_id": "t1", "txn_type": "split"})
        conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-10', '{}')")
        conn.commit()
        retype = client.patch(f"/api/groups/{gid}/members/t1", json={"txn_type": "transfer"})
        remove = client.delete(f"/api/groups/{gid}/members/t1")
        other = client.post("/api/groups", json={"name": "Other"}).json()["id"]
        # Tags stay editable in a closed month.
        assert client.patch(f"/api/groups/{gid}/members/t1", json={"people": ["Alice"]}).status_code == 200
        for r in (retype, remove):
            assert r.status_code == 409
            assert r.json()["detail"].startswith("October 2026 is closed. Reopen it to")
        members = client.get(f"/api/groups/{gid}").json()["members"]
        assert [m["locked"] for m in members] == [True]
        # A payment in a closed month cannot be added anywhere.
        add = client.post(f"/api/groups/{other}/members", json={"transaction_id": "t1"})
        assert add.status_code == 409 and "October 2026 is closed" in add.json()["detail"]


class TestGroupHeaderRefresh:
    """B8: an open group's header must follow its members, from the server."""

    def test_group_detail_carries_the_header_summary(self, client_conn):
        client, conn, _ = client_conn
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','test','1','2026-01')"
        )
        for txn_id, amount in (("t1", 440.0), ("t2", 440.0)):
            conn.execute(
                """INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description)
                   VALUES (?, 's1', '2026-01-10', ?, 'debit', 'STAY')""",
                (txn_id, amount),
            )
        conn.commit()
        neha = client.post("/api/people", json={"name": "Neha"}).json()["id"]
        gid = client.post("/api/groups", json={"name": "Coorg weekend"}).json()["id"]

        empty = client.get(f"/api/groups/{gid}").json()
        assert empty["summary"]["member_count"] == 0
        assert "settle_up" not in empty
        assert empty["summary"]["settle_up"] == []

        for txn_id in ("t1", "t2"):
            client.post(f"/api/groups/{gid}/members", json={"transaction_id": txn_id, "people": [neha]})
        detail = client.get(f"/api/groups/{gid}").json()
        assert detail["summary"]["member_count"] == 2
        assert detail["summary"]["your_share"] == 440.0
        assert "settle_up" not in detail
        assert detail["summary"]["settle_up"][0]["net"] == 440.0
        assert detail["summary"]["owed_to_you"] == {"count": 1, "total": 440.0, "name": "Neha"}
        # The list serves the identical rollup.
        listed = next(g for g in client.get("/api/groups").json() if g["id"] == gid)
        assert listed["summary"] == detail["summary"]

        client.delete(f"/api/groups/{gid}/members/t2")
        after = client.get(f"/api/groups/{gid}").json()
        assert after["summary"]["member_count"] == 1
        assert after["summary"]["your_share"] == 220.0


class TestUploadStartsSorting:
    """A statement that lands is sorted by the server, with no click and no browser."""

    @pytest.fixture
    def file_db_client(self, tmp_path, monkeypatch):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.config import settings
        from finance_copilot.db import connection as dbc
        from finance_copilot.main import app

        db_path = str(tmp_path / "upload.db")
        monkeypatch.setattr(settings, "db_path", db_path)
        # No model: rules, remembered payees and policies are the whole pipeline.
        monkeypatch.setattr(settings, "llm_provider", "none")
        conn = dbc.get_migrated_db(db_path)

        def override():
            c = dbc.get_connection(db_path)
            try:
                yield c
            finally:
                c.close()

        app.dependency_overrides[api_get_db] = override
        yield TestClient(app), conn
        app.dependency_overrides.pop(api_get_db, None)
        conn.close()

    @staticmethod
    def _parser(rows):
        from finance_copilot.models.transaction import Transaction
        from finance_copilot.parsers.base import StatementParser

        class FakeParser(StatementParser):
            bank_name = "fake"
            version = "1"

            def detect(self, path, password=None):
                return True

            def parse(self, path, password=None):
                return [
                    Transaction(txn_date=date(2026, 1, day), amount=100.0,
                                debit_credit="debit", raw_description=desc)
                    for day, desc in rows
                ]

        return FakeParser()

    def _upload(self, client, parser, content=b"%PDF one", name="stmt.pdf", **form):
        with patch("finance_copilot.pipeline.ingest.detect_parser", return_value=parser):
            return client.post(
                "/api/statements/upload", files={"file": (name, content, "application/pdf")}, data=form,
            )

    def test_upload_queues_a_job_for_the_statement_and_it_runs(self, file_db_client):
        client, conn = file_db_client
        resp = self._upload(client, self._parser([(5, "Netflix subscription"), (6, "zqx unknown vendor")]))
        assert resp.status_code == 200
        body = resp.json()
        # What the page needs to say "2 payments added, balance checks out".
        assert body["transaction_count"] == 2
        assert body["balance_check"] == {"checked": 0, "consistent": 0, "balanced": True}

        job = client.get(f"/api/annotations/jobs/{body['sorting_job_id']}").json()
        assert job["statement_id"] == body["id"]
        assert job["kind"] == "annotate"
        # TestClient runs background tasks before returning, so the job is done.
        assert job["status"] == "completed"
        assert job["result"]["rule_matched"] == 1

    def test_with_no_model_the_rules_still_sort_and_the_rest_stays_unsorted(self, file_db_client):
        client, conn = file_db_client
        body = self._upload(client, self._parser([(5, "Netflix subscription"), (6, "zqx unknown vendor")])).json()

        job = client.get(f"/api/annotations/jobs/{body['sorting_job_id']}").json()
        assert job["result"]["ai_active"] is False
        assert job["result"]["llm_failed"] == 1
        annotated = conn.execute("SELECT COUNT(*) FROM annotations").fetchone()[0]
        assert annotated == 1
        # Nobody decided the other row, so it is left for Teach Me.
        assert conn.execute(
            "SELECT COUNT(*) FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id "
            "WHERE a.id IS NULL"
        ).fetchone()[0] == 1

    def test_a_failed_ingest_queues_nothing(self, file_db_client):
        client, conn = file_db_client
        resp = self._upload(client, None)
        assert resp.status_code == 422
        assert conn.execute("SELECT COUNT(*) FROM annotation_jobs").fetchone()[0] == 0

    def test_a_duplicate_file_queues_nothing_more(self, file_db_client):
        client, conn = file_db_client
        parser = self._parser([(5, "Netflix subscription")])
        assert self._upload(client, parser).status_code == 200
        assert self._upload(client, parser).status_code == 409
        assert conn.execute("SELECT COUNT(*) FROM annotation_jobs").fetchone()[0] == 1

    def test_a_second_copy_of_an_upload_gets_the_first_ones_answer(self, file_db_client):
        client, conn = file_db_client
        parser = self._parser([(5, "Netflix subscription")])
        first = self._upload(client, parser, upload_id="copy-1")
        second = self._upload(client, parser, upload_id="copy-1")
        assert (first.status_code, second.status_code) == (200, 200)
        assert second.json() == first.json()
        assert conn.execute("SELECT COUNT(*) FROM statements").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM annotation_jobs").fetchone()[0] == 1

    def test_the_file_chosen_again_is_still_refused(self, file_db_client):
        client, _ = file_db_client
        parser = self._parser([(5, "Netflix subscription")])
        assert self._upload(client, parser, upload_id="chosen-1").status_code == 200
        assert self._upload(client, parser, upload_id="chosen-2").status_code == 409

    def test_an_id_never_answers_for_another_file(self, file_db_client):
        client, _ = file_db_client
        first = self._upload(client, self._parser([(5, "Netflix subscription")]), upload_id="same")
        other = self._upload(client, self._parser([(6, "Book shop")]), content=b"%PDF two", upload_id="same")
        assert (first.status_code, other.status_code) == (200, 200)
        assert other.json()["id"] != first.json()["id"]

    def test_a_statement_deleted_since_is_added_again(self, file_db_client):
        client, conn = file_db_client
        parser = self._parser([(5, "Netflix subscription")])
        first = self._upload(client, parser, upload_id="again").json()
        assert client.delete(f"/api/statements/{first['id']}").status_code < 300
        again = self._upload(client, parser, upload_id="again")
        assert again.status_code == 200
        assert conn.execute("SELECT id FROM statements").fetchall()[0][0] == again.json()["id"]

    def test_a_file_that_is_not_a_statement_is_refused_before_parsing(self, file_db_client):
        client, conn = file_db_client
        with patch("finance_copilot.pipeline.ingest.detect_parser") as detect:
            resp = client.post(
                "/api/statements/upload",
                files={"file": ("notes.txt", b"\x89PNG\r\n\x1a\n\x00\x00", "text/plain")},
            )
        assert resp.status_code == 422
        assert "notes.txt" in resp.json()["detail"]
        assert "PDF, CSV, XLSX or XLS" in resp.json()["detail"]
        detect.assert_not_called()
        assert conn.execute("SELECT COUNT(*) FROM statements").fetchone()[0] == 0

    def test_a_text_file_with_no_table_in_it_is_refused_in_words_not_asked_about(self, file_db_client):
        client, conn = file_db_client
        resp = client.post(
            "/api/statements/upload",
            files={"file": ("notes.txt", b"just some words", "text/plain")},
        )
        assert resp.status_code == 422
        assert "needs" not in resp.json()
        assert "No table of transactions" in resp.json()["detail"]
        assert conn.execute("SELECT COUNT(*) FROM statements").fetchone()[0] == 0

    def test_a_second_upload_while_a_job_runs_queues_behind_it(self, file_db_client):
        """Not attached to the running job (it covers another statement) and not
        refused: its own job waits in line, and nothing runs beside the one
        that is running."""
        client, conn = file_db_client
        conn.execute(
            "INSERT INTO annotation_jobs (id, status, total, processed) VALUES ('busy','running',10,4)"
        )
        conn.commit()

        with patch("finance_copilot.api.routes.annotations._run_annotation_job") as worker:
            resp = self._upload(client, self._parser([(5, "Netflix subscription")]))
        assert resp.status_code == 200
        job_id = resp.json()["sorting_job_id"]
        assert job_id != "busy"
        worker.assert_not_called()
        row = conn.execute("SELECT status, statement_id FROM annotation_jobs WHERE id = ?", (job_id,)).fetchone()
        assert row["status"] == "queued"
        assert row["statement_id"] == resp.json()["id"]

    def test_a_job_queue_that_fails_does_not_fail_the_upload(self, file_db_client):
        client, conn = file_db_client
        with patch(
            "finance_copilot.api.routes.annotations.enqueue_annotation_job", side_effect=RuntimeError("boom")
        ):
            resp = self._upload(client, self._parser([(5, "Netflix subscription")]))
        assert resp.status_code == 200
        assert resp.json()["sorting_job_id"] is None
        assert conn.execute("SELECT COUNT(*) FROM statements").fetchone()[0] == 1

    def test_the_active_listing_puts_the_running_job_first(self, file_db_client):
        client, conn = file_db_client
        conn.execute("INSERT INTO annotation_jobs (id, status, created_at) VALUES ('later','queued','2026-01-02 00:00:00')")
        conn.execute("INSERT INTO annotation_jobs (id, status, created_at) VALUES ('first','running','2026-01-01 00:00:00')")
        conn.execute("INSERT INTO annotation_jobs (id, status, created_at) VALUES ('queued_early','queued','2026-01-01 12:00:00')")
        conn.commit()
        with patch("finance_copilot.api.live_jobs._live", {"first", "later", "queued_early"}):
            ids = [j["id"] for j in client.get("/api/annotations/jobs?active=1").json()]
        assert ids == ["first", "queued_early", "later"]


class TestJobRunner:
    """Sorting jobs wait in the table; one runner thread takes them in turn."""

    @pytest.fixture
    def db(self, tmp_path, monkeypatch):
        from finance_copilot.api.deps import get_db as api_get_db
        from finance_copilot.config import settings
        from finance_copilot.db import connection as dbc
        from finance_copilot.main import app

        db_path = str(tmp_path / "runner.db")
        monkeypatch.setattr(settings, "db_path", db_path)
        monkeypatch.setattr(settings, "llm_provider", "none")
        conn = dbc.get_migrated_db(db_path)

        def override():
            c = dbc.get_connection(db_path)
            try:
                yield c
            finally:
                c.close()

        app.dependency_overrides[api_get_db] = override
        yield TestClient(app), conn
        app.dependency_overrides.pop(api_get_db, None)
        conn.close()

    @staticmethod
    def _queue(conn, job_id, created_at, statement_id=None, transaction_ids=None, kind="annotate"):
        conn.execute(
            "INSERT INTO annotation_jobs (id, status, kind, statement_id, transaction_ids, created_at, updated_at) "
            "VALUES (?, 'queued', ?, ?, ?, ?, datetime('now'))",
            (job_id, kind, statement_id, transaction_ids, created_at),
        )
        conn.commit()

    @staticmethod
    def _complete(job_id):
        from finance_copilot.api.routes.annotations import _open_job_connection

        c = _open_job_connection()
        c.execute("UPDATE annotation_jobs SET status='completed' WHERE id=?", (job_id,))
        c.commit()
        c.close()

    def test_queued_jobs_run_once_each_oldest_first_ties_by_id(self, db):
        import json as _json

        from finance_copilot.api.routes.annotations import runner

        _, conn = db
        self._queue(conn, "c", "2026-01-01 00:00:02", statement_id="sc")
        self._queue(conn, "b", "2026-01-01 00:00:01", statement_id="sb", transaction_ids=_json.dumps(["t9"]))
        self._queue(conn, "a", "2026-01-01 00:00:01", statement_id="sa")
        ran = []

        def fake(job_id, statement_id, transaction_ids):
            ran.append((job_id, statement_id, transaction_ids))
            self._complete(job_id)

        with patch("finance_copilot.api.routes.annotations._run_annotation_job", fake):
            while runner.run_one():
                pass
        assert ran == [("a", "sa", None), ("b", "sb", ["t9"]), ("c", "sc", None)]

    def test_a_running_job_of_another_kind_holds_the_line(self, db):
        from finance_copilot.api.routes.annotations import runner

        _, conn = db
        conn.execute("INSERT INTO annotation_jobs (id, status, kind) VALUES ('re','running','reembed')")
        conn.commit()
        self._queue(conn, "q", "2026-01-01 00:00:00")
        with patch("finance_copilot.api.routes.annotations._run_annotation_job") as worker, \
                patch("finance_copilot.api.live_jobs._live", {"re"}):
            while runner.run_one():
                pass
        worker.assert_not_called()

    def test_the_runner_survives_a_job_that_raises_and_runs_the_next(self):
        import threading

        from finance_copilot.api.live_jobs import JobRunner

        todo = ["boom", "second"]
        ran = []
        done = threading.Event()

        def run_next():
            if not todo:
                return False
            name = todo.pop(0)
            if name == "boom":
                raise RuntimeError("could not even start")
            ran.append(name)
            done.set()
            return True

        r = JobRunner(run_next, poll_seconds=0.02)
        r.start()
        try:
            assert done.wait(5)
        finally:
            r.stop()
        assert ran == ["second"]
        assert not r.alive

    def test_start_is_once_per_process_and_stop_is_clean(self):
        from finance_copilot.api.live_jobs import JobRunner

        r = JobRunner(lambda: False, poll_seconds=0.02)
        r.start()
        first = r._thread
        r.start()
        assert r._thread is first
        assert r.alive
        r.stop()
        assert not r.alive
        assert not first.is_alive()

    def test_a_wake_up_runs_a_job_without_waiting_for_the_poll(self):
        import threading

        from finance_copilot.api.live_jobs import JobRunner

        todo = []
        ran = threading.Event()

        def run_next():
            if todo:
                todo.pop()
                ran.set()
                return True
            return False

        r = JobRunner(run_next, poll_seconds=60)
        r.start()
        try:
            todo.append(1)
            r.wake()
            assert ran.wait(5)
        finally:
            r.stop()

    def test_a_queued_job_is_not_reaped_while_it_waits(self, db):
        """Backdate a waiting sorting job past the stale window: with the
        runner alive it is waiting its turn, not an orphan."""
        from finance_copilot.api.routes.annotations import runner

        client, conn = db
        conn.execute("INSERT INTO annotation_jobs (id, status, kind) VALUES ('busy','running','reembed')")
        conn.commit()
        self._queue(conn, "waiting", "2026-01-01 00:00:00")
        self._queue(conn, "waiting_embed", "2026-01-01 00:00:00", kind="reembed")
        conn.execute("UPDATE annotation_jobs SET updated_at = datetime('now', '-1 hour')")
        conn.commit()

        with patch("finance_copilot.api.live_jobs._live", {"busy"}), \
                patch.object(type(runner), "alive", new=True):
            active = client.get("/api/annotations/jobs?active=1").json()
        by_id = {j["id"]: j["status"] for j in active}
        assert by_id == {"busy": "running", "waiting": "queued"}
        # A queued re-embed has no runner behind it: it is reaped as before.
        assert conn.execute("SELECT status FROM annotation_jobs WHERE id='waiting_embed'").fetchone()[0] == "failed"

    def test_without_a_runner_a_quiet_queued_job_is_reaped(self, db):
        client, conn = db
        self._queue(conn, "waiting", "2026-01-01 00:00:00")
        conn.execute("UPDATE annotation_jobs SET updated_at = datetime('now', '-1 hour')")
        conn.commit()
        assert client.get("/api/annotations/jobs?active=1").json() == []

    def test_a_manual_start_attaches_to_the_running_job_not_a_queued_one(self, db):
        client, conn = db
        self._queue(conn, "waiting", "2026-01-01 00:00:00")
        conn.execute(
            "INSERT INTO annotation_jobs (id, status, created_at) VALUES ('doing','running','2026-01-02 00:00:00')"
        )
        conn.commit()
        resp = client.post("/api/annotations/auto-annotate/jobs", json={})
        assert resp.json()["job_id"] == "doing"
        assert resp.json()["attached"] is True

    def test_active_listing_breaks_ties_by_id(self, db):
        client, conn = db
        for jid in ("b", "a"):
            self._queue(conn, jid, "2026-01-01 00:00:00")
        with patch("finance_copilot.api.live_jobs._live", {"a", "b"}):
            ids = [j["id"] for j in client.get("/api/annotations/jobs?active=1").json()]
        assert ids == ["a", "b"]

    def test_a_manual_scoped_job_remembers_its_transactions(self, db):
        client, conn = db
        seen = []

        def fake(job_id, sid, tids):
            seen.append((sid, tids))
            self._complete(job_id)

        with patch("finance_copilot.api.routes.annotations._run_annotation_job", fake):
            resp = client.post(
                "/api/annotations/auto-annotate/jobs", json={"statement_id": "s1", "transaction_ids": ["t1", "t2"]}
            )
        assert resp.status_code == 202
        assert seen == [("s1", ["t1", "t2"])]

    def test_many_queued_uploads_do_not_hold_request_threads(self, db):
        """45 statements queued behind a running job: every upload returns, the
        API still answers, and the only extra thread is the one runner."""
        import threading

        client, conn = db
        conn.execute("INSERT INTO annotation_jobs (id, status, kind) VALUES ('busy','running','reembed')")
        conn.commit()
        ids = []

        def upload(i):
            # Each statement has its own payment: one that repeats an earlier file's is not added.
            parser = TestUploadStartsSorting._parser([(5, f"zqx vendor {i}")])
            with patch("finance_copilot.pipeline.ingest.detect_parser", return_value=parser):
                r = client.post(
                    "/api/statements/upload",
                    files={"file": (f"s{i}.pdf", f"%PDF {i}".encode(), "application/pdf")},
                )
            assert r.status_code == 200
            ids.append(r.json()["sorting_job_id"])

        # What must not happen is a thread per queued statement. The server's
        # request pool (AnyIO worker threads) may retire an idle thread and start
        # a fresh one at any time, so its threads are judged by how many are
        # alive, never by identity; every other thread must already exist
        # after a warm-up. Threads that exit meanwhile are fine.
        def pool(threads):
            return {t for t in threads if type(t).__name__ == "WorkerThread"}

        for i in range(5):
            upload(i)
        before = set(threading.enumerate())
        for i in range(5, 45):
            upload(i)
        after = set(threading.enumerate())
        assert (after - pool(after)) - before == set()
        # One spare for a replacement starting while the old one winds down;
        # a thread per queued statement would add 40.
        assert len(pool(after)) <= len(pool(before)) + 1
        queued = [j["id"] for j in client.get("/api/annotations/jobs?active=1").json() if j["status"] == "queued"]
        assert queued == ids


class TestStatementListSortedCount:
    """One meaning of "sorted": the payments Teach Me is not waiting on."""

    def test_sorted_count_leaves_out_guesses_below_the_bar_and_unsorted_rows(self, client_conn):
        client, conn, _ = client_conn
        _seed_annotated_txn(conn, "t_user", "a_user", source="manual", confidence=1.0)
        _seed_annotated_txn(conn, "t_sure", "a_sure", source="llm", confidence=0.95)
        _seed_annotated_txn(conn, "t_guess", "a_guess", source="llm", confidence=0.4)
        _seed_annotated_txn(conn, "t_uncat", "a_uncat", source="llm", confidence=0.95, category="Uncategorized")
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
            "VALUES ('t_none', 's1', '2026-01-16', 5.0, 'debit', 'zqx')"
        )
        conn.commit()

        stmt = client.get("/api/statements").json()[0]
        assert stmt["txn_count"] == 5
        assert stmt["sorted_count"] == 2
        assert "annotated_count" not in stmt
        # Exactly what Teach Me holds, so the table and the queue agree.
        queue = client.get("/api/annotations/review-queue").json()
        waiting = len(queue["items"]) if isinstance(queue, dict) else len(queue)
        assert stmt["txn_count"] - stmt["sorted_count"] == waiting

    def test_upload_response_checks_only_its_own_balance(self, client_conn):
        client, conn, _ = client_conn
        from finance_copilot.db.queries.transactions import statement_balance_checks

        parser = TestUploadStartsSorting._parser([(5, "Netflix subscription")])
        with patch("finance_copilot.pipeline.ingest.detect_parser", return_value=parser), \
                patch("finance_copilot.pipeline.intake.statement_balance_checks",
                      wraps=statement_balance_checks) as spy:
            r = client.post("/api/statements/upload", files={"file": ("a.pdf", b"%PDF a", "application/pdf")})
        assert r.status_code == 200
        assert spy.call_args.kwargs.get("statement_id") == r.json()["id"]


class TestGroupNames:
    """R2 D: a group name is unique (case and spacing ignored) and a group can be edited."""

    def test_duplicate_group_is_refused_with_a_plain_message(self, client_conn):
        client, _, _ = client_conn
        assert client.post("/api/groups", json={"name": "Coorg weekend"}).status_code == 201
        for again in ("Coorg weekend", "  coorg WEEKEND ", "COORG weekend"):
            resp = client.post("/api/groups", json={"name": again})
            assert resp.status_code == 409
            assert resp.json()["detail"] == 'You already have a group called "Coorg weekend".'
        assert len(client.get("/api/groups").json()) == 1

    def test_name_is_trimmed_and_cannot_be_blank(self, client_conn):
        client, _, _ = client_conn
        made = client.post("/api/groups", json={"name": "  Goa  "})
        assert made.status_code == 201
        assert made.json()["name"] == "Goa"
        assert client.post("/api/groups", json={"name": "   "}).status_code == 422

    def test_patch_renames_and_edits_note_and_labels(self, client_conn):
        client, _, _ = client_conn
        gid = client.post("/api/groups", json={"name": "Trip", "note": "old"}).json()["id"]
        resp = client.patch(f"/api/groups/{gid}", json={"name": " Goa trip ", "note": "Flights split", "labels": ["travel"]})
        assert resp.status_code == 200
        assert resp.json()["name"] == "Goa trip"
        assert resp.json()["note"] == "Flights split"
        assert resp.json()["labels"] == ["travel"]
        # A field left out stays; a blank note clears it.
        only_note = client.patch(f"/api/groups/{gid}", json={"note": ""}).json()
        assert only_note["note"] is None
        assert only_note["name"] == "Goa trip"
        assert only_note["labels"] == ["travel"]

    def test_patch_cannot_take_another_groups_name(self, client_conn):
        client, _, _ = client_conn
        client.post("/api/groups", json={"name": "Flat"})
        gid = client.post("/api/groups", json={"name": "Trip"}).json()["id"]
        resp = client.patch(f"/api/groups/{gid}", json={"name": "flat"})
        assert resp.status_code == 409
        assert client.get(f"/api/groups/{gid}").json()["name"] == "Trip"
        # Changing only its own capitalisation is fine.
        assert client.patch(f"/api/groups/{gid}", json={"name": "TRIP"}).status_code == 200
        assert client.patch(f"/api/groups/{gid}", json={"name": " "}).status_code == 422

    def test_patch_unknown_group_is_404(self, client_conn):
        client, _, _ = client_conn
        assert client.patch("/api/groups/nope", json={"name": "x"}).status_code == 404


class TestPeopleDuplicates:
    """R2 D: two real people can share a name, so only the same name AND the
    same match-token (or both without one) counts as the same person."""

    def test_same_name_and_handle_is_refused(self, client_conn):
        client, _, _ = client_conn
        assert client.post("/api/people", json={"name": "Neha Gupta", "upi": "neha@paytm"}).status_code == 201
        resp = client.post("/api/people", json={"name": " neha gupta ", "upi": "NEHA@paytm"})
        assert resp.status_code == 409
        assert resp.json()["detail"] == 'You already have Neha Gupta with the match "neha@paytm".'
        assert len(client.get("/api/people").json()) == 1

    def test_same_name_without_handles_is_refused(self, client_conn):
        client, _, _ = client_conn
        client.post("/api/people", json={"name": "Neha Gupta"})
        resp = client.post("/api/people", json={"name": "Neha Gupta"})
        assert resp.status_code == 409
        assert resp.json()["detail"] == "You already have Neha Gupta."

    def test_same_name_with_a_different_handle_is_allowed(self, client_conn):
        client, _, _ = client_conn
        client.post("/api/people", json={"name": "Neha Gupta", "upi": "neha@paytm"})
        assert client.post("/api/people", json={"name": "Neha Gupta", "upi": "neha.g@okaxis"}).status_code == 201
        assert client.post("/api/people", json={"name": "Neha Gupta"}).status_code == 201

    def test_blank_name_is_refused(self, client_conn):
        client, _, _ = client_conn
        assert client.post("/api/people", json={"name": "  "}).status_code == 422

    def test_edit_cannot_turn_one_person_into_another(self, client_conn):
        client, _, _ = client_conn
        client.post("/api/people", json={"name": "Neha Gupta", "upi": "neha@paytm"})
        other = client.post("/api/people", json={"name": "Neha Gupta", "upi": "n2@okaxis"}).json()["id"]
        clash = client.patch(f"/api/people/{other}", json={"name": "Neha Gupta", "upi": "neha@paytm"})
        assert clash.status_code == 409
        # Saving a person unchanged, or changing only the relationship, is fine.
        ok = client.patch(f"/api/people/{other}", json={"name": "Neha Gupta", "upi": "n2@okaxis", "relationship": "friend"})
        assert ok.status_code == 200
