"""What a closed month refuses, through the real endpoints (R6 part A).

A closed month freezes its figures: which payments exist, their amount, date and
direction, their category and source, and the pairs and links that net them. Names, notes
and tags stay editable. A refused write answers 409 and changes nothing; bulk and
background writers leave closed months out instead of failing on the lock."""
from __future__ import annotations

import sqlite3
import tempfile
from datetime import date
from pathlib import Path
from unittest.mock import patch

import pytest
import ulid
from fastapi.testclient import TestClient
from test_insights_accounts import add_account, add_statement, seed

from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.db.queries.months import close_month
from finance_copilot.db.queries.transfers import link_pair
from finance_copilot.models.transaction import Transaction
from finance_copilot.parsers.base import StatementParser
from finance_copilot.pipeline.ingest import ingest_pdf

CLOSED_PAYMENT = "That transaction is in a closed month. Reopen the month to change it."


@pytest.fixture(autouse=True)
def today(monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-12-05")


@pytest.fixture
def ledger():
    """A temp ledger the app opens by itself: October closed, November open.

    October: Kotak and SBI statements in full, a salary, a swiggy payment the user sorted,
    a shopping payment a model sorted with confidence 0.9, and a 5,000 transfer paired
    between the accounts. November: one unsorted payment and one swiggy payment."""
    conn = get_connection()
    init_db(conn)
    kotak = add_account(conn, "a", name="Kotak")
    sbi = add_account(conn, "b", "sbi", name="SBI")
    conn.execute("DELETE FROM statements")
    for sid, acct, start, end in (
        ("k10", kotak, "2026-10-01", "2026-10-31"), ("s10", sbi, "2026-10-01", "2026-10-31"),
        ("k11", kotak, "2026-11-01", "2026-11-30"), ("s11", sbi, "2026-11-01", "2026-11-30"),
    ):
        add_statement(conn, sid, acct, start, end, start, end)
        conn.execute("UPDATE statements SET balance_checked = 2, balance_consistent = 2 WHERE id = ?", (sid,))
    ids = {
        "salary": seed(conn, "k10", "2026-10-02", 40000, "credit", category="Income", counterparty="acme"),
        "swiggy": seed(conn, "k10", "2026-10-10", 450, "debit", category="Food & Dining", counterparty="swiggy",
                       merchant="Swiggy"),
        "guess": seed(conn, "k10", "2026-10-20", 900, "debit", category="Shopping", counterparty="amazon",
                      source="llm"),
        "out": seed(conn, "k10", "2026-10-28", 5000, "debit"),
        "in": seed(conn, "s10", "2026-10-28", 5000, "credit"),
        # two October payments pairing would take for a transfer (self word, same amount, other account)
        "o_out": seed(conn, "k10", "2026-10-15", 640, "debit", category="Shopping", source="llm"),
        "o_in": seed(conn, "s10", "2026-10-16", 640, "credit", category="Shopping", source="llm"),
        "nov_swiggy": seed(conn, "k11", "2026-11-04", 300, "debit", counterparty="swiggy"),
        "nov_open": seed(conn, "k11", "2026-11-09", 80, "debit"),
        "nov_guess": seed(conn, "k11", "2026-11-12", 700, "debit", category="Shopping", counterparty="amazon",
                          source="llm"),
    }
    for key in ("swiggy", "nov_swiggy"):
        conn.execute("UPDATE transactions SET raw_description = 'UPI/SWIGGY/412/UPI' WHERE id = ?", (ids[key],))
    conn.execute(
        "UPDATE transactions SET raw_description = 'IMPS/TRANSFER/OWN ACCOUNT SELF' WHERE id IN (?, ?)",
        (ids["o_out"], ids["o_in"]),
    )
    for key in ("guess", "nov_guess"):
        conn.execute("UPDATE transactions SET raw_description = 'UPI/AMAZON/9/UPI' WHERE id = ?", (ids[key],))
    food = conn.execute("SELECT id FROM categories WHERE name = 'Food & Dining' AND parent_id IS NULL").fetchone()[0]
    sub = conn.execute("SELECT id, name FROM categories WHERE parent_id = ? ORDER BY name LIMIT 1", (food,)).fetchone()
    conn.execute(
        "UPDATE annotations SET category_id = ?, subcategory_id = ?, subcategory = ? WHERE transaction_id = ?",
        (food, sub["id"], sub["name"], ids["swiggy"]),
    )
    link_pair(conn, ids["out"], ids["in"])
    # the paired annotations are written by link_pair; the 'in' side needs an account-less statement check
    conn.commit()
    state = close_month(conn, "2026-10")
    assert state["state"] == "closed", state["checklist"]
    ann = {k: conn.execute("SELECT id FROM annotations WHERE transaction_id = ?", (v,)).fetchone() for k, v in ids.items()}
    yield conn, ids, {k: (r[0] if r else None) for k, r in ann.items()}
    conn.close()


@pytest.fixture
def client():
    from finance_copilot.main import app

    with patch("finance_copilot.api.routes.annotations._embed_in_background"), \
            patch("finance_copilot.api.routes.annotations.embed_transaction", return_value=False), \
            patch("finance_copilot.api.routes.annotations.embed_transactions"):
        yield TestClient(app, raise_server_exceptions=True)


def snapshot(conn):
    """Everything a closed month protects, as stored."""
    return (
        conn.execute("SELECT id, txn_date, amount, debit_credit FROM transactions ORDER BY id").fetchall(),
        conn.execute(
            "SELECT id, transaction_id, category, subcategory, category_id, subcategory_id, source, confidence "
            "FROM annotations ORDER BY id"
        ).fetchall(),
        conn.execute("SELECT id, txn_a, txn_b, link_type FROM transaction_links ORDER BY id").fetchall(),
    )


def assert_refused(response, conn, before, code="month_closed"):
    assert response.status_code == 409, response.text
    assert response.json()["code"] == code
    assert [tuple(r) for r in snapshot(conn)[0]] == [tuple(r) for r in before[0]]
    assert [tuple(r) for r in snapshot(conn)[1]] == [tuple(r) for r in before[1]]
    assert [tuple(r) for r in snapshot(conn)[2]] == [tuple(r) for r in before[2]]


# --- explicit edits of a closed payment are refused ---------------------------------------------------------------


def test_correcting_a_closed_payments_category_is_refused(ledger, client):
    conn, ids, ann = ledger
    before = snapshot(conn)
    response = client.patch(f"/api/annotations/{ann['swiggy']}", json={"category": "Shopping"})
    assert_refused(response, conn, before)
    assert response.json()["detail"] == CLOSED_PAYMENT


def test_confirming_a_closed_guess_is_refused(ledger, client):
    conn, ids, ann = ledger
    before = snapshot(conn)
    assert_refused(client.post(f"/api/annotations/{ann['guess']}/confirm", json={"category": "Shopping"}), conn, before)


def test_a_bulk_answer_with_one_closed_payment_applies_to_none(ledger, client):
    conn, ids, ann = ledger
    before = snapshot(conn)
    label = {"category": "Food & Dining"}
    response = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": [ids["nov_swiggy"], ids["guess"]], "label": label,
    })
    assert_refused(response, conn, before)
    assert "October 2026 is closed" in response.json()["detail"]
    response = client.post("/api/annotations/bulk-category", json={
        "transaction_ids": [ids["nov_swiggy"], ids["guess"]], "category": "Food & Dining",
    })
    assert_refused(response, conn, before)


