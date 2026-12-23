"""Closing a month of the sample ledger through the API, the way the screen will (R6 part A)."""
from __future__ import annotations

from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from finance_copilot.clock import today
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.db.queries.insights import summarize_insights
from finance_copilot.demo_seed import seed


@pytest.fixture(autouse=True)
def pinned_today(monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-11-15")


@pytest.fixture
def demo():
    from finance_copilot.main import app

    conn = get_connection()
    init_db(conn)
    seed(conn, today())
    conn.commit()
    with patch("finance_copilot.api.routes.annotations._embed_in_background"), \
            patch("finance_copilot.api.routes.annotations.embed_transaction", return_value=False), \
            patch("finance_copilot.api.routes.annotations.embed_transactions"):
        yield TestClient(app), conn
    conn.close()


def test_the_oldest_full_month_closes_once_it_is_sorted_and_reopens(demo):
    client, conn = demo
    listing = client.get("/api/months").json()
    assert listing["current"] == "2026-11"
    states = {m["month"]: m["state"] for m in listing["months"]}
    # The books hold the last twelve months, so the oldest of those.
    shown = client.get("/api/accounts/books").json()["months"]
    oldest = min(m for m, s in states.items() if s == "ready" and m in shown)
    assert states["2026-11"] == "open"

    # One payment of the month loses its label: the month is open again until it is sorted.
    txn = conn.execute(
        "SELECT t.id, a.id AS ann FROM transactions t JOIN annotations a ON a.transaction_id = t.id "
        "WHERE substr(t.txn_date, 1, 7) = ? AND a.source NOT IN ('pair') AND t.debit_credit = 'debit' LIMIT 1",
        (oldest,),
    ).fetchone()
    conn.execute("UPDATE annotations SET category = 'Uncategorized', category_id = NULL, subcategory = NULL, "
                 "subcategory_id = NULL WHERE id = ?", (txn["ann"],))
    conn.commit()
    refused = client.post(f"/api/months/{oldest}/close")
    assert refused.status_code == 409
    assert refused.json()["code"] == "not_ready" and "uncategorised" in refused.json()["open_steps"]
    assert client.post("/api/annotations/bulk-category", json={
        "transaction_ids": [txn["id"]], "category": "Shopping",
    }).status_code == 200

    closed = client.post(f"/api/months/{oldest}/close")
    assert closed.status_code == 200, closed.text
    body = closed.json()
    assert body["state"] == "closed" and body["summary"]["version"] == 1
    assert {m["month"]: m["state"] for m in client.get("/api/months").json()["months"]}[oldest] == "closed"

    # The figures the page will read are the snapshot's, and a refused write leaves them so.
    frozen = body["summary"]["figures"]
    assert client.patch(f"/api/annotations/{txn['ann']}", json={"category": "Travel"}).status_code == 409
    live = summarize_insights(conn, oldest)
    assert {key: live[key] for key in frozen} == frozen
    again = client.get(f"/api/months/{oldest}").json()
    assert again["summary"]["figures"] == frozen

    books = client.get("/api/accounts/books").json()
    assert books["month_states"][oldest] == "closed"

    reopened = client.post(f"/api/months/{oldest}/reopen")
    assert reopened.status_code == 200 and reopened.json()["state"] == "ready"
    assert client.patch(f"/api/annotations/{txn['ann']}", json={"category": "Travel"}).status_code == 200
    assert [e["event"] for e in client.get(f"/api/months/{oldest}").json()["events"]] == ["close", "reopen"]


def test_a_bad_month_is_a_422_and_the_current_month_cannot_close(demo):
    client, conn = demo
    assert client.get("/api/months/2026-13").status_code == 422
    assert client.post("/api/months/nope/close").status_code == 422
    current = client.post("/api/months/2026-11/close")
    assert current.status_code == 409 and current.json()["code"] == "not_ready"
    assert "month_over" in current.json()["open_steps"]
    assert client.post("/api/months/2026-08/reopen").json()["code"] == "not_closed"
