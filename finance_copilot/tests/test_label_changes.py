"""Labels, Check and transfers are changes: one edit and what it decided again are one
change, listed in words and undone by the one undo wherever it is asked for."""
from __future__ import annotations

import json
import sqlite3
import threading
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from test_review_undo import _label, _pay, _state, _undo

from finance_copilot import changes
from finance_copilot.db.connection import get_connection, get_migrated_db

LABELS = "finance_copilot.actions.write_labels"


@pytest.fixture
def conn():
    c = get_migrated_db(":memory:")
    c.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s', 't', '1', '2026-06')")
    c.commit()
    return c


@pytest.fixture
def client(conn):
    from finance_copilot.api.deps import get_db as api_get_db
    from finance_copilot.main import app

    app.dependency_overrides[api_get_db] = lambda: conn
    with patch(f"{LABELS}.embed_transaction", return_value=False), patch(f"{LABELS}.embed_transactions"):
        yield TestClient(app)
    app.dependency_overrides.pop(api_get_db, None)


def _detail(client, change_id):
    return client.get(f"/api/changes/{change_id}").json()


def _named(conn, txn_id, payee, **more):
    """A guess whose payee is what the transaction says, with no merchant of its own."""
    _pay(conn, txn_id, payee, **more)
    conn.execute("UPDATE annotations SET merchant = NULL WHERE transaction_id = ?", (txn_id,))
    conn.commit()


def _three_and_one(conn):
    for n in range(3):
        _named(conn, f"t{n}", "BLUE TOKAI", label="Shopping", day=n + 1)
    _named(conn, "other", "BLUE TOKAI", label="Health", day=9, confidence=0.3)


def test_an_answer_and_what_it_decided_again_are_one_change_counted_apart(client, conn):
    _three_and_one(conn)
    before = _state(conn)
    body = _label(client, ["t0", "t1", "t2"], "Food & Dining").json()
    assert body["change_id"] and body["undo_token"] == body["change_id"]
    assert [r["transaction_id"] for r in body["reevaluated"]] == ["other"]
    assert conn.execute("SELECT COUNT(*) FROM change_sets").fetchone()[0] == 1

    found = _detail(client, body["change_id"])
    assert found["summary"] == "Put 3 transactions to BLUE TOKAI in Food & Dining"
    assert {r["transaction_id"] for r in found["rows"] if r["again"]} == {"other"}
    assert {r["transaction_id"] for r in found["rows"] if not r["again"]} == {"t0", "t1", "t2"}

    assert client.post(f"/api/changes/{body['change_id']}/undo").status_code == 200
    assert _state(conn) == before


def test_undoing_from_the_changes_list_teaches_the_same_as_undoing_in_check(client, conn):
    from finance_copilot.pipeline.annotate import rescore_review_queue

    def run(undo):
        conn.execute("DELETE FROM annotations")
        conn.execute("DELETE FROM transactions")
        conn.execute("DELETE FROM feedback_stats")
        conn.commit()
        for n in range(3):
            _pay(conn, f"t{n}", "CHAI WALA", "Food & Dining", day=n + 1)
        answer = _label(client, ["t0", "t1", "t2"], "Food & Dining").json()
        _pay(conn, "new", "CHAI WALA", day=20)
        rescore_review_queue(conn)
        assert undo(answer["change_id"]).status_code == 200
        return _state(conn)["annotations"]

    def labels(rows):
        return [(r["transaction_id"], r["category"], r["source"], r["confidence"]) for r in rows]

    from_check = run(lambda change: _undo(client, change))
    from_list = run(lambda change: client.post(f"/api/changes/{change}/undo"))
    assert labels(from_check) == labels(from_list)
    assert dict((r["transaction_id"], r["confidence"]) for r in from_list)["new"] < 0.85