def test_apply_to_similar_skips_a_closed_target_and_offers_none(ledger, client):
    conn, ids, ann = ledger
    before = snapshot(conn)
    response = client.post(
        f"/api/annotations/{ann['swiggy']}/apply-to-similar",
        json={"transaction_ids": [ids["guess"], ids["nov_guess"]]},
    )
    assert response.status_code == 200, response.text
    assert (response.json()["applied"], response.json()["skipped"]) == (1, 1)
    assert [tuple(r) for r in snapshot(conn)[1] if r["transaction_id"] == ids["guess"]] == [
        tuple(r) for r in before[1] if r["transaction_id"] == ids["guess"]
    ]
    # the list of candidates never offers the closed payment
    offered = client.get(f"/api/annotations/{ann['nov_guess']}/similar").json()
    assert ids["guess"] not in [o["transaction_id"] for o in offered]


def test_unpairing_a_closed_pair_is_refused(ledger, client):
    conn, ids, ann = ledger
    before = snapshot(conn)
    assert_refused(client.post("/api/transfers/unpair", json={"transaction_id": ids["out"]}), conn, before)


def test_the_database_refuses_every_figure_write_directly(ledger):
    conn, ids, ann = ledger
    writes = [
        ("DELETE FROM transactions WHERE id = ?", (ids["salary"],)),
        ("UPDATE transactions SET amount = 1 WHERE id = ?", (ids["salary"],)),
        ("UPDATE transactions SET txn_date = '2026-11-02' WHERE id = ?", (ids["salary"],)),
        ("UPDATE transactions SET debit_credit = 'debit' WHERE id = ?", (ids["salary"],)),
        ("UPDATE transactions SET txn_date = '2026-10-03' WHERE id = ?", (ids["nov_open"],)),
        ("DELETE FROM annotations WHERE id = ?", (ann["salary"],)),
        ("UPDATE annotations SET category_id = NULL WHERE id = ?", (ann["salary"],)),
        ("UPDATE annotations SET source = 'manual' WHERE id = ?", (ann["salary"],)),
        ("UPDATE annotations SET transaction_id = ? WHERE id = ?", (ids["nov_open"], ann["salary"])),
        ("DELETE FROM transaction_links", ()),
        ("UPDATE transaction_links SET link_type = 'refund'", ()),
    ]
    for sql, params in writes:
        with pytest.raises(sqlite3.IntegrityError, match="month_closed"):
            conn.execute(sql, params)
        conn.rollback()
    with pytest.raises(sqlite3.IntegrityError, match="month_closed"):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
            "VALUES ('x', 'k10', '2026-10-30', 5, 'debit', 'X')"
        )
    conn.rollback()
    with pytest.raises(sqlite3.IntegrityError, match="month_closed"):
        conn.execute(
            "INSERT INTO transaction_links (id, txn_a, txn_b, link_type) VALUES ('l', ?, ?, 'refund')",
            tuple(sorted((ids["swiggy"], ids["nov_swiggy"]))),
        )
    conn.rollback()
    conn.execute("UPDATE annotations SET confidence = 0.5 WHERE id = ?", (ann["salary"],))  # not a figure


