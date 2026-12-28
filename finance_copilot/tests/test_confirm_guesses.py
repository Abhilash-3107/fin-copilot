"""Confirming many best guesses in one answer (POST /api/annotations/confirm-guesses):
each keeps its own label, it is all or none, the confirmed rows end as they would one at
a time, and one undo puts everything back. bulk-label's undo is held to the same exactness."""
from __future__ import annotations

import json
import sqlite3
from itertools import permutations
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from test_review_undo import _pay, _state, _undo, _vec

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
    with patch("finance_copilot.actions.write_labels.embed_transaction", return_value=False), \
            patch("finance_copilot.actions.write_labels.embed_transactions"):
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
    assert resp.json()["updated"] == 4 and resp.json()["change_id"]
    got = {r["transaction_id"]: dict(r) for r in conn.execute("SELECT * FROM annotations")}
    assert {(k, v["category"], v["subcategory"], v["source"], v["confidence"]) for k, v in got.items()} == {
        ("t0", "Food & Dining", None, "manual", 1.0), ("t1", "Food & Dining", None, "manual", 1.0),
        ("t2", "Transport", "Cab & Auto", "manual", 1.0), ("t3", "Shopping", None, "manual", 1.0)}
    assert got["t0"]["tags"] == '["work"]' and got["t2"]["original_source"] == "rule"
    assert conn.execute("SELECT COUNT(*) FROM transactions WHERE review_snoozed_at IS NOT NULL").fetchone()[0] == 0
    assert sum(r[2] for r in _state(conn)["feedback"]) == 4

    assert _undo(client, resp.json()["change_id"]).status_code == 200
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
    assert conn.execute("SELECT COUNT(*) FROM change_sets").fetchone()[0] == 0


def test_a_payment_that_is_gone_is_named_as_changed(client, conn):
    items = guesses(conn)
    resp = confirm(client, *items, item("nope", "Shopping"))
    assert resp.status_code == 409 and resp.json()["changed"] == ["nope"]
    assert confirm(client).status_code == 422


