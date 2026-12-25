"""Runtime config: threshold override, BYOM/LLM config, and export (roadmap 3.9, 3.11)."""
from __future__ import annotations

import sqlite3
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from finance_copilot.config import settings
from finance_copilot.db.connection import init_db
from finance_copilot.db.queries.app_settings import get_confidence_threshold, get_llm_config


def _make_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    init_db(conn)
    return conn


@pytest.fixture
def client_conn():
    from finance_copilot.api.deps import get_db as api_get_db
    from finance_copilot.main import app

    conn = _make_conn()
    app.dependency_overrides[api_get_db] = lambda: conn
    client = TestClient(app)
    yield client, conn
    app.dependency_overrides.pop(api_get_db, None)
    conn.close()


class TestThreshold:
    def test_default_is_config_value(self, client_conn):
        client, _ = client_conn
        assert client.get("/api/config").json()["confidence_threshold"] == settings.confidence_threshold

    def test_put_persists_and_reads_back(self, client_conn):
        client, conn = client_conn
        r = client.put("/api/config", json={"confidence_threshold": 0.7})
        assert r.json()["confidence_threshold"] == 0.7
        assert get_confidence_threshold(conn) == 0.7

    def test_out_of_range_rejected(self, client_conn):
        client, _ = client_conn
        assert client.put("/api/config", json={"confidence_threshold": 1.5}).status_code == 422

    def test_dev_mode_unaffected_by_threshold_put(self, client_conn):
        client, _ = client_conn
        client.put("/api/config", json={"dev_mode": True})
        client.put("/api/config", json={"confidence_threshold": 0.6})
        assert client.get("/api/config").json()["dev_mode"] is True


class TestAiActive:
    @pytest.mark.parametrize(("provider", "active"), [("none", False), ("ollama", True), ("openai", True)])
    def test_config_says_whether_a_model_is_configured(self, client_conn, monkeypatch, provider, active):
        client, _ = client_conn
        monkeypatch.setattr(settings, "llm_provider", provider)
        assert client.get("/api/config").json()["ai_active"] is active
        assert client.put("/api/config", json={"dev_mode": False}).json()["ai_active"] is active


class TestLlmConfig:
    def test_get_redacts_api_key(self, client_conn):
        client, _ = client_conn
        body = client.get("/api/config/llm").json()
        assert "llm_api_key" not in body
        assert body["llm_api_key_set"] is False
        assert body["llm_provider"] == settings.llm_provider

    def test_put_persists_and_applies_to_settings(self, client_conn):
        client, conn = client_conn
        client.put("/api/config/llm", json={"llm_provider": "openai", "llm_model": "gpt-4o-mini", "llm_base_url": "https://x/v1"})
        stored = get_llm_config(conn, include_secret=True)
        assert stored["llm_provider"] == "openai"
        assert stored["llm_model"] == "gpt-4o-mini"
        # Applied onto the live singleton so the pipeline reads it.
        assert settings.llm_provider == "openai"

    def test_the_key_stays_with_the_address_it_was_saved_for(self, client_conn, monkeypatch):
        client, conn = client_conn
        monkeypatch.setattr(settings, "llm_api_key", "from-the-environment")
        first = {"llm_provider": "openai", "llm_base_url": "https://one.example/v1", "llm_api_key": "secret-1"}
        client.put("/api/config/llm", json=first)
        assert settings.llm_api_key == "secret-1"
        # Another path on the same host keeps it.
        client.put("/api/config/llm", json={"llm_base_url": "https://one.example/v2", "llm_api_key": ""})
        assert get_llm_config(conn, include_secret=True)["llm_api_key"] == "secret-1"
        # Another host does not get it, nor the one in the environment.
        body = client.put("/api/config/llm", json={"llm_base_url": "https://two.example/v1"}).json()
        assert body["llm_api_key_set"] is False
        assert get_llm_config(conn, include_secret=True)["llm_api_key"] == ""
        assert settings.llm_api_key == ""
        # A key given together with a new address is the new address's.
        client.put("/api/config/llm", json={"llm_base_url": "https://three.example/v1", "llm_api_key": "secret-3"})
        assert get_llm_config(conn, include_secret=True)["llm_api_key"] == settings.llm_api_key == "secret-3"

    def test_blank_key_keeps_existing(self, client_conn):
        client, conn = client_conn
        client.put("/api/config/llm", json={"llm_provider": "openai", "llm_api_key": "secret-1"})
        client.put("/api/config/llm", json={"llm_provider": "openai", "llm_api_key": ""})
        assert get_llm_config(conn, include_secret=True)["llm_api_key"] == "secret-1"
        assert client.get("/api/config/llm").json()["llm_api_key_set"] is True

    def test_invalid_provider_rejected(self, client_conn):
        client, _ = client_conn
        assert client.put("/api/config/llm", json={"llm_provider": "gemini"}).status_code == 422

    def test_local_embeddings_rejected_when_fastembed_missing(self, client_conn):
        client, conn = client_conn
        with patch(
            "finance_copilot.pipeline.embed.local_embeddings_installed", return_value=False
        ):
            r = client.put("/api/config/llm", json={"embedding_provider": "local"})
        assert r.status_code == 422
        assert "Python 3.14" in r.json()["detail"]
        assert get_llm_config(conn)["embedding_provider"] != "local"

    def test_stored_local_embeddings_do_not_block_other_saves(self, client_conn, monkeypatch):
        # Chosen on another Python, then run where fastembed is missing: the form
        # re-sends the stored value, and saving another field must still work.
        client, conn = client_conn
        monkeypatch.setattr(settings, "embedding_provider", "local")
        with patch(
            "finance_copilot.pipeline.embed.local_embeddings_installed", return_value=False
        ):
            r = client.put(
                "/api/config/llm",
                json={"llm_provider": "none", "embedding_provider": "local"},
            )
        assert r.status_code == 200
        assert get_llm_config(conn)["llm_provider"] == "none"

    def teardown_method(self):
        # Reset the mutated singleton so provider changes don't leak across tests.
        settings.llm_provider = "ollama"