# --- what stays editable ---------------------------------------------------------------------------------------


def test_names_notes_and_tags_still_change_on_a_closed_month(ledger, client):
    conn, ids, ann = ledger
    assert client.put(f"/api/transactions/{ids['swiggy']}/name", json={"name": "Lunch"}).status_code == 200
    assert client.put(f"/api/transactions/{ids['swiggy']}/note", json={"note": "team"}).status_code == 200
    assert client.put(f"/api/transactions/{ids['swiggy']}/payee-name", json={"name": "Swiggy food"}).status_code == 200
    sub = conn.execute("SELECT subcategory_id FROM annotations WHERE id = ?", (ann["swiggy"],)).fetchone()[0]
    assert client.patch(f"/api/categories/subcategories/{sub}", json={"name": "Meals out"}).status_code == 200
    # the month still reads closed
    assert client.get("/api/months/2026-10").json()["state"] == "closed"


def _member_of_a_group_in_a_closed_month(conn, client, ids):
    """A group holding one October payment (added while October was open) and one November
    payment; October closed again afterwards."""
    from finance_copilot.db.queries.months import reopen_month

    reopen_month(conn, "2026-10")
    group = client.post("/api/groups", json={"name": "Trip"}).json()
    for key, kind in (("swiggy", None), ("salary", "refund"), ("nov_swiggy", None)):
        added = client.post(f"/api/groups/{group['id']}/members", json={"transaction_id": ids[key], "txn_type": kind})
        assert added.status_code == 201, added.text
    assert close_month(conn, "2026-10")["state"] == "closed"
    return group["id"]


def _october_figures(conn):
    from finance_copilot.db.queries.insights import summarize_insights

    live = summarize_insights(conn, "2026-10")
    return {key: live[key] for key in ("verdict", "categories", "breakdown", "recurring")}


def test_group_membership_of_a_closed_payment_cannot_move_the_months_figures(ledger, client):
    conn, ids, ann = ledger
    group = _member_of_a_group_in_a_closed_month(conn, client, ids)
    frozen = _october_figures(conn)
    snapshot_figures = client.get("/api/months/2026-10").json()["summary"]["figures"]
    assert {k: snapshot_figures[k] for k in frozen} == frozen
    before = conn.execute("SELECT group_id, transaction_id, txn_type FROM transaction_group_members ORDER BY 2").fetchall()

    removed = client.delete(f"/api/groups/{group}/members/{ids['salary']}")
    assert removed.status_code == 409 and removed.json()["code"] == "month_closed"
    added = client.post(f"/api/groups/{group}/members", json={"transaction_id": ids["guess"]})
    assert added.status_code == 409
    retyped = client.patch(f"/api/groups/{group}/members/{ids['swiggy']}", json={"txn_type": "transfer"})
    assert retyped.status_code == 409
    deleted = client.delete(f"/api/groups/{group}")
    assert deleted.status_code == 409
    assert deleted.json()["detail"] == "October 2026 is closed. Reopen it to change this group."
    assert deleted.json()["code"] == "month_closed"
    assert conn.execute("SELECT 1 FROM transaction_groups WHERE id = ?", (group,)).fetchone()

    after = conn.execute("SELECT group_id, transaction_id, txn_type FROM transaction_group_members ORDER BY 2").fetchall()
    assert [tuple(r) for r in after] == [tuple(r) for r in before]
    assert _october_figures(conn) == frozen