def test_an_undo_puts_back_what_it_can_and_names_the_rest(client, conn):
    _pay(conn, "a", "ONE", label="Shopping", day=1)
    _pay(conn, "b", "TWO", label="Shopping", day=2)
    token = _label(client, ["a", "b"], "Health").json()["undo_token"]
    _label(client, ["b"], "Travel")
    resp = _undo(client, token)
    assert resp.status_code == 200, resp.text
    assert resp.json()["restored"] == ["a"]
    assert [item["transaction_id"] for item in resp.json()["left"]] == ["b"]
    assert conn.execute("SELECT category FROM annotations WHERE transaction_id = 'b'").fetchone()[0] == "Travel"


def test_every_label_edit_names_its_change(client, conn):
    _pay(conn, "bare", "CORNER SHOP", day=1)
    _named(conn, "guess", "CHAI WALA", label="Shopping", day=2)
    _named(conn, "waiting", "METRO CARD", label="Shopping", day=3)
    created = client.post("/api/annotations", json={
        "transaction_id": "bare", "category": "Health", "source": "manual", "confidence": 1.0}).json()
    patched = client.patch("/api/annotations/a_guess", json={"category": "Travel"}).json()
    tagged = client.patch("/api/annotations/a_guess", json={"tags": ["trip"]}).json()
    named = client.patch("/api/annotations/a_guess", json={"merchant": "Chai"}).json()
    skipped = client.post("/api/annotations/review-queue/skip", json={"transaction_id": "waiting"}).json()
    back = client.post("/api/annotations/review-queue/unsnooze").json()
    summaries = [_detail(client, b["change_id"])["summary"] for b in (created, patched, tagged, named, skipped, back)]
    assert summaries == [
        "Put 1 transaction to CORNER SHOP in Health",
        "Put 1 transaction to CHAI WALA in Travel",
        "Tagged CHAI WALA: trip",
        "Edited Chai",
        "Set aside METRO CARD",
        "Brought back 1 transaction set aside",
    ]


def test_apply_to_similar_writes_the_category_ids_too(client, conn):
    _pay(conn, "donor", "DONOR", label="Shopping", day=1)
    _pay(conn, "near", "NEAR", label="Shopping", day=2)
    client.patch("/api/annotations/a_donor", json={"category": "Health"})
    body = client.post("/api/annotations/a_donor/apply-to-similar", json={"transaction_ids": ["near"]}).json()
    assert body["applied"] == 1 and body["change_id"]
    rows = conn.execute(
        "SELECT a.category, c.name FROM annotations a JOIN categories c ON c.id = a.category_id "
        "WHERE a.transaction_id = 'near'").fetchone()
    assert tuple(rows) == ("Health", "Health")


def test_forgetting_a_payee_can_be_undone(client, conn):
    for n in range(3):
        _pay(conn, f"t{n}", "SWIGGY", label="Food & Dining", source="manual", confidence=1.0, day=n + 1)
    resp = client.delete("/api/annotations/learned-rules/SWIGGY?direction=debit")
    assert resp.status_code == 200
    assert client.get("/api/annotations/learned-rules").json() == []
    assert client.post(f"/api/changes/{resp.json()['change_id']}/undo").status_code == 200
    assert client.get("/api/annotations/learned-rules").json()


def test_the_old_undo_table_is_gone(conn):
    assert conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'review_undo'").fetchone() is None


@pytest.fixture
def on_disk(tmp_path):
    """Every request on its own connection, as the running app does it."""
    from finance_copilot.api.deps import get_db as api_get_db
    from finance_copilot.main import app

    path = str(tmp_path / "labels.db")
    c = get_migrated_db(path)
    c.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s', 't', '1', '2026-06')")
    c.commit()

    def per_request():
        own = get_connection(path)
        try:
            yield own
        finally:
            own.close()

    app.dependency_overrides[api_get_db] = per_request
    with patch(f"{LABELS}.embed_transaction", return_value=False), patch(f"{LABELS}.embed_transactions"):
        yield path, c
    app.dependency_overrides.pop(api_get_db, None)
    c.close()


