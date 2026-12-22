"""Ledger search treats capital and small letters alike in every script, not only a-z.

SQLite's LOWER() leaves É, Ü or Σ as they are while Python's lower() does not, so a
search for "École" was compared in small letters with text that still had its capital.
"""
from __future__ import annotations

import unicodedata

import pytest
from test_api_routes import client_conn  # noqa: F401  (fixture)


@pytest.fixture
def client(client_conn):  # noqa: F811
    client, conn, _ = client_conn
    conn.execute(
        "INSERT INTO statements (id, bank_name, parser_version, statement_month) "
        "VALUES ('s1', 'test', '1', '2026-01')"
    )
    payments = [
        # (id, printed line, UPI note, name of the payment, note the user wrote)
        ("printed", "CARD/ÉCOLE DE MUSIQUE", None, None, None),
        ("upi_note", "UPI/1", '{"note": "école fees"}', None, None),
        ("named", "UPI/2", None, "École Mondiale", None),
        ("noted", "UPI/3", None, None, "for the école"),
        # The same word typed on a Mac: E followed by a combining accent.
        ("decomposed", "UPI/4", None, unicodedata.normalize("NFD", "École"), None),
        ("merchant", "UPI/5", None, None, None),
        ("payee", "UPI/6", None, None, None),
        ("other", "UPI/SWIGGY", None, None, None),
    ]
    for txn_id, printed, upi, name, note in payments:
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, "
            "upi_meta, display_name, user_note, counterparty_key) "
            "VALUES (?, 's1', '2026-01-15', 10, 'debit', ?, ?, ?, ?, ?)",
            (txn_id, printed, upi, name, note, f"KEY {txn_id}"),
        )
    conn.execute(
        "INSERT INTO annotations (id, transaction_id, merchant, category, confidence, source) "
        "VALUES ('a1', 'merchant', 'L''École', 'Education', 1, 'manual')"
    )
    conn.execute("INSERT INTO payee_names (counterparty_key, name) VALUES ('KEY payee', 'ÉCOLE')")
    conn.commit()
    return client


@pytest.mark.parametrize("typed", ["École", "école", "ÉCOLE", unicodedata.normalize("NFD", "école")])
def test_accented_search_ignores_case(client, typed):
    found = {t["id"] for t in client.get("/api/transactions", params={"q": typed}).json()}
    assert found == {"printed", "upi_note", "named", "noted", "decomposed", "merchant", "payee"}
    assert client.get("/api/transactions/summary", params={"q": typed}).json()["count"] == len(found)


def test_plain_search_is_unchanged(client):
    found = {t["id"] for t in client.get("/api/transactions", params={"q": "SwIgGy"}).json()}
    assert found == {"other"}