def test_people_and_labels_on_a_closed_payments_membership_stay_editable(ledger, client):
    conn, ids, ann = ledger
    group = _member_of_a_group_in_a_closed_month(conn, client, ids)
    changed = client.patch(
        f"/api/groups/{group}/members/{ids['swiggy']}", json={"people": ["Asha"], "labels": ["team"]}
    )
    assert changed.status_code == 200, changed.text
    row = conn.execute(
        "SELECT people, labels FROM transaction_group_members WHERE transaction_id = ?", (ids["swiggy"],)
    ).fetchone()
    assert "Asha" in row["people"] and "team" in row["labels"]


def test_a_group_with_only_open_payments_deletes_and_a_closed_one_can_be_removed_after_reopening(ledger, client):
    from finance_copilot.db.queries.months import reopen_month

    conn, ids, ann = ledger
    group = _member_of_a_group_in_a_closed_month(conn, client, ids)
    only_open = client.post("/api/groups", json={"name": "Nov only"}).json()
    client.post(f"/api/groups/{only_open['id']}/members", json={"transaction_id": ids["nov_open"]})
    assert client.delete(f"/api/groups/{only_open['id']}").status_code == 204
    reopen_month(conn, "2026-10")
    assert client.delete(f"/api/groups/{group}").status_code == 204


def test_sample_data_run_again_skips_the_closed_months_rows(client):
    from finance_copilot.clock import today
    from finance_copilot.demo_seed import seed as seed_demo

    conn = get_connection()
    init_db(conn)
    seed_demo(conn, today())
    conn.commit()
    # close the month of one of the sample's own group members (the row is written directly:
    # whether the sample's month is ready to close is not what this test is about)
    month = conn.execute(
        "SELECT substr(t.txn_date, 1, 7) FROM transaction_group_members m "
        "JOIN transactions t ON t.id = m.transaction_id LIMIT 1"
    ).fetchone()[0]
    conn.execute("INSERT INTO month_closes (month, summary) VALUES (?, '{}')", (month,))
    conn.commit()
    members = conn.execute("SELECT COUNT(*) FROM transaction_group_members").fetchone()[0]
    seed_demo(conn, today())  # must not abort on the closed month
    conn.commit()
    assert conn.execute("SELECT COUNT(*) FROM transaction_group_members").fetchone()[0] == members
    assert conn.execute("SELECT 1 FROM month_closes WHERE month = ?", (month,)).fetchone()
    conn.close()


# --- a payment in another month cannot change a closed month ---------------------------------------------------


def _a_transfers_guess_in_october(conn):
    """October's last debit, a model's guess in Transfers with no payment to pair with yet, so
    it counts as sorted when October closes."""
    from finance_copilot.db.queries.months import reopen_month

    reopen_month(conn, "2026-10")
    debit = seed(conn, "k10", "2026-10-30", 1234, "debit", category="Transfers", source="llm")
    conn.commit()
    assert close_month(conn, "2026-10")["state"] == "closed"
    return debit


def test_a_november_payment_that_could_pair_with_a_closed_one_does_not_change_october(ledger, client):
    conn, ids, ann = ledger
    _a_transfers_guess_in_october(conn)
    frozen = _october_figures(conn)
    seed(conn, "s11", "2026-11-01", 1234, "credit")
    conn.commit()
    assert _october_figures(conn) == frozen  # the debit is not "waiting on a pair"
    assert client.get("/api/months/2026-10").json()["state"] == "closed"
    from finance_copilot.pipeline.pairing import pair_transfers_locked

    assert pair_transfers_locked(conn) == []
    # Reopening brings the candidate back: the month reads as it would have without the lock.
    assert client.post("/api/months/2026-10/reopen").status_code == 200
    assert _october_figures(conn) != frozen


def test_no_closed_payment_is_offered_as_a_pair_candidate(ledger):
    from finance_copilot.db.queries.transfers import candidate_pairs, has_open_candidate_sql

    conn, ids, ann = ledger
    debit = _a_transfers_guess_in_october(conn)
    credit = seed(conn, "s11", "2026-11-01", 1234, "credit")
    conn.commit()
    assert candidate_pairs(conn) == []
    assert candidate_pairs(conn, ids=[credit]) == []
    assert not conn.execute(
        f"SELECT 1 FROM transactions t WHERE t.id IN (?, ?) AND {has_open_candidate_sql('t')}", (debit, credit)
    ).fetchone()
    conn.execute("DELETE FROM month_closes")
    assert (debit, credit) in [(d, c) for d, c, _ in candidate_pairs(conn)]


# --- the to-sort queue holds nothing of a closed month -----------------------------------------------------------


