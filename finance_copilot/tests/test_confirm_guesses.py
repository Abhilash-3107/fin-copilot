"""Confirming many best guesses in one answer (POST /api/annotations/confirm-guesses):
each keeps its own label, it is all or none, it does what confirming one at a time does,
and one undo puts everything back. bulk-label's undo is held to the same exactness."""
from __future__ import annotations

from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from test_review_undo import _pay, _state, _undo

from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.db.queries.months import month_state


def ledger():
    c = get_connection(":memory:")
    init_db(c)
    c.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s', 't', '1', '2026-06')")
    c.commit()
    return c


@pytest.fixture
def conn():
    return ledger()


@pytest.fixture
def client(conn):
    from finance_copilot.api.deps import get_db as api_get_db
    from finance_copilot.main import app

    app.dependency_overrides[api_get_db] = lambda: conn
    with patch("finance_copilot.api.routes.annotations.embed_transaction", return_value=False), \
            patch("finance_copilot.api.routes.annotations.embed_transactions"):
        yield TestClient(app)
    app.dependency_overrides.pop(api_get_db, None)


def item(txn, category, subcategory=None):
    return {"transaction_id": txn, "category": category, "subcategory": subcategory}


def confirm(client, *items):
    return client.post("/api/annotations/confirm-guesses", json={"items": list(items)})


def guesses(conn):
    """Guesses with everything an answer could lose: two payees and labels, tags, a
    subcategory, an earlier source, a skipped one, and one with no tags at all."""
    _pay(conn, "t0", "CHAI WALA", "Food & Dining", day=1, tags='["work"]')
    _pay(conn, "t1", "CHAI WALA", "Food & Dining", day=2, source="rag_prompted", confidence=0.6)
    _pay(conn, "t2", "METRO CARD", "Transport", day=3, source="rag_direct", confidence=0.2)
    _pay(conn, "t3", "CORNER SHOP", "Shopping", day=4)
    conn.execute("UPDATE annotations SET subcategory = 'Cab & Auto', original_source = 'rule' WHERE transaction_id = 't2'")
    conn.execute("UPDATE transactions SET review_snoozed_at = '2026-06-20 10:00:00' WHERE id = 't3'")
    conn.commit()
    return [item("t0", "Food & Dining"), item("t1", "Food & Dining"), item("t2", "Transport", "Cab & Auto"),
            item("t3", "Shopping")]


def test_each_keeps_its_own_label_and_one_undo_restores_everything(client, conn):
    items = guesses(conn)
    before = _state(conn)
    resp = confirm(client, *items)
    assert resp.status_code == 200, resp.text
    assert resp.json()["updated"] == 4 and resp.json()["undo_token"]
    got = {r["transaction_id"]: dict(r) for r in conn.execute("SELECT * FROM annotations")}
    assert {(k, v["category"], v["subcategory"], v["source"], v["confidence"]) for k, v in got.items()} == {
        ("t0", "Food & Dining", None, "manual", 1.0), ("t1", "Food & Dining", None, "manual", 1.0),
        ("t2", "Transport", "Cab & Auto", "manual", 1.0), ("t3", "Shopping", None, "manual", 1.0)}
    assert got["t0"]["tags"] == '["work"]' and got["t2"]["original_source"] == "rule"
    assert conn.execute("SELECT COUNT(*) FROM transactions WHERE review_snoozed_at IS NOT NULL").fetchone()[0] == 0
    assert sum(r[2] for r in _state(conn)["feedback"]) == 4

    assert _undo(client, resp.json()["undo_token"]).status_code == 200
    assert _state(conn) == before


@pytest.mark.parametrize("change", [
    "UPDATE annotations SET category = 'Shopping' WHERE transaction_id = 't1'",
    "UPDATE annotations SET subcategory = 'Restaurants' WHERE transaction_id = 't1'",
    "UPDATE annotations SET source = 'manual' WHERE transaction_id = 't1'",
    "UPDATE annotations SET confidence = 0.99 WHERE transaction_id = 't1'",
    "DELETE FROM annotations WHERE transaction_id = 't1'",
])
def test_one_row_that_changed_refuses_the_whole_request(client, conn, change):
    items = guesses(conn)
    conn.execute(change)
    conn.commit()
    before = _state(conn)
    resp = confirm(client, *items)
    assert resp.status_code == 409
    assert (resp.json()["code"], resp.json()["changed"]) == ("guesses_changed", ["t1"])
    assert _state(conn) == before
    assert conn.execute("SELECT COUNT(*) FROM review_undo").fetchone()[0] == 0


def test_a_payment_that_is_gone_is_named_as_changed(client, conn):
    items = guesses(conn)
    resp = confirm(client, *items, item("nope", "Shopping"))
    assert resp.status_code == 409 and resp.json()["changed"] == ["nope"]
    assert confirm(client).status_code == 422


def test_a_closed_month_is_refused_as_elsewhere(client, conn, monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-07-05")
    items = guesses(conn)
    token = confirm(client, items[0]).json()["undo_token"]
    assert client.post("/api/months/2026-06/close").status_code == 200
    before = _state(conn)
    resp = confirm(client, *items[1:])
    assert resp.status_code == 409 and resp.json()["code"] == "month_closed"
    assert _undo(client, token).status_code == 409
    assert _state(conn) == before and month_state(conn, "2026-06")["state"] == "closed"


def _comparable(conn):
    state = _state(conn)
    for row in state["annotations"]:
        row.pop("annotated_at")
        row.pop("reasoning")
    return state


def test_it_does_what_confirming_one_at_a_time_does(client, conn):
    """Three confirmed payments teach the payee, so a fourth guess of another category is
    decided again, whichever way the three were confirmed."""
    def build(c):
        for n in range(3):
            _pay(c, f"t{n}", "CHAI WALA", "Food & Dining", day=n + 1)
        _pay(c, "t9", "CHAI WALA", "Shopping", day=9)

    build(conn)
    together = confirm(client, *[item(f"t{n}", "Food & Dining") for n in range(3)])
    assert together.status_code == 200 and [c["transaction_id"] for c in together.json()["reevaluated"]] == ["t9"]
    after_together = _comparable(conn)
    assert _undo(client, together.json()["undo_token"]).status_code == 200
    assert conn.execute("SELECT category, source FROM annotations WHERE transaction_id = 't9'").fetchone()[0] == "Shopping"
    for n in range(3):
        assert client.post(f"/api/annotations/a_t{n}/confirm", json={"category": "Food & Dining"}).status_code == 200
    assert _comparable(conn) == after_together


@pytest.mark.parametrize("category", ["Food & Dining", "Travel"])
def test_bulk_label_undo_restores_guesses_exactly(client, conn, category):
    guesses(conn)
    conn.execute("UPDATE transactions SET review_snoozed_at = '2026-06-21 10:00:00' WHERE id = 't0'")
    conn.commit()
    before = _state(conn)
    resp = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": ["t0", "t1", "t2", "t3"], "label": {"category": category}})
    assert resp.status_code == 200
    assert _undo(client, resp.json()["undo_token"]).status_code == 200
    assert _state(conn) == before
