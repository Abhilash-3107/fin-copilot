"""Labels, Check and transfers are changes: one edit and what it decided again are one
change, listed in words and undone by the one undo wherever it is asked for."""
from __future__ import annotations

import threading
import time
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
    assert body["change_id"] and body["change_id"] == body["change_id"]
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
    token = _label(client, ["a", "b"], "Health").json()["change_id"]
    _label(client, ["b"], "Travel")
    resp = _undo(client, token)
    assert resp.status_code == 200, resp.text
    assert resp.json()["transactions"] == ["a"]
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
        "Put a transaction to CORNER SHOP in Health",
        "Put a transaction to CHAI WALA in Travel",
        "Tagged CHAI WALA: trip",
        "Edited CHAI WALA",  # the payee as it was, not the merchant the edit gave it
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
        lambda client, t=a.json()["change_id"]: _undo(client, t) for a in answers
    ])
    assert [u.status_code for u in undone] == [200] * len(ids), [getattr(u, "text", u) for u in undone]
    assert _state(conn) == before


def test_answers_that_arrive_mid_batch_of_a_sort_wait_for_it_and_lose_no_write(on_disk):
    """The sort holds the write lock with a batch uncommitted while four answers arrive."""
    path, conn = on_disk
    for n in range(4):
        _pay(conn, f"g{n}", f"PAYEE {n}", label="Shopping", day=n + 1)
    for n in range(10):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
            "VALUES (?, 's', '2026-06-20', 1, 'debit', 'Netflix subscription')", (f"n{n}",))
    conn.commit()
    held, answered, seen = threading.Event(), [], []

    def sort():
        job = get_connection(path)
        for n in range(10):
            job.execute(
                "INSERT INTO annotations (id, transaction_id, category, confidence, source) "
                "VALUES (?, ?, 'Entertainment', 0.9, 'rule')", (f"an{n}", f"n{n}"))
        held.set()
        time.sleep(0.5)  # the answers are now waiting for this write to end
        seen.append(len(answered))
        job.commit()
        job.close()

    def answer(client, tid):
        assert held.wait(10)
        response = client.post(f"/api/annotations/a_{tid}/confirm", json={"category": "Shopping"})
        answered.append(tid)
        assert response.status_code == 200, response.text
        return response.json()["change_id"]

    thread = threading.Thread(target=sort)
    thread.start()
    ids = _together(*[lambda client, t=f"g{n}": answer(client, t) for n in range(4)])
    thread.join(20)
    assert seen == [0], "an answer got through while the sort held the lock"
    assert all(isinstance(i, str) for i in ids), ids
    assert conn.execute("SELECT COUNT(*) FROM annotations").fetchone()[0] == 14
    # What the sort wrote is in no change: the recorder sees only its own connection.
    logged = conn.execute("SELECT DISTINCT transaction_id FROM change_log WHERE transaction_id IS NOT NULL")
    assert {r[0] for r in logged} == {f"g{n}" for n in range(4)}
    changes.undo(conn, ids[0])
    assert conn.execute("SELECT source FROM annotations WHERE transaction_id = 'g0'").fetchone()[0] == "llm"


# --- the protections ------------------------------------------------------------------------


def _source(conn, txn):
    return tuple(conn.execute(
        "SELECT category, source FROM annotations WHERE transaction_id = ?", (txn,)).fetchone())


def test_a_month_closed_while_others_are_decided_again_is_left_alone(client, conn, monkeypatch):
    from contextlib import contextmanager

    from finance_copilot.pipeline import annotate

    _three_and_one(conn)
    real = annotate.write_transaction

    @contextmanager
    def close_just_before(c):
        c.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-06', '{}')")
        c.commit()
        with real(c):
            yield

    monkeypatch.setattr(annotate, "write_transaction", close_just_before)
    body = _label(client, ["t0", "t1", "t2"], "Food & Dining").json()
    assert (body["reevaluated"], body["reevaluation_failed"]) == ([], False)
    assert _source(conn, "other") == ("Health", "llm")


def test_a_change_undone_before_its_follow_up_takes_nothing_more(client, conn, monkeypatch):
    from finance_copilot.actions.write_common import after_response

    _three_and_one(conn)
    later = []
    with after_response(later.append):
        out, change = changes.apply_now(
            conn, "set_category", {"transaction_ids": ["t0", "t1", "t2"], "values": {"category": "Food & Dining"}})
    conn.execute("UPDATE change_sets SET status = 'reverted' WHERE id = ?", (change,))
    conn.commit()
    monkeypatch.setattr("finance_copilot.api.routes.annotations._embed_in_background", lambda job: job(conn))
    later[0]()
    assert (out.reevaluated, out.reevaluation_failed) == ([], True)
    assert _source(conn, "other") == ("Health", "llm")