def test_a_raised_review_bar_does_not_queue_a_closed_months_guesses(ledger, client):
    from finance_copilot.db.queries.app_settings import set_confidence_threshold

    conn, ids, ann = ledger
    set_confidence_threshold(conn, 0.95)
    conn.commit()
    queued = [i["transaction_id"] for i in client.get("/api/annotations/review-queue").json()]
    assert ids["nov_guess"] in queued
    assert not {ids["guess"], ids["o_out"], ids["o_in"]} & set(queued)
    counts = client.get("/api/annotations/review-queue/counts").json()
    # November: its two unsorted payments and the guess the bar now catches; nothing of October
    assert counts["unsorted"] + counts["guesses"] + counts["set_aside"] == len(queued)
    assert client.post("/api/annotations/review-queue/skip", json={"transaction_id": ids["nov_open"]}).status_code == 200
    assert client.post("/api/annotations/review-queue/unsnooze").json() == {"restored": 1}


# --- editing words on a closed payment ----------------------------------------------------------------------------


def _ann_row(conn, annotation_id):
    return dict(conn.execute("SELECT * FROM annotations WHERE id = ?", (annotation_id,)).fetchone())


def test_a_merchant_or_tags_edit_of_a_closed_payment_works_and_changes_no_figure(ledger, client):
    conn, ids, ann = ledger
    frozen = _october_figures(conn)
    before = snapshot(conn)
    for key in ("swiggy", "guess"):
        original = _ann_row(conn, ann[key])
        merchant = client.patch(f"/api/annotations/{ann[key]}", json={"merchant": "Corner shop"})
        assert merchant.status_code == 200, merchant.text
        tagged = client.patch(f"/api/annotations/{ann[key]}", json={"tags": ["work"]})
        assert tagged.status_code == 200, tagged.text
        # what the edit form sends: the label as it already is, with the tags
        saved = client.patch(f"/api/annotations/{ann[key]}", json={
            "category": original["category"], "subcategory": original["subcategory"], "tags": ["work", "lunch"],
        })
        assert saved.status_code == 200, saved.text
        now = _ann_row(conn, ann[key])
        assert (now["merchant"], now["source"], now["original_source"]) == ("Corner shop", original["source"], original["original_source"])
        assert '"lunch"' in now["tags"]
    october = {ids[k] for k in ids if k not in ("nov_swiggy", "nov_open", "nov_guess")}
    assert [tuple(r) for r in snapshot(conn)[0]] == [tuple(r) for r in before[0]]
    assert [tuple(r) for r in snapshot(conn)[1] if r["transaction_id"] in october] == [
        tuple(r) for r in before[1] if r["transaction_id"] in october
    ]
    assert _october_figures(conn) == frozen


def test_a_closed_payments_category_edit_is_still_refused_with_the_tags_it_came_with(ledger, client):
    conn, ids, ann = ledger
    before = snapshot(conn)
    response = client.patch(f"/api/annotations/{ann['swiggy']}", json={"category": "Shopping", "tags": ["x"]})
    assert_refused(response, conn, before)


def test_in_an_open_month_saving_the_label_unchanged_is_still_the_users_decision(ledger, client):
    conn, ids, ann = ledger
    nov = conn.execute("SELECT id FROM annotations WHERE transaction_id = ?", (ids["nov_guess"],)).fetchone()[0]
    assert client.patch(f"/api/annotations/{nov}", json={"category": "Shopping", "tags": ["x"]}).status_code == 200
    assert _ann_row(conn, nov)["source"] == "manual"


def test_in_an_open_month_a_merchant_edit_keeps_the_source_and_a_category_edit_makes_it_manual(ledger, client):
    conn, ids, ann = ledger
    nov = conn.execute("SELECT id FROM annotations WHERE transaction_id = ?", (ids["nov_guess"],)).fetchone()[0]
    assert client.patch(f"/api/annotations/{nov}", json={"merchant": "Amazon"}).status_code == 200
    assert _ann_row(conn, nov)["source"] == "llm" and _ann_row(conn, nov)["merchant"] == "Amazon"
    assert client.patch(f"/api/annotations/{nov}", json={"category": "Food & Dining"}).status_code == 200
    row = _ann_row(conn, nov)
    assert (row["source"], row["original_source"], row["category"]) == ("manual", "llm", "Food & Dining")


def test_answering_a_guess_with_its_own_label_still_makes_it_the_users(ledger, client):
    """Only a PATCH of words leaves the source alone: a review answer (here a bulk one that
    confirms the card's own label) is a decision."""
    conn, ids, ann = ledger
    response = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": [ids["nov_guess"]], "label": {"category": "Shopping"},
    })
    assert response.status_code == 200, response.text
    assert conn.execute("SELECT source FROM annotations WHERE transaction_id = ?", (ids["nov_guess"],)).fetchone()[0] == "manual"


# --- bulk and background writers leave closed months out ---------------------------------------------------------


