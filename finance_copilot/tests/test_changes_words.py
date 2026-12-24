"""What the list of changes and its rows say."""
from __future__ import annotations

import json

from changes_helpers import edit, followed, label, sql, test_actions  # noqa: F401
from test_changes_api import app_client, name  # noqa: F401

from finance_copilot import changes


def test_long_numbers_are_masked_in_names_and_in_what_changed(app_client):  # noqa: F811
    client, conn = app_client
    conn.execute("UPDATE transactions SET raw_description = 'UPI 123456789012' WHERE id = 't1'")
    conn.commit()
    change = client.put("/api/transactions/t1/note", json={"note": "acct 999988887777"}).json()["change_id"]
    detail = client.get(f"/api/changes/{change}").json()
    text = json.dumps(detail, ensure_ascii=False)
    assert "123456789012" not in text and "999988887777" not in text
    assert "··9012" in detail["rows"][0]["name"]
    assert detail["rows"][0]["facts"][0]["after"] == "acct ··7777"

    client.put("/api/transactions/t1/note", json={"note": "other"})
    refused = client.post(f"/api/changes/{change}/undo")
    assert refused.status_code == 409 and "123456789012" not in refused.text


def test_the_person_s_rows_come_first_and_the_others_are_counted(app_client, test_actions):  # noqa: F811
    client, conn = app_client
    others = edit(conn, sql(label("t1", "Shopping"), label("t2", "Shopping")))
    followed(conn, others)
    mine = edit(conn, sql(label("t3", "Travel", source="manual")))
    conn.execute("UPDATE change_log SET change_set_id = ? WHERE change_set_id = ?", (mine, others))
    conn.commit()
    detail = client.get(f"/api/changes/{mine}").json()
    assert [(r["transaction_id"], r["again"]) for r in detail["rows"]] == [("t3", False), ("t1", True), ("t2", True)]
    listed = {c["id"]: c for c in client.get("/api/changes").json()}
    assert listed[mine]["again_others"] == 2 and detail["again_others"] == 2
    plain = name(client, "t3", "Lunch").json()["change_id"]
    assert {c["id"]: c for c in client.get("/api/changes").json()}[plain]["again_others"] == 0


def test_a_partial_undo_is_still_told_after_a_reload(app_client, test_actions):  # noqa: F811
    client, conn = app_client
    both = edit(conn, sql("UPDATE transactions SET user_note = 'n' WHERE id IN ('t1', 't2')"))
    client.put("/api/transactions/t1/note", json={"note": "mine"})
    done = client.post(f"/api/changes/{both}/undo").json()
    assert [item["why"] for item in done["left"]] == ["edited since"]
    listed = {c["id"]: c for c in client.get("/api/changes").json()}
    assert listed[both]["left"] == done["left"]
    assert client.get(f"/api/changes/{both}").json()["left"] == done["left"]
    assert all(c["left"] == [] for i, c in listed.items() if i != both)


def test_a_new_rule_does_not_say_it_is_on(app_client):  # noqa: F811
    client, _ = app_client
    change = client.post("/api/rules", json={"pattern": "gym", "category": "Health"}).json()["change_id"]
    facts = [f["fact"] for r in client.get(f"/api/changes/{change}").json()["rows"] for f in r["facts"]]
    assert "Pattern" in facts and "On" not in facts


def test_a_conflict_with_a_later_change_says_so():
    from finance_copilot.changes import restore

    assert restore._CONFLICT == "it conflicts with a later change"


def test_one_transaction_is_a_transaction(app_client):  # noqa: F811
    client, conn = app_client
    body = client.post("/api/annotations/bulk-label", json={"transaction_ids": ["t1"], "label": {"category": "Health"}}).json()
    assert changes.get_change(conn, body["change_id"])["summary"] == "Put a transaction to SHOP ONE in Health"
    body = client.post("/api/annotations/bulk-label", json={"transaction_ids": ["u2"], "label": {"category": "Health"}}).json()
    assert changes.get_change(conn, body["change_id"])["summary"] == "Put a transaction from PAID BACK in Health"
