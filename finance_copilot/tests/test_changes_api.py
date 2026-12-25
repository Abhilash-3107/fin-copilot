"""Renaming and noting through the routes, and the Changes routes."""
from __future__ import annotations

import json

import pytest
from changes_helpers import edit, label, ledger, one, test_actions  # noqa: F401
from fastapi.testclient import TestClient


@pytest.fixture
def app_client(tmp_path, monkeypatch):
    from finance_copilot.api.deps import get_db
    from finance_copilot.config import settings
    from finance_copilot.main import app

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    conn = ledger(path)
    app.dependency_overrides[get_db] = lambda: conn
    yield TestClient(app), conn
    app.dependency_overrides.pop(get_db, None)
    conn.close()


def name(client, tid, value):
    return client.put(f"/api/transactions/{tid}/name", json={"name": value})


def test_rename_and_note_answer_as_before_with_the_change(app_client):
    client, conn = app_client
    body = name(client, "t1", "Lunch").json()
    assert body["payee"] == "Lunch" and body["display_name"] == "Lunch" and body["change_id"]
    body = client.put("/api/transactions/t1/note", json={"note": "team"}).json()
    assert body["note"] == "team" and body["change_id"]
    assert name(client, "t1", "Lunch").json()["change_id"] is None
    assert name(client, "nope", "x").status_code == 404
    assert name(client, "nope", "x").json()["detail"] == "Transaction not found"
    assert name(client, "t1", "x" * 500).status_code == 422
    assert client.put("/api/transactions/t1/note", json={"note": "x" * 5000}).status_code == 422


def test_the_list_the_detail_and_undo(app_client):
    client, conn = app_client
    first = name(client, "t1", "Lunch").json()["change_id"]
    second = client.put("/api/transactions/t2/note", json={"note": "rent \U0001F3E0"}).json()["change_id"]
    listed = client.get("/api/changes").json()
    assert [c["id"] for c in listed] == [second, first]
    assert listed[1]["summary"] == "Named SHOP ONE as Lunch"
    assert (listed[1]["status"], listed[1]["transactions"], listed[1]["can_undo"]) == ("applied", 1, True)
    assert listed[1]["undo_until"] > listed[1]["created_at"]
    assert [c["id"] for c in client.get("/api/changes", params={"before": second, "limit": 1}).json()] == [first]

    detail = client.get(f"/api/changes/{first}").json()
    assert detail["rows"] == [{
        "transaction_id": "t1", "date": "2026-10-05", "name": "Lunch", "amount": 100.1, "direction": "debit",
        "again": False, "together": [], "removed": False, "added": False, "facts": [{"fact": "Name", "kind": "words", "before": None, "after": "Lunch"}],
    }]
    assert detail["more"] == 0

    done = client.post(f"/api/changes/{first}/undo").json()
    assert (done["restored"], done["left"]) == (1, [])
    after = client.get(f"/api/changes/{first}").json()
    assert (after["status"], after["can_undo"]) == ("reverted", False)
    assert client.post(f"/api/changes/{first}/undo").status_code == 409
    assert client.post("/api/changes/nope/undo").status_code == 404
    assert client.get("/api/changes/nope").status_code == 404


def test_a_refused_undo_says_what_it_left(app_client):
    client, _ = app_client
    first = name(client, "t1", "Lunch").json()["change_id"]
    name(client, "t1", "Dinner")
    response = client.post(f"/api/changes/{first}/undo")
    assert response.status_code == 409
    assert response.json()["code"] == "conflict"
    assert [left["name"] for left in response.json()["left"]] == ["Dinner"]


def test_the_detail_shows_no_internals_and_no_account_number(app_client):
    client, conn = app_client
    from changes_helpers import STEPS, _Edit, sql

    from finance_copilot import changes
    from finance_copilot.actions import registry

    registry.action(name="test_edit", effect="write", summary="x")(_Edit)
    try:
        STEPS["x"] = sql(
            label("t1", "Shopping", source="llm", confidence=0.6),
            "UPDATE statements SET account_id = 'a2' WHERE id = 's1'",
            "UPDATE accounts SET name = 'Salary' WHERE id = 'a1'",
            "INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('l', 't2', 'u1', 'transfer')",
            "INSERT INTO transaction_groups (id, name) VALUES ('g', 'Goa')",
            "INSERT INTO transaction_group_members (group_id, transaction_id) VALUES ('g', 't3')",
        )
        change = changes.apply_now(conn, "test_edit", {"step": "x"})[1]
    finally:
        del registry._registry["test_edit"]
        STEPS.clear()
    text = json.dumps(client.get(f"/api/changes/{change}").json())
    for hidden in ("1111222233", "9999888877", "confidence", "llm", "account_ref", "category_id"):
        assert hidden not in text
    assert "Shopping" in text and "Goa" in text and "Salary" in text