def test_a_rule_applied_to_existing_payments_skips_the_closed_month(ledger, client):
    conn, ids, ann = ledger
    before = snapshot(conn)
    rule = client.post("/api/rules", json={"pattern": "amazon", "category": "Food & Dining"}).json()
    preview = client.post("/api/rules/preview", json={"pattern": "amazon", "category": "Food & Dining"}).json()
    assert preview["matches"] == 1 and preview["relabel"] == 1
    result = client.post(f"/api/rules/{rule['id']}/apply")
    assert result.status_code == 200 and result.json()["relabeled"] == 1
    after = snapshot(conn)
    assert [tuple(r) for r in after[1] if r["transaction_id"] == ids["guess"]] == [
        tuple(r) for r in before[1] if r["transaction_id"] == ids["guess"]
    ]
    now = {r["transaction_id"]: r["category"] for r in conn.execute("SELECT transaction_id, category FROM annotations")}
    assert now[ids["nov_guess"]] == "Food & Dining" and now[ids["guess"]] == "Shopping"


def test_an_auto_sort_job_finishes_with_a_closed_month_present(ledger, client):
    """November is closed here by writing its row directly (it is not ready to close: its
    payments are unsorted), so the job's own selection is what keeps it out. Without that,
    the job's first write would run into the lock."""
    from finance_copilot.pipeline.llm import AnnotationResponse

    conn, ids, ann = ledger
    conn.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-11', '{}')")
    conn.commit()
    unsorted_nov = [ids["nov_swiggy"], ids["nov_open"]]
    assert not conn.execute(
        "SELECT 1 FROM annotations WHERE transaction_id IN (?, ?)", unsorted_nov
    ).fetchone()
    before = snapshot(conn)
    with patch("finance_copilot.pipeline.annotate.get_embedding_single", side_effect=Exception("no embedder")), \
         patch("finance_copilot.pipeline.annotate.annotate_transaction_llm",
               return_value=AnnotationResponse(category="Shopping", confidence=0.7)):
        job_id = client.post("/api/annotations/auto-annotate/jobs", json={}).json()["job_id"]
    job = client.get(f"/api/annotations/jobs/{job_id}").json()
    assert job["status"] == "completed", job
    assert not conn.execute(
        "SELECT 1 FROM annotations WHERE transaction_id IN (?, ?)", unsorted_nov
    ).fetchone()
    for after_rows, before_rows in zip(snapshot(conn), before, strict=True):
        assert [tuple(r) for r in after_rows] == [tuple(r) for r in before_rows]


def test_rescoring_the_queue_leaves_the_closed_month_alone(ledger, client):
    conn, ids, ann = ledger
    before = snapshot(conn)
    assert client.post("/api/annotations/review-queue/rescore").status_code == 200
    assert [tuple(r) for r in snapshot(conn)[1] if r["transaction_id"] in (ids["guess"], ids["swiggy"])] == [
        tuple(r) for r in before[1] if r["transaction_id"] in (ids["guess"], ids["swiggy"])
    ]
    assert conn.execute("SELECT confidence FROM annotations WHERE id = ?", (ann["guess"],)).fetchone()[0] == 0.9


def test_teaching_a_payee_does_not_reach_into_the_closed_month(ledger, client):
    """A label on November's Amazon payment re-decides the machine labels of that payee: October's
    stays as it was."""
    conn, ids, ann = ledger
    from finance_copilot.pipeline.annotate import reevaluation_candidates

    assert ids["guess"] not in reevaluation_candidates(conn, [ids["nov_guess"]])
    before = snapshot(conn)
    response = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": [ids["nov_guess"]], "label": {"category": "Food & Dining"},
    })
    assert response.status_code == 200
    assert [tuple(r) for r in snapshot(conn)[1] if r["transaction_id"] == ids["guess"]] == [
        tuple(r) for r in before[1] if r["transaction_id"] == ids["guess"]
    ]


def test_pairing_leaves_a_closed_payment_alone(ledger):
    from finance_copilot.pipeline.pairing import pair_transfers

    conn, ids, ann = ledger
    out = seed(conn, "k11", "2026-11-20", 700, "debit", category="Shopping", source="llm")
    inn = seed(conn, "s11", "2026-11-21", 700, "credit")
    conn.execute("UPDATE transactions SET raw_description = 'IMPS/TRANSFER/OWN ACCOUNT SELF' WHERE id IN (?, ?)", (out, inn))
    conn.commit()
    before = snapshot(conn)
    made = pair_transfers(conn)
    assert made == [(out, inn)]  # the October pair that would also fit is not made
    assert [tuple(r) for r in snapshot(conn)[2] if r["id"] in {x["id"] for x in before[2]}] == [tuple(r) for r in before[2]]
    assert conn.execute("SELECT COUNT(*) FROM transaction_links").fetchone()[0] == len(before[2]) + 1