def _together(*calls):
    """Start every call at the same moment on its own thread; their results."""
    from finance_copilot.main import app

    start = threading.Barrier(len(calls))
    out: list = [None] * len(calls)

    def run(n, call):
        start.wait()
        try:
            out[n] = call(TestClient(app))
        except Exception as error:  # surfaced by the caller's assertions
            out[n] = error

    threads = [threading.Thread(target=run, args=(n, c)) for n, c in enumerate(calls)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(20)
    assert not any(t.is_alive() for t in threads), "deadlocked"
    return out


def test_answers_in_quick_succession_lose_no_write(on_disk):
    path, conn = on_disk
    ids = [f"t{n}" for n in range(12)]
    for n, tid in enumerate(ids):
        _pay(conn, tid, f"PAYEE {n}", label="Shopping", day=n + 1)
    before = _state(conn)
    answers = _together(*[
        lambda client, t=tid: client.post(f"/api/annotations/a_{t}/confirm", json={"category": "Shopping"})
        for tid in ids
    ])
    assert [a.status_code for a in answers] == [200] * len(ids), [getattr(a, "text", a) for a in answers]
    assert conn.execute("SELECT COUNT(*) FROM annotations WHERE source = 'manual'").fetchone()[0] == len(ids)
    assert conn.execute("SELECT confirmed FROM feedback_stats").fetchone()[0] == len(ids)
    assert conn.execute("SELECT COUNT(*) FROM change_sets").fetchone()[0] == len(ids)

    undone = _together(*[
        lambda client, t=a.json()["undo_token"]: _undo(client, t) for a in answers
    ])
    assert [u.status_code for u in undone] == [200] * len(ids), [getattr(u, "text", u) for u in undone]
    assert _state(conn) == before


def test_answers_while_a_sort_writes_lose_no_write(on_disk):
    """A sort holds the write lock in batches on its own connection while answers and an
    undo arrive."""
    path, conn = on_disk
    for n in range(4):
        _pay(conn, f"g{n}", f"PAYEE {n}", label="Shopping", day=n + 1)
    for n in range(200):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
            "VALUES (?, 's', '2026-06-20', 1, 'debit', 'Netflix subscription')", (f"n{n}",))
    conn.commit()
    failures: list = []
    done = threading.Event()

    def sort():
        job = get_connection(path)
        job.execute("PRAGMA busy_timeout=30000")
        try:
            for n in range(200):
                job.execute(
                    "INSERT INTO annotations (id, transaction_id, category, confidence, source) "
                    "VALUES (?, ?, 'Entertainment', 0.9, 'rule')", (f"an{n}", f"n{n}"))
                if n % 10 == 9:
                    job.commit()
        except sqlite3.Error as error:
            failures.append(error)
        finally:
            job.close()
            done.set()

    thread = threading.Thread(target=sort)

    def answer(client, tid):
        response = client.post(f"/api/annotations/a_{tid}/confirm", json={"category": "Shopping"})
        assert response.status_code == 200, response.text
        return response.json()["change_id"]

    thread.start()
    ids = _together(*[lambda client, t=f"g{n}": answer(client, t) for n in range(4)])
    thread.join(20)
    assert done.is_set() and not failures
    assert all(isinstance(i, str) for i in ids), ids
    assert conn.execute("SELECT COUNT(*) FROM annotations").fetchone()[0] == 204
    # What the sort wrote is in no change: the recorder sees only its own connection.
    logged = conn.execute("SELECT DISTINCT transaction_id FROM change_log WHERE transaction_id IS NOT NULL")
    assert {r[0] for r in logged} == {f"g{n}" for n in range(4)}
    changes.undo(conn, ids[0])
    assert conn.execute("SELECT source FROM annotations WHERE transaction_id = 'g0'").fetchone()[0] == "llm"
    assert json.loads(conn.execute("SELECT input_json FROM change_sets LIMIT 1").fetchone()[0])