def test_undoing_apply_to_similar_decides_again_what_it_taught(client, conn):
    from finance_copilot.pipeline.annotate import rescore_review_queue

    # The donor's own label is a built-in rule's, so only the copies teach the payee.
    _named(conn, "donor", "CHAI WALA", label="Food & Dining", source="rule", confidence=0.95)
    for n in range(2):
        _named(conn, f"t{n}", "CHAI WALA", label="Shopping", day=n + 2)
    body = client.post("/api/annotations/a_donor/apply-to-similar", json={"transaction_ids": ["t0", "t1"]}).json()
    _pay(conn, "new", "CHAI WALA", day=20)
    rescore_review_queue(conn)
    assert _source(conn, "new") == ("Food & Dining", "learned_rule")
    undone = _undo(client, body["change_id"]).json()
    assert [r["transaction_id"] for r in undone["reevaluated"]] == ["new"]


def test_an_undo_into_a_closed_month_says_so_by_its_code(client, conn, monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-07-05")
    _pay(conn, "t", label="Shopping")
    token = _label(client, ["t"], "Health").json()["change_id"]
    assert client.post("/api/months/2026-06/close").status_code == 200
    resp = _undo(client, token)
    assert (resp.status_code, resp.json()["code"]) == (409, "month_closed")


@pytest.mark.parametrize("ids", [("gone", "t"), ("t", "gone")])
def test_pairing_with_a_transaction_that_is_gone_is_not_found(client, conn, ids):
    _pay(conn, "t")
    resp = client.post("/api/transfers/pair", json={"transaction_id": ids[0], "with_transaction_id": ids[1]})
    assert resp.status_code == 404


def test_a_new_label_for_a_transaction_that_is_gone_is_not_found(client, conn):
    resp = client.post("/api/annotations", json={"transaction_id": "gone", "category": "Health", "source": "manual"})
    assert resp.status_code == 404


def test_a_new_machine_label_is_embedded_and_teaches_nothing(client, conn):
    _pay(conn, "t")
    with patch(f"{LABELS}.embed_transaction") as embed, patch(f"{LABELS}.reevaluate_after_teaching") as teach:
        resp = client.post("/api/annotations", json={"transaction_id": "t", "category": "Health", "source": "llm"})
    assert resp.status_code == 201
    embed.assert_called_once()
    teach.assert_not_called()


@pytest.mark.parametrize("field", ["category", "confidence"])
def test_a_null_category_or_confidence_is_refused(client, conn, field):
    _pay(conn, "t", label="Shopping")
    resp = client.patch("/api/annotations/a_t", json={field: None})
    assert (resp.status_code, resp.json()["detail"]) == (422, f"{field} cannot be null")


def test_forgetting_a_payee_forgets_one_direction(client, conn):
    for direction in ("debit", "credit"):
        for n in range(3):
            _pay(conn, f"{direction}{n}", "SWIGGY", label="Food & Dining", source="manual", confidence=1.0, day=n + 1)
            conn.execute("UPDATE transactions SET debit_credit = ? WHERE id = ?", (direction, f"{direction}{n}"))
    conn.commit()
    client.delete("/api/annotations/learned-rules/SWIGGY?direction=credit")
    assert [r["direction"] for r in client.get("/api/annotations/learned-rules").json()] == ["debit"]


# --- a label gone during the follow-up ------------------------------------------------------


@pytest.mark.parametrize("how", ["create", "patch", "confirm"])
def test_a_label_that_disappears_during_the_follow_up_is_not_found(client, conn, how):
    from finance_copilot.actions.write_labels import CHANGED_ELSEWHERE

    _pay(conn, "t", label=None if how == "create" else "Shopping")

    def gone(c, _id):
        c.execute("DELETE FROM annotations")
        c.commit()

    with patch(f"{LABELS}.embed_transaction", side_effect=gone):
        if how == "create":
            resp = client.post("/api/annotations", json={"transaction_id": "t", "category": "Health", "source": "manual"})
        elif how == "patch":
            resp = client.patch("/api/annotations/a_t", json={"category": "Health"})
        else:
            resp = client.post("/api/annotations/a_t/confirm", json={"category": "Shopping"})
    assert (resp.status_code, resp.json()["detail"]) == (404, CHANGED_ELSEWHERE)


# --- what an agent may send -----------------------------------------------------------------


def test_apply_to_similar_finds_the_ids_of_a_donor_that_has_only_names(client, conn):
    _pay(conn, "donor", "DONOR", label="Food & Dining", source="manual", confidence=1.0)
    conn.execute("UPDATE annotations SET subcategory = 'Restaurants' WHERE transaction_id = 'donor'")
    _pay(conn, "near", "NEAR", label="Shopping", day=2)
    client.post("/api/annotations/a_donor/apply-to-similar", json={"transaction_ids": ["near"]})
    got = conn.execute(
        "SELECT c.name, s.name FROM annotations a JOIN categories c ON c.id = a.category_id "
        "JOIN categories s ON s.id = a.subcategory_id WHERE a.transaction_id = 'near'").fetchone()
    assert tuple(got) == ("Food & Dining", "Restaurants")


def test_a_manual_label_is_certain_unless_said_otherwise(conn):
    _pay(conn, "t")
    with patch(f"{LABELS}.embed_transaction"):
        changes.apply_now(conn, "set_category", {
            "transaction_ids": ["t"], "values": {"category": "Health"}, "how": "new"})
    assert conn.execute("SELECT confidence, source FROM annotations").fetchone()[:] == (1.0, "manual")


@pytest.mark.parametrize("source", ["pair", "agent"])
def test_a_source_no_route_sends_is_refused(conn, source):
    from finance_copilot.actions import ActionError

    _pay(conn, "t")
    with pytest.raises(ActionError) as refused:
        changes.apply_now(conn, "set_category", {
            "transaction_ids": ["t"], "values": {"category": "Health"}, "how": "new", "source": source})
    assert refused.value.code == "invalid_input"


# --- summaries ------------------------------------------------------------------------------


def _summary(client, response):
    assert response.status_code in (200, 201), response.text
    return _detail(client, response.json()["change_id"])["summary"]


def test_money_in_is_from_money_out_is_to_and_a_mix_is_neither(client, conn):
    for tid in ("in1", "in2", "out", "back"):
        _named(conn, tid, "ACME", label="Shopping")
    conn.execute("UPDATE transactions SET debit_credit = 'credit' WHERE id LIKE 'in%' OR id = 'back'")
    conn.commit()
    assert _summary(client, _label(client, ["in1", "in2"], "Health")) == "Put 2 transactions from ACME in Health"
    assert _summary(client, _label(client, ["out"], "Health")) == "Put a transaction to ACME in Health"
    assert _summary(client, _label(client, ["out", "back"], "Travel")) == "Put 2 transactions in Travel"


def test_a_transaction_with_nothing_to_call_it_is_one_transaction(client, conn):
    _named(conn, "t", "X", label="Shopping")
    conn.execute("UPDATE transactions SET raw_description = '', counterparty_key = NULL")
    conn.commit()
    assert _summary(client, _label(client, ["t"], "Health")) == "Put a transaction in Health"
    skipped = client.post("/api/annotations/review-queue/skip", json={"transaction_id": "t"})
    assert _summary(client, skipped) == "Set aside a transaction"


def test_a_changed_subcategory_is_named(client, conn):
    _named(conn, "t", "CHAI", label="Health", source="manual", confidence=1.0)
    _named(conn, "u", "CHAI TWO", label="Shopping", day=2)
    assert _summary(client, client.patch("/api/annotations/a_t", json={"subcategory": "Pharmacy"})) == \
        "Put a transaction to CHAI in Health › Pharmacy"
    assert _summary(client, _label(client, ["u"], "Health", subcategory="Pharmacy")) == \
        "Put a transaction to CHAI TWO in Health › Pharmacy"


def test_an_edit_that_only_changes_tags_says_it_tagged(client, conn):
    _named(conn, "t", "CHAI", label="Health", source="manual", confidence=1.0)
    assert _summary(client, _label(client, ["t"], "Health", tags=["a", "b"])) == "Tagged a transaction to CHAI: a, b"
    assert _summary(client, _label(client, ["t"], "Health", tags=[])) == "Removed the tags on a transaction to CHAI"
    both = client.patch("/api/annotations/a_t", json={"category": "Health", "tags": ["c"]})
    assert _summary(client, both) == "Tagged CHAI: c"


def test_a_long_number_in_a_summary_keeps_its_last_four(client, conn):
    _named(conn, "t", "X", label="Shopping")
    conn.execute("UPDATE transactions SET display_name = 'Rent to 000123456789 ref 12345678'")
    conn.commit()
    assert _summary(client, _label(client, ["t"], "Health")) == \
        'Put a transaction to "Rent to ··6789 ref 12345678" in Health'