def test_re_deciding_labels_skips_a_closed_payment_even_when_asked_for_it(ledger):
    from finance_copilot.pipeline.annotate import reevaluate_machine_labels

    conn, ids, ann = ledger
    conn.execute(
        "INSERT INTO user_rules (id, pattern, category_id, enabled) VALUES ('r1', 'amazon', "
        "(SELECT id FROM categories WHERE name = 'Food & Dining' AND parent_id IS NULL), 1)"
    )
    conn.commit()
    changed = reevaluate_machine_labels(conn, [ids["guess"], ids["nov_guess"]], reason="test", retrieval=False)
    assert [c["transaction_id"] for c in changed] == [ids["nov_guess"]]
    assert conn.execute("SELECT category FROM annotations WHERE id = ?", (ann["guess"],)).fetchone()[0] == "Shopping"


def test_a_month_closed_while_labels_are_being_re_decided_is_skipped_and_the_answer_still_lands(
        ledger, client, monkeypatch):
    """The re-decide step reads and decides first (slow: vectors, rules) and writes after.
    A close that lands in between must not turn the user's own saved label into a 409: the
    write phase looks again, inside the write lock, and leaves the newly closed rows alone."""
    from contextlib import contextmanager

    from finance_copilot.db.connection import write_transaction as real_write_transaction
    from finance_copilot.pipeline import annotate

    conn, ids, ann = ledger
    other = seed(conn, "k11", "2026-11-20", 55, "debit", category="Shopping", counterparty="amazon", source="llm")
    conn.execute("UPDATE transactions SET raw_description = 'UPI/AMAZON/9/UPI' WHERE id = ?", (other,))
    conn.execute(
        "INSERT INTO user_rules (id, pattern, category_id, enabled) VALUES ('r1', 'amazon', "
        "(SELECT id FROM categories WHERE name = 'Food & Dining' AND parent_id IS NULL), 1)"
    )
    conn.commit()
    other_ann = conn.execute("SELECT id FROM annotations WHERE transaction_id = ?", (other,)).fetchone()[0]
    nov_before = conn.execute(
        "SELECT category, source FROM annotations WHERE transaction_id = ?", (ids["nov_guess"],)
    ).fetchone()
    assert tuple(nov_before) == ("Shopping", "llm")

    @contextmanager
    def month_closes_first(connection):
        connection.execute("INSERT INTO month_closes (month, summary) VALUES ('2026-11', '{}')")
        connection.commit()
        with real_write_transaction(connection):
            yield

    monkeypatch.setattr(annotate, "write_transaction", month_closes_first)
    response = client.patch(f"/api/annotations/{other_ann}", json={"category": "Travel"})
    assert response.status_code == 200, response.text
    assert conn.execute("SELECT category, source FROM annotations WHERE id = ?", (other_ann,)).fetchone()[0] == "Travel"
    assert tuple(conn.execute(
        "SELECT category, source FROM annotations WHERE transaction_id = ?", (ids["nov_guess"],)
    ).fetchone()) == ("Shopping", "llm")
    assert response.json()["reevaluated"] == []


def test_merging_a_subcategory_that_closed_payments_use_is_refused_naming_the_month(ledger, client):
    conn, ids, ann = ledger
    parent = conn.execute("SELECT category_id, subcategory_id FROM annotations WHERE id = ?", (ann["swiggy"],)).fetchone()
    sub = parent["subcategory_id"]
    other = conn.execute(
        "SELECT id FROM categories WHERE parent_id = ? AND id != ? LIMIT 1", (parent["category_id"], sub)
    ).fetchone()[0]
    before = snapshot(conn)
    response = client.post(f"/api/categories/subcategories/{sub}/merge", json={"target_id": other})
    assert_refused(response, conn, before)
    assert response.json()["detail"] == "October 2026 is closed. Reopen it to merge these categories."
    assert conn.execute("SELECT 1 FROM categories WHERE id = ?", (sub,)).fetchone()


# --- statements ----------------------------------------------------------------------------------------------------


def test_deleting_or_resetting_a_statement_with_closed_payments_is_refused(ledger, client):
    conn, ids, ann = ledger
    before = snapshot(conn)
    for response in (client.delete("/api/statements/k10"), client.delete("/api/statements/k10/data"),
                     client.delete("/api/statements/s10")):
        assert_refused(response, conn, before)
        assert response.json()["detail"] == "October 2026 is closed. Reopen it to delete this statement." or \
            "October 2026 is closed" in response.json()["detail"]
    assert conn.execute("SELECT COUNT(*) FROM statements WHERE id IN ('k10','s10')").fetchone()[0] == 2
    assert client.delete("/api/statements/k11").status_code == 200