def test_a_closed_month_is_refused_as_elsewhere(client, conn, monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-07-05")
    items = guesses(conn)
    token = confirm(client, items[0]).json()["change_id"]
    assert client.post("/api/months/2026-06/close").status_code == 200
    before = _state(conn)
    resp = confirm(client, *items[1:])
    assert resp.status_code == 409 and resp.json()["code"] == "month_closed"
    assert _undo(client, token).status_code == 409
    assert _state(conn) == before and month_state(conn, "2026-06")["state"] == "closed"


def _labels(conn):
    return [tuple(r) for r in conn.execute(
        "SELECT transaction_id, category, subcategory, source, confidence FROM annotations ORDER BY transaction_id")]


def test_it_does_what_confirming_one_at_a_time_does(client, conn):
    """Confirming teaches the payee, so a fourth guess of another category is decided
    again, whichever way the three were confirmed. One at a time, the first answer has
    already settled the other two, which only their record of what was confirmed shows."""
    def build(c):
        for n in range(3):
            _pay(c, f"t{n}", "CHAI WALA", "Food & Dining", day=n + 1)
        _pay(c, "t9", "CHAI WALA", "Shopping", day=9)

    build(conn)
    together = confirm(client, *[item(f"t{n}", "Food & Dining") for n in range(3)])
    assert together.status_code == 200 and [c["transaction_id"] for c in together.json()["reevaluated"]] == ["t9"]
    after_together = _labels(conn)
    assert _undo(client, together.json()["change_id"]).status_code == 200
    assert conn.execute("SELECT category, source FROM annotations WHERE transaction_id = 't9'").fetchone()[0] == "Shopping"
    for n in range(3):
        assert client.post(f"/api/annotations/a_t{n}/confirm", json={"category": "Food & Dining"}).status_code == 200
    assert _labels(conn) == after_together


@pytest.mark.parametrize("category", ["Food & Dining", "Travel"])
def test_bulk_label_undo_restores_guesses_exactly(client, conn, category):
    guesses(conn)
    conn.execute("UPDATE transactions SET review_snoozed_at = '2026-06-21 10:00:00' WHERE id = 't0'")
    conn.commit()
    before = _state(conn)
    resp = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": ["t0", "t1", "t2", "t3"], "label": {"category": category}})
    assert resp.status_code == 200
    assert _undo(client, resp.json()["change_id"]).status_code == 200
    assert _state(conn) == before


# ---------------------------------------------------------------------------
# A failure after the confirmations are written
# ---------------------------------------------------------------------------


def one_answer(client, conn, how):
    """The three routes that answer and then decide again, answering the same guesses."""
    if how == "together":
        return confirm(client, *[item(f"t{n}", "Food & Dining") for n in range(3)])
    if how == "bulk":
        return client.post("/api/annotations/bulk-label", json={
            "transaction_ids": ["t0", "t1", "t2"], "label": {"category": "Food & Dining"}})
    return client.post("/api/annotations/a_t0/confirm", json={"category": "Food & Dining"})


def three_guesses(conn):
    for n in range(3):
        _pay(conn, f"t{n}", "CHAI WALA", "Food & Dining", day=n + 1)


@pytest.mark.parametrize("how", ["together", "bulk", "one"])
@pytest.mark.parametrize("fails", ["embed_transactions", "embed_transaction", "reevaluate_after_teaching"])
def test_a_failure_after_the_answer_still_hands_over_its_undo(client, conn, how, fails):
    if fails == ("embed_transaction" if how != "one" else "embed_transactions"):
        pytest.skip("not called by this route")
    three_guesses(conn)
    before = _state(conn)
    with patch(f"finance_copilot.actions.write_labels.{fails}",
               side_effect=sqlite3.OperationalError("database is locked")):
        resp = one_answer(client, conn, how)
    assert resp.status_code == 200, resp.text
    assert resp.json()["reevaluation_failed"] is True and resp.json()["reevaluated"] == []
    assert _undo(client, resp.json()["change_id"]).status_code == 200
    assert _state(conn) == before


@pytest.mark.parametrize("how", ["together", "bulk", "one"])
def test_an_answer_whose_undo_cannot_be_recorded_writes_nothing(client, conn, how):
    three_guesses(conn)
    before = _state(conn)
    with patch("finance_copilot.changes.store.add_rows",
               side_effect=sqlite3.OperationalError("database is locked")), pytest.raises(sqlite3.OperationalError):
        one_answer(client, conn, how)
    conn.rollback()
    assert _state(conn) == before


def on_disk(tmp_path):
    from finance_copilot.api.deps import get_db as api_get_db
    from finance_copilot.main import app

    path = str(tmp_path / "confirm.db")
    c = get_connection(path)
    init_db(c)
    c.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s', 't', '1', '2026-06')")
    c.commit()
    c.execute("PRAGMA busy_timeout=50")
    app.dependency_overrides[api_get_db] = lambda: c
    return c, sqlite3.connect(path, timeout=0, check_same_thread=False)


def test_another_connection_holding_the_write_lock_afterwards(client, tmp_path):
    conn, other = on_disk(tmp_path)
    three_guesses(conn)
    _pay(conn, "t9", "CHAI WALA", "Shopping", day=9)
    before = _state(conn)
    from finance_copilot.actions import write_labels

    real = write_labels.reevaluation_candidates

    def lock(c, ids):
        if not other.in_transaction:
            other.execute("BEGIN IMMEDIATE")
        return real(c, ids)

    with patch.object(write_labels, "reevaluation_candidates", lock):
        resp = confirm(client, *[item(f"t{n}", "Food & Dining") for n in range(3)])
    other.rollback()
    assert resp.status_code == 200, resp.text
    assert resp.json()["reevaluation_failed"] is True
    assert _undo(client, resp.json()["change_id"]).status_code == 200
    assert _state(conn) == before


def test_no_other_connection_can_write_between_the_check_and_the_confirmations(client, tmp_path):
    conn, other = on_disk(tmp_path)
    three_guesses(conn)
    from finance_copilot.actions import write_labels

    real = write_labels._changed_guesses
    attempts = []

    def probe(c, items):
        try:
            other.execute("UPDATE annotations SET category = 'Travel' WHERE transaction_id = 't0'")
            other.commit()
            attempts.append("slipped in")
        except sqlite3.OperationalError:
            attempts.append("blocked")
        return real(c, items)

    with patch.object(write_labels, "_changed_guesses", probe):
        assert confirm(client, item("t0", "Food & Dining")).status_code == 200
    assert attempts == ["blocked"]


def test_confirmed_payments_are_embedded_so_each_ones_neighbours_are_searched(client, conn):
    """Two payees answered at once: each has a neighbour under another name, found only
    by its own vector, which exists only once the answer has embedded it."""
    from finance_copilot.config import current_embedding_model
    from finance_copilot.db.queries.embeddings import ensure_vec_dimension, upsert_embedding

    ensure_vec_dimension(conn)

    def vec(axis):
        v = [0.0] * len(_vec(0.0))
        v[axis] = 1.0
        return v

    axes = {"a": 0, "a_near": 0, "b": 1, "b_near": 1}
    for name, payee, label, day in (("a", "BEAN THERE", "Food & Dining", 1), ("b", "METRO", "Transport", 2),
                                    ("a_near", "BEAN THERE BLR", "Miscellaneous", 3),
                                    ("b_near", "METRO BLR", "Miscellaneous", 4)):
        _pay(conn, name, payee, label, day=day, confidence=0.17)
    for name in ("a_near", "b_near"):
        upsert_embedding(conn, name, vec(axes[name]), current_embedding_model(), "h")
    conn.commit()

    def embed(c, ids):
        for tid in ids:
            upsert_embedding(c, tid, vec(axes[tid]), current_embedding_model(), "h")
        c.commit()

    before = _state(conn)
    with patch("finance_copilot.actions.write_labels.embed_transactions", side_effect=embed):
        resp = confirm(client, item("a", "Food & Dining"), item("b", "Transport"))
    assert sorted(r["transaction_id"] for r in resp.json()["reevaluated"]) == ["a_near", "b_near"]
    assert _undo(client, resp.json()["change_id"]).status_code == 200
    assert _state(conn) == before


# ---------------------------------------------------------------------------
# Undo takes back what the undone answer taught, too
# ---------------------------------------------------------------------------


def source_of(conn, txn):
    return dict(conn.execute(
        "SELECT category, source, confidence FROM annotations WHERE transaction_id = ?", (txn,)).fetchone())


def test_a_label_the_wrong_rule_made_since_is_decided_again(client, conn):
    from finance_copilot.pipeline.annotate import rescore_review_queue

    three_guesses(conn)
    answer = one_answer(client, conn, "together").json()
    # A new payment, sorted by the rule the three wrong confirmations taught.
    _pay(conn, "new", "CHAI WALA", day=20)
    rescore_review_queue(conn)
    assert source_of(conn, "new")["source"] == "learned_rule" and source_of(conn, "new")["confidence"] >= 0.85
    resp = _undo(client, answer["change_id"])
    assert resp.status_code == 200 and [r["transaction_id"] for r in resp.json()["reevaluated"]] == ["new"]
    assert resp.json()["reevaluation_failed"] is False
    assert source_of(conn, "new")["confidence"] < 0.85


def later(conn, txn, category, source, *, payee="CHAI WALA", day=20, at="+1 second"):
    _pay(conn, txn, payee, category, day=day, source=source, confidence=0.95)
    conn.execute("UPDATE annotations SET annotated_at = datetime('now', ?) WHERE transaction_id = ?", (at, txn))
    conn.commit()


def rested_on(conn, txn, donor, category, *, below_floor=False):
    """The evidence a retrieval label stores (annotations.reasoning)."""
    neighbour = {"transaction_id": donor, "category": category, "distance": 0.0, "similarity": 1.0,
                 "below_floor": below_floor}
    conn.execute("UPDATE annotations SET reasoning = ? WHERE transaction_id = ?",
                 (json.dumps({"stage": "rag_prompted", "neighbours": [neighbour]}), txn))
    conn.commit()


def test_an_undo_leaves_what_the_answer_did_not_teach(client, conn):
    three_guesses(conn)
    later(conn, "older", "Food & Dining", "learned_rule", day=10, at="-1 day")
    token = one_answer(client, conn, "together").json()["change_id"]
    later(conn, "taught", "Food & Dining", "rag_prompted")
    rested_on(conn, "taught", "t0", "Food & Dining")
    later(conn, "mine", "Food & Dining", "manual", payee="ONE I ANSWERED", day=21)
    later(conn, "policy", "Food & Dining", "policy", day=22)
    later(conn, "other_category", "Travel", "learned_rule", day=23)
    later(conn, "other_payee", "Food & Dining", "learned_rule", payee="SOMEONE", day=24)
    conn.execute("INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('m', 't', '1', '2026-05')")
    later(conn, "closed", "Food & Dining", "learned_rule", day=25)
    conn.execute("UPDATE transactions SET statement_id = 'm', txn_date = '2026-05-05' WHERE id = 'closed'")
    conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-05', '{}')")
    conn.commit()
    kept = ["older", "mine", "policy", "other_category", "other_payee", "closed"]
    before = {t: source_of(conn, t) for t in kept}
    resp = _undo(client, token)
    assert [r["transaction_id"] for r in resp.json()["reevaluated"]] == ["taught"]
    assert source_of(conn, "taught")["confidence"] < 0.85
    assert {t: source_of(conn, t) for t in kept} == before


def test_a_label_the_persons_other_answers_still_support_stays(client, conn):
    for n in range(3):
        _pay(conn, f"own{n}", "CHAI WALA", "Food & Dining", day=n + 5, source="manual", confidence=1.0)
    three_guesses(conn)
    token = one_answer(client, conn, "together").json()["change_id"]
    later(conn, "new", "Food & Dining", "learned_rule")
    conn.execute("UPDATE annotations SET merchant = 'As it was' WHERE transaction_id = 'new'")
    conn.commit()
    assert _undo(client, token).json()["reevaluated"] == []
    assert source_of(conn, "new")["confidence"] >= 0.85


def test_a_failure_after_an_undo_says_so(client, conn):
    items = guesses(conn)
    before = _state(conn)
    token = confirm(client, *items).json()["change_id"]
    with patch("finance_copilot.actions.write_labels.reevaluate_after_undo",
               side_effect=sqlite3.OperationalError("database is locked")):
        resp = _undo(client, token)
    assert resp.status_code == 200 and resp.json()["reevaluation_failed"] is True
    assert _state(conn) == before


def test_an_undo_names_what_it_left(client, conn):
    items = guesses(conn)
    token = confirm(client, *items).json()["change_id"]
    conn.execute("UPDATE annotations SET category = 'Travel' WHERE transaction_id = 't2'")
    conn.commit()
    resp = _undo(client, token)
    assert resp.status_code == 200, resp.text
    assert [i["transaction_id"] for i in resp.json()["left"]] == ["t2"]
    assert sorted(resp.json()["transactions"]) == ["t0", "t1", "t3"]
    assert source_of(conn, "t2")["category"] == "Travel" and source_of(conn, "t0")["source"] == "llm"
    assert _undo(client, "nope").json() == {"detail": "There is no such change.", "code": "not_found"}


def test_a_payment_linked_to_a_closed_month_can_be_confirmed_but_not_relabelled(client, conn, monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-07-05")
    items = guesses(conn)
    _pay(conn, "may", "OLD SHOP", "Shopping", source="manual", confidence=1.0)
    conn.execute("UPDATE transactions SET txn_date = '2026-05-30' WHERE id = 'may'")
    conn.execute("INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('l', 'may', 't0', 'refund')")
    conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-05', '{}')")
    conn.commit()
    relabel = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": ["t0"], "label": {"category": "Travel"}})
    assert relabel.status_code == 409
    assert confirm(client, items[0]).status_code == 200


# ---------------------------------------------------------------------------
# An undo decides again only what rested on the undone answer
# ---------------------------------------------------------------------------


def test_a_label_with_no_recorded_evidence_is_left_alone(client, conn):
    """Nothing shows these labels rested on the confirmation: no rule made them."""
    _pay(conn, "t0", "CHAI WALA", "Food & Dining")
    token = confirm(client, item("t0", "Food & Dining")).json()["change_id"]
    later(conn, "prompted", "Food & Dining", "rag_prompted")
    later(conn, "direct", "Food & Dining", "rag_direct", day=21)
    later(conn, "plain", "Food & Dining", "llm", day=22)
    before = {t: source_of(conn, t) for t in ("prompted", "direct", "plain")}
    assert _undo(client, token).json()["reevaluated"] == []
    assert {t: source_of(conn, t) for t in before} == before


def test_a_rules_label_in_the_other_direction_is_left_alone(client, conn):
    three_guesses(conn)
    token = one_answer(client, conn, "together").json()["change_id"]
    later(conn, "credit", "Food & Dining", "learned_rule")
    conn.execute("UPDATE transactions SET debit_credit = 'credit' WHERE id = 'credit'")
    conn.commit()
    assert _undo(client, token).json()["reevaluated"] == []


@pytest.mark.parametrize(("donor", "category", "below_floor", "decided"), [
    ("t0", "Food & Dining", False, True),
    ("t0", "Food & Dining", True, False),     # listed, but too far to count as evidence
    ("t0", "Travel", False, False),           # it spoke for another category
    ("elsewhere", "Food & Dining", False, False),
])
def test_a_retrieval_label_is_decided_again_when_an_undone_payment_supported_it(
    client, conn, donor, category, below_floor, decided
):
    _pay(conn, "t0", "CHAI WALA", "Food & Dining")
    token = confirm(client, item("t0", "Food & Dining")).json()["change_id"]
    later(conn, "other", "Food & Dining", "rag_prompted", payee="ANOTHER NAME")
    rested_on(conn, "other", donor, category, below_floor=below_floor)
    changed = [r["transaction_id"] for r in _undo(client, token).json()["reevaluated"]]
    assert changed == (["other"] if decided else [])


def test_a_neighbour_labelled_from_the_answer_is_decided_again(client, conn):
    """Another payee, sorted by retrieval from the confirmed payment alone. The
    evidence is stored without developer mode."""
    from finance_copilot.config import current_embedding_model
    from finance_copilot.db.queries.app_settings import get_dev_mode
    from finance_copilot.db.queries.embeddings import ensure_vec_dimension, upsert_embedding
    from finance_copilot.pipeline.annotate import rescore_review_queue

    assert not get_dev_mode(conn)
    ensure_vec_dimension(conn)
    _pay(conn, "a", "BEAN THERE A", "Food & Dining")
    upsert_embedding(conn, "a", _vec(0.0), current_embedding_model(), "h")
    token = confirm(client, item("a", "Food & Dining")).json()["change_id"]
    _pay(conn, "b", "BEAN THERE B", day=20)
    upsert_embedding(conn, "b", _vec(0.0), current_embedding_model(), "h")
    conn.commit()
    rescore_review_queue(conn)
    assert source_of(conn, "b")["source"] == "rag_direct" and source_of(conn, "b")["confidence"] >= 0.85
    assert [r["transaction_id"] for r in _undo(client, token).json()["reevaluated"]] == ["b"]
    assert source_of(conn, "b")["confidence"] < 0.85


# ---------------------------------------------------------------------------
# Answers that decided the same payments can be undone in any order
# ---------------------------------------------------------------------------


def overlapping(client, conn, answers):
    """A guess `r` of one payee, then `answers` in turn, each confirming new guesses of
    that payee: [(ids, category)]. Returns every payment as it arrived and the tokens."""
    from finance_copilot.config import current_embedding_model
    from finance_copilot.db.queries.embeddings import ensure_vec_dimension, upsert_embedding

    arrived, tokens = {}, []

    def arrive(txn, category, day):
        _pay(conn, txn, "CHAI WALA", category, day=day)
        # Long before the answers, so an undo that loses when it was sorted shows.
        conn.execute("UPDATE annotations SET annotated_at = '2026-06-30 10:00:00' WHERE transaction_id = ?", (txn,))
        arrived[txn] = dict(conn.execute("SELECT * FROM annotations WHERE transaction_id = ?", (txn,)).fetchone())

    arrive("r", "Travel", 28)
    # With a vector, `r` can also be dropped back into Check when its rule stops holding.
    ensure_vec_dimension(conn)
    upsert_embedding(conn, "r", _vec(0.0), current_embedding_model(), "h")
    conn.commit()
    for ids, category in answers:
        for txn in ids:
            arrive(txn, category, len(arrived))
        tokens.append(confirm(client, *[item(t, category) for t in ids]).json()["change_id"])
    return arrived, tokens


def undo_all(client, conn, arrived, tokens, order):
    for n in order:
        resp = _undo(client, tokens[n])
        assert resp.status_code == 200, (order, n, resp.text)
    end = _state(conn)
    assert {r["transaction_id"]: r for r in end["annotations"]} == arrived, order
    assert [s for _, s in end["snoozes"]] == [None] * len(arrived) and end["feedback"] == [], order


TWO = [(["t0", "t1"], "Shopping"), (["t2", "t3"], "Shopping")]
THREE = [(["t0"], "Shopping"), (["t1", "t2"], "Shopping"), (["t3", "t4"], "Shopping")]
# The second answer contradicts the rule the first taught, so it decides `r` again.
AGAINST = [(["t0", "t1", "t2"], "Shopping"), (["h0", "h1", "h2"], "Health")]
THEN_BACK = [*AGAINST, (["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"], "Shopping")]


@pytest.mark.parametrize(("answers", "order"), [
    (answers, order) for answers in (TWO, THREE, AGAINST, THEN_BACK) for order in permutations(range(len(answers)))
])
def test_overlapping_answers_undo_in_any_order(client, conn, answers, order):
    arrived, tokens = overlapping(client, conn, answers)
    undo_all(client, conn, arrived, tokens, order)


@pytest.mark.parametrize("answers", [TWO, AGAINST])
def test_a_payment_the_person_answered_stays_through_an_overlapping_undo(client, conn, answers):
    _arrived, tokens = overlapping(client, conn, answers)
    conn.execute("UPDATE annotations SET category = 'Travel', source = 'manual' WHERE transaction_id = 'r'")
    conn.commit()
    resp = _undo(client, tokens[0])  # one answer was enough to decide `r`
    assert resp.status_code == 200, resp.text
    assert [i["transaction_id"] for i in resp.json()["left"]] == ["r"]
    assert (source_of(conn, "r")["category"], source_of(conn, "r")["source"]) == ("Travel", "manual")


def test_a_retrieval_label_made_before_the_answer_did_not_rest_on_it(client, conn):
    _pay(conn, "t0", "CHAI WALA", "Food & Dining")
    later(conn, "older", "Food & Dining", "rag_prompted", payee="ANOTHER NAME", at="-1 day")
    rested_on(conn, "older", "t0", "Food & Dining")
    token = confirm(client, item("t0", "Food & Dining")).json()["change_id"]
    assert _undo(client, token).json()["reevaluated"] == []


def test_an_earlier_undo_does_not_step_over_a_later_answer_about_the_same_payment(client, conn):
    arrived, tokens = overlapping(client, conn, [(["t0", "t1", "t2"], "Shopping")])
    later_answer = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": ["r"], "label": {"category": "Travel"}}).json()["change_id"]
    resp = _undo(client, tokens[0])
    assert resp.status_code == 200 and [i["transaction_id"] for i in resp.json()["left"]] == ["r"]
    assert (source_of(conn, "r")["category"], source_of(conn, "r")["source"]) == ("Travel", "manual")
    assert _undo(client, later_answer).status_code == 200
    assert {r["transaction_id"]: r for r in _state(conn)["annotations"] if r["transaction_id"] != "r"} == {
        t: row for t, row in arrived.items() if t != "r"}


def test_a_later_answer_undone_first_lets_the_earlier_one_go_back_whole(client, conn):
    arrived, tokens = overlapping(client, conn, [(["t0", "t1", "t2"], "Shopping")])
    later_answer = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": ["r"], "label": {"category": "Travel"}}).json()["change_id"]
    undo_all(client, conn, arrived, [*tokens, later_answer], (1, 0))


def test_both_undone_the_earlier_first_ends_where_it_started(client, conn):
    arrived, tokens = overlapping(client, conn, [(["t0", "t1", "t2"], "Shopping")])
    later_answer = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": ["r"], "label": {"category": "Travel"}}).json()["change_id"]
    undo_all(client, conn, arrived, [*tokens, later_answer], (0, 1))