class TestExport:
    def _seed(self, conn):
        conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s1','t','1','2026-01')")
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) VALUES ('t1','s1','2026-01-05',100,'debit','COFFEE')"
        )
        conn.commit()

    def test_csv_export(self, client_conn):
        client, conn = client_conn
        self._seed(conn)
        r = client.get("/api/transactions/export?format=csv")
        assert r.status_code == 200
        assert "text/csv" in r.headers["content-type"]
        assert "COFFEE" in r.text
        assert r.text.splitlines()[0].startswith("id,txn_date,amount")

    def test_json_export(self, client_conn):
        client, conn = client_conn
        self._seed(conn)
        r = client.get("/api/transactions/export?format=json")
        assert r.status_code == 200
        rows = r.json()
        assert rows[0]["raw_description"] == "COFFEE"

    def test_bad_format_rejected(self, client_conn):
        client, _ = client_conn
        assert client.get("/api/transactions/export?format=xml").status_code == 422


class TestExportInternals:
    """The export carries no stage or confidence unless dev mode is on."""

    def _client_conn(self, client_conn):
        client, conn = client_conn
        conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s', 't', '1', '2026-06')")
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
            "VALUES ('t1', 's', '2026-06-01', 10, 'debit', 'COFFEE')"
        )
        conn.execute(
            "INSERT INTO annotations (id, transaction_id, category, confidence, source) VALUES ('a1', 't1', 'Food', 0.7, 'llm')"
        )
        conn.commit()
        return client, conn

    def test_off_by_default(self, client_conn):
        client, _ = self._client_conn(client_conn)
        header = client.get("/api/transactions/export?format=csv").text.splitlines()[0].split(",")
        assert "source" not in header and "confidence" not in header and "category" in header
        row = client.get("/api/transactions/export?format=json").json()[0]
        assert "source" not in row and "confidence" not in row

    def test_dev_mode_keeps_them(self, client_conn):
        from finance_copilot.db.queries.app_settings import set_dev_mode

        client, conn = self._client_conn(client_conn)
        set_dev_mode(conn, True)
        conn.commit()
        header = client.get("/api/transactions/export?format=csv").text.splitlines()[0].split(",")
        assert "source" in header and "confidence" in header
        assert client.get("/api/transactions/export?format=json").json()[0]["source"] == "llm"