class _Parser(StatementParser):
    version = "1"

    def __init__(self, rows):
        self.bank_name, self._rows = "kotak", rows

    def detect(self, path, password=None):
        return True

    def parse(self, path, password=None):
        return [t.model_copy(update={"id": str(ulid.ULID())}) for t in self._rows]

    def extract_account_ref(self, path, password=None):
        return "XXXXa"

    def extract_period(self, path, password=None):
        return None


def _ingest(conn, rows, tag):
    from finance_copilot.db.queries.months import MonthConflict  # noqa: F401

    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
        tmp.write(b"%PDF " + tag.encode())
        path = tmp.name
    try:
        with patch("finance_copilot.pipeline.ingest.detect_parser", return_value=_Parser(rows)):
            return ingest_pdf(path, conn=conn)
    finally:
        Path(path).unlink()


def _row(day, amount, description):
    return Transaction(txn_date=date(2026, 10, day), amount=amount, debit_credit="debit", raw_description=description)


def test_a_statement_that_adds_payments_to_a_closed_month_is_refused_with_nothing_written(ledger):
    from finance_copilot.db.queries.months import MonthConflict

    conn, ids, ann = ledger
    before = snapshot(conn)
    statements = conn.execute("SELECT COUNT(*) FROM statements").fetchone()[0]
    with pytest.raises(MonthConflict) as refused:
        _ingest(conn, [_row(15, 123.0, "UPI/NEW/1/UPI")], "new")
    assert refused.value.detail == "October 2026 is closed. Reopen it to add this statement."
    assert refused.value.code == "month_closed"
    assert [tuple(r) for r in snapshot(conn)[0]] == [tuple(r) for r in before[0]]
    assert conn.execute("SELECT COUNT(*) FROM statements").fetchone()[0] == statements


def test_the_same_payments_again_are_nothing_new_not_a_closed_month_refusal(ledger):
    from finance_copilot.pipeline.ingest import NothingNewError

    conn, ids, ann = ledger
    rows = [_row(10, 450.0, "UPI/SWIGGY/412/UPI")]
    with pytest.raises(NothingNewError):
        _ingest(conn, rows, "again")


def test_a_statement_for_the_open_month_still_lands(ledger):
    conn, ids, ann = ledger
    row = Transaction(txn_date=date(2026, 11, 25), amount=77.0, debit_credit="debit", raw_description="UPI/X/1/UPI")
    statement = _ingest(conn, [row], "nov")
    assert statement.rows_added == 1


def test_moving_a_statement_that_touches_a_closed_month_is_refused(ledger, client):
    """Which account a payment sits in decides which payments pair as transfers, so a move
    would put October's pair inside one account and reopen would never repair it."""
    conn, ids, ann = ledger
    before = snapshot(conn)
    kotak = conn.execute("SELECT account_id FROM statements WHERE id = 'k10'").fetchone()[0]
    response = client.patch("/api/statements/s10", json={"account_id": kotak})
    assert_refused(response, conn, before)
    assert response.json()["detail"] == "October 2026 is closed. Reopen it to move this statement."
    assert conn.execute("SELECT account_id FROM statements WHERE id = 's10'").fetchone()[0] != kotak
    new = client.patch("/api/statements/s10", json={"new_account": True, "name": "Other"})
    assert_refused(new, conn, before)
    # a statement of the open month still moves
    assert client.patch("/api/statements/s11", json={"account_id": kotak}).status_code == 200
    # and reopening lets the October one move too
    assert client.post("/api/months/2026-10/reopen").status_code == 200
    assert client.patch("/api/statements/s10", json={"account_id": kotak}).status_code == 200


# --- starting over and the books -------------------------------------------------------------------------------


def test_delete_everything_clears_the_month_state_first(ledger, client):
    conn, ids, ann = ledger
    response = client.post("/api/data/delete-all")
    assert response.status_code == 200, response.text
    assert conn.execute("SELECT COUNT(*) FROM month_closes").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM month_events").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0] == 0


def test_removing_the_sample_data_clears_the_month_state_first(client):
    from finance_copilot.clock import today
    from finance_copilot.demo_seed import seed as seed_demo

    conn = get_connection()
    init_db(conn)
    seed_demo(conn, today())
    conn.commit()
    months = client.get("/api/months").json()["months"]
    target = next(m for m in months if m["state"] == "ready")
    assert client.post(f"/api/months/{target['month']}/close").status_code == 200
    response = client.delete("/api/data/demo")
    assert response.status_code == 200, response.text
    assert conn.execute("SELECT COUNT(*) FROM month_closes").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0] == 0
    conn.close()


def test_the_books_say_which_months_are_closed(ledger, client):
    conn, ids, ann = ledger
    books = client.get("/api/accounts/books").json()
    states = {m: books["month_states"][m] for m in books["months"]}
    assert states["2026-10"] == "closed" and states["2026-11"] in ("open", "ready")