def test_a_pending_change_is_decided_through_the_route(app_client):
    client, conn = app_client
    from finance_copilot import changes

    change = changes.propose(conn, "add_note", {"transaction_id": "t1", "note": "x"}, actor="chat")[1]
    own = {"Host": "localhost:8000", "Origin": "http://localhost:8000"}  # the app's own page
    response = client.post(f"/api/changes/{change}/decide", json={"approve": True}, headers=own)
    assert response.json() == {"id": change, "status": "applied"}
    assert one(conn, "SELECT user_note FROM transactions WHERE id = 't1'") == "x"
    assert client.post(f"/api/changes/{change}/decide", json={"approve": True}, headers=own).status_code == 409


# --- an answer in To sort, then an edit through the real routes ----------------------------
# The answer's write is the action's own, made as a change that shares no code with the route's.


def _guess(conn):
    conn.execute(*label("t1", "Shopping", source="llm", confidence=0.6))
    conn.commit()


def _stored(conn):
    return dict(conn.execute("SELECT category, source, confidence, tags, merchant FROM annotations").fetchone())


@pytest.mark.usefixtures("test_actions")
def test_a_confirmation_is_not_undone_after_the_person_corrected_it(app_client):
    """The two writes share no column: confirming sets who decided, correcting sets what."""
    from finance_copilot.actions.write_labels import _apply_confirmation
    from finance_copilot.db.queries.annotations import get_annotation

    client, conn = app_client
    _guess(conn)
    change = edit(conn, lambda c: _apply_confirmation(c, get_annotation(c, "ann-t1")))
    assert client.patch("/api/annotations/ann-t1", json={"category": "Food & Dining"}).status_code == 200

    refused = client.post(f"/api/changes/{change}/undo")
    assert refused.status_code == 409 and "edited since" in refused.json()["detail"]
    found = _stored(conn)
    assert (found["category"], found["source"], found["confidence"]) == ("Food & Dining", "manual", 1.0)


@pytest.mark.parametrize("later", [{"tags": ["trip"]}, {"merchant": "Acme"}])
@pytest.mark.usefixtures("test_actions")
def test_a_later_tag_or_merchant_edit_survives_undoing_the_category(app_client, later):
    from finance_copilot.actions.write_labels import _apply_correction
    from finance_copilot.db.queries.annotations import get_annotation

    client, conn = app_client
    _guess(conn)
    change = edit(conn, lambda c: _apply_correction(c, get_annotation(c, "ann-t1"), {"category": "Travel"}))
    assert client.patch("/api/annotations/ann-t1", json=later).status_code == 200

    answer = client.post(f"/api/changes/{change}/undo").json()
    assert answer["left"] == []
    found = _stored(conn)
    assert (found["category"], found["source"]) == ("Shopping", "llm")
    assert ("trip" in found["tags"]) if "tags" in later else (found["merchant"] == "Acme")


def test_undoing_a_delete_says_what_the_put_back_left_out(app_client):
    client, conn = app_client
    statement = conn.execute("SELECT id FROM statements").fetchone()[0]
    rows = conn.execute("SELECT COUNT(*) FROM transactions WHERE statement_id = ?", (statement,)).fetchone()[0]
    change = client.delete(f"/api/statements/{statement}").json()["change_id"]
    done = client.post(f"/api/changes/{change}/undo")
    assert done.status_code == 200, done.text
    body = done.json()
    assert (body["restored"], body["already_there"], body["groups_missing"]) == (rows, 0, 0)
    assert "statement_id" not in body and "was_waiting_to_sort" not in body


def test_undoing_a_label_says_what_was_decided_again(app_client):
    client, conn = app_client
    change = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": ["t1"], "label": {"category": "Travel"}}).json()["change_id"]
    body = client.post(f"/api/changes/{change}/undo").json()
    assert (body["reevaluated"], body["reevaluation_failed"]) == ([], False)


def test_there_is_one_undo_and_no_second_name_for_it(app_client):
    client, _ = app_client
    body = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": ["t1"], "label": {"category": "Travel"}}).json()
    assert body["change_id"] and "undo_token" not in body
    skipped = client.post("/api/annotations/review-queue/skip", json={"transaction_id": "t2"}).json()
    assert skipped["change_id"] and "undo_token" not in skipped
    gone = client.post("/api/annotations/review-queue/undo", json={"token": body["change_id"]})
    assert gone.status_code in (404, 405)
