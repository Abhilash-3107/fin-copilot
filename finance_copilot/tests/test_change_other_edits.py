"""Every edit outside labels and transfers, made through its route and undone through the API.

Each action has two tests: undone at once it leaves the ledger row for row as it was, and
with something edited in between it puts back only what is still as it left it.
"""
from __future__ import annotations

import json
import sqlite3
import struct
import sys
from dataclasses import dataclass, field

import pytest
from changes_helpers import category_id, dump, label, ledger, one
from fastapi.testclient import TestClient

from finance_copilot import changes
from finance_copilot.actions import actions
from finance_copilot.config import settings
from finance_copilot.pipeline.pairing import pair_transfers_locked

FOOD_CAFE, FOOD_RESTAURANTS = "cat_food_cafe", "cat_food_restaurants"


@pytest.fixture
def embedded(monkeypatch):
    """The ids handed to the embedding model, which no test calls."""
    ids: list[str] = []
    monkeypatch.setattr(
        "finance_copilot.pipeline.embed.embed_transactions", lambda conn, found: ids.extend(found) or 0)
    return ids


@pytest.fixture
def app(tmp_path, monkeypatch, embedded):
    from finance_copilot.api.deps import get_db
    from finance_copilot.main import app as fastapi_app

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    conn = ledger(path)
    _seed(conn)
    fastapi_app.dependency_overrides[get_db] = lambda: conn
    yield TestClient(fastapi_app), conn
    fastapi_app.dependency_overrides.pop(get_db, None)
    conn.close()


def _seed(conn) -> None:
    run = conn.execute
    run("UPDATE statements SET file_sha256 = 'sha-' || id, period_start = '2026-10-01', period_end = '2026-11-30'")
    run("UPDATE transactions SET counterparty_key = 'SHOP ONE' WHERE id = 't1'")
    run("INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, "
        "counterparty_key) VALUES ('t4', 's1', '2026-10-09', 50, 'debit', 'UPI/RAVI KUMAR/123450000001/UPI', "
        "'RAVI KUMAR')")
    run("INSERT INTO categories (id, name, parent_id) VALUES ('u_cafes', 'Cafes', 'cat_food_dining')")
    run(*label("t1", "Shopping", category_id=category_id(conn, "Shopping")))
    run(*label("t3", "Food & Dining", "manual", 1.0, category_id=category_id(conn, "Food & Dining"),
               subcategory="Cafes", subcategory_id="u_cafes"))
    run(*label("u2", "Food & Dining", "manual", 1.0, category_id=category_id(conn, "Food & Dining"),
               subcategory="Brunch"))
    run("INSERT INTO people (id, name, upi, relationship) VALUES ('pe1', 'Meera', 'meera@upi', 'friend')")
    run("INSERT INTO transaction_groups (id, name) VALUES ('g1', 'Goa'), ('g2', 'Pune')")
    run("INSERT INTO transaction_group_members (group_id, transaction_id, role, people) "
        "VALUES ('g1', 't1', 'paid', '[\"pe1\"]')")
    run("INSERT INTO user_rules (id, pattern, category_id, subcategory_id) VALUES ('r1', 'shop', ?, NULL)",
        (category_id(conn, "Entertainment"),))
    run("INSERT INTO user_rules (id, pattern, category_id, subcategory_id) VALUES ('r2', 'dinner', 'cat_food_dining', "
        "'u_cafes')")
    # As on any ledger the app filled: the two sides of the own-account move are paired.
    pair_transfers_locked(conn)
    conn.commit()


def _sql(conn, statement: str, *params) -> None:
    conn.execute(statement, params)
    conn.commit()


def _call(client, method: str, path: str, **body) -> dict:
    response = client.request(method, path, json=body or None)
    assert response.status_code < 300, response.text
    return response.json()


def _label_everything(conn) -> None:
    """October with nothing left to sort, so it can be closed."""
    for tid in ("t4",):
        conn.execute(*label(tid, "Shopping", "manual", 1.0, category_id=category_id(conn, "Shopping")))
    conn.commit()


MOVED_SINCE = ("Statements have been added, moved or deleted since this move, so it can't be undone. "
               "Move the statement instead.")


@dataclass
class Case:
    """`make` does the edit and answers the route's JSON; `between` edits something after it."""

    make: object
    between: object
    # What undo then answers: 409 with these words, or 200 leaving these reasons.
    refused: str | None = None
    left: set[str] = field(default_factory=set)
    setup: object = None
    after: object = None  # a last check, on the ledger


def _policy(client, conn):
    return _call(client, "POST", "/api/policies", max_amount=100, category="Transport")


def _with_policy(client, conn):
    conn.policy = _policy(client, conn)["id"]


def _closed(client, conn):
    _label_everything(conn)
    _call(client, "POST", "/api/months/2026-10/close")


def _dismissible(client, conn):
    _sql(conn, "INSERT INTO categories (id, name, parent_id) VALUES ('u_cafe2', 'Cafe', 'cat_food_dining')")


def _relabel(tid):
    def edit(client, conn):
        _sql(conn, "UPDATE annotations SET category = 'Health', category_id = ?, subcategory = NULL, "
             "subcategory_id = NULL, source = 'manual', confidence = 1 WHERE transaction_id = ?",
             category_id(conn, "Health"), tid)
    return edit


def _values(conn, query):
    return [tuple(r) for r in conn.execute(query)]


CASES = {
    "rename_payee": Case(
        lambda c, conn: _call(c, "PUT", "/api/transactions/t1/payee-name", name="Corner shop"),
        lambda c, conn: _call(c, "PUT", "/api/transactions/t1/payee-name", name="Kirana"),
        refused="edited since"),
    "create_group": Case(
        lambda c, conn: _call(c, "POST", "/api/groups", name="Trip", note="n", labels=["a"]),
        lambda c, conn: _sql(conn, "INSERT INTO transaction_group_members (group_id, transaction_id) "
                             "SELECT id, 't3' FROM transaction_groups WHERE name = 'Trip'"),
        refused="used now"),
    "update_group": Case(
        lambda c, conn: _call(c, "PATCH", "/api/groups/g1", name="Goa 2026", note="beach"),
        lambda c, conn: _call(c, "PATCH", "/api/groups/g1", name="Goa again"),
        refused="edited since"),
    "delete_group": Case(
        lambda c, conn: _call(c, "DELETE", "/api/groups/g1"),
        lambda c, conn: _call(c, "POST", "/api/groups/g2/members", transaction_id="t1"),
        left={"in another group now"}),
    "add_to_group": Case(
        lambda c, conn: _call(c, "POST", "/api/groups/g2/members", transaction_id="t3", role="paid"),
        lambda c, conn: _call(c, "PATCH", "/api/groups/g2/members/t3", role="partial"),
        refused="edited since"),
    "update_group_member": Case(
        lambda c, conn: _call(c, "PATCH", "/api/groups/g1/members/t1", txn_type="split", labels=["x"]),
        lambda c, conn: _call(c, "PATCH", "/api/groups/g1/members/t1", txn_type="refund"),
        refused="edited since"),
    "remove_from_group": Case(
        lambda c, conn: _call(c, "DELETE", "/api/groups/g1/members/t1"),
        lambda c, conn: _call(c, "POST", "/api/groups/g2/members", transaction_id="t1"),
        refused="in another group now"),
    "add_person": Case(
        lambda c, conn: _call(c, "POST", "/api/people", name="Kiran", upi="kiran@upi"),
        lambda c, conn: _call(c, "PATCH", "/api/groups/g1/members/t1", people=[
            conn.execute("SELECT id FROM people WHERE name = 'Kiran'").fetchone()[0]]),
        refused="used now"),
    "update_person": Case(
        lambda c, conn: _call(c, "PATCH", "/api/people/pe1", name="Meera S", relationship=None),
        lambda c, conn: _call(c, "PATCH", "/api/people/pe1", name="Meera R"),
        refused="edited since"),
    "delete_person": Case(
        lambda c, conn: _call(c, "DELETE", "/api/people/pe1"),
        lambda c, conn: _call(c, "POST", "/api/people", name="Meera", upi="meera@upi"),
        refused="another person has that name now"),
    "create_rule": Case(
        lambda c, conn: _call(c, "POST", "/api/rules", pattern="uber", category="Transport"),
        lambda c, conn: _sql(conn, "UPDATE user_rules SET pattern = 'ola' WHERE pattern = 'uber'"),
        refused="edited since"),
    "update_rule": Case(
        lambda c, conn: _call(c, "PATCH", "/api/rules/r1", enabled=False, merchant="Shop"),
        lambda c, conn: _call(c, "PATCH", "/api/rules/r1", merchant="Store"),
        refused="edited since"),
    "delete_rule": Case(
        lambda c, conn: _call(c, "DELETE", "/api/rules/r2"),
        # Its subcategory is merged away: the rule comes back under its category alone.
        lambda c, conn: _call(c, "POST", "/api/categories/subcategories/u_cafes/merge", target_id=FOOD_CAFE),
        after=lambda conn: _values(conn, "SELECT category_id, subcategory_id FROM user_rules WHERE id = 'r2'")
        == [("cat_food_dining", None)]),
    "apply_rule": Case(
        lambda c, conn: _call(c, "POST", "/api/rules/r1/apply"),
        _relabel("t1"),
        refused="edited since"),
    "create_policy": Case(
        _policy, _relabel("t4"), left={"edited since"},
        after=lambda conn: (
            _values(conn, "SELECT COUNT(*) FROM review_policies") == [(0,)]
            and _values(conn, "SELECT category FROM annotations WHERE transaction_id = 't4'") == [("Health",)])),
    "update_policy": Case(
        lambda c, conn: _call(c, "PATCH", f"/api/policies/{conn.policy}", category="Shopping"),
        lambda c, conn: _call(c, "PATCH", f"/api/policies/{conn.policy}", category="Health"),
        setup=_with_policy, left={"edited since"},
        after=lambda conn: _values(conn, "SELECT category FROM annotations WHERE transaction_id = 't4'")
        == [("Health",)]),
    "delete_policy": Case(
        lambda c, conn: _call(c, "DELETE", f"/api/policies/{conn.policy}"),
        lambda c, conn: _call(c, "POST", "/api/policies", max_amount=60, category="Health"),
        setup=_with_policy,
        # The newer, narrower policy is the person's later word on that payment.
        after=lambda conn: _values(conn, "SELECT category FROM annotations WHERE transaction_id = 't4'")
        == [("Health",)]),
    "create_category": Case(
        lambda c, conn: _call(c, "POST", "/api/categories", name="Pets"),
        lambda c, conn: _call(c, "POST", "/api/categories/subcategories", name="Vet", parent_id=conn.execute(
            "SELECT id FROM categories WHERE name = 'Pets'").fetchone()[0]),
        refused="used now"),
    "create_subcategory": Case(
        lambda c, conn: _call(c, "POST", "/api/categories/subcategories", parent_id="cat_food_dining", name="Bakery"),
        lambda c, conn: _sql(conn, "UPDATE annotations SET subcategory = 'Bakery', subcategory_id = "
                             "(SELECT id FROM categories WHERE name = 'Bakery') WHERE transaction_id = 't3'"),
        refused="used now"),
    "rename_subcategory": Case(
        lambda c, conn: _call(c, "PATCH", "/api/categories/subcategories/u_cafes", name="Coffee"),
        lambda c, conn: _call(c, "PATCH", "/api/categories/subcategories/u_cafes", name="Tea"),
        refused="edited since"),
    "merge_subcategories": Case(
        lambda c, conn: _call(c, "POST", "/api/categories/subcategories/u_cafes/merge", target_id=FOOD_CAFE),
        _relabel("t3"),
        left={"edited since"},
        after=lambda conn: _values(conn, "SELECT name FROM categories WHERE id = 'u_cafes'") == [("Cafes",)]),
    "dismiss_lookalike": Case(
        lambda c, conn: _call(c, "POST", "/api/categories/tidy-up/dismiss", keep_id=FOOD_CAFE, merge_id="u_cafe2"),
        lambda c, conn: _call(c, "POST", "/api/categories/subcategories/u_cafe2/merge", target_id=FOOD_CAFE),
        setup=_dismissible, refused="edited since"),
    "map_orphan": Case(
        lambda c, conn: _call(c, "POST", "/api/categories/tidy-up/orphans", category_id="cat_food_dining",
                              name="Brunch", target_id=FOOD_RESTAURANTS),
        _relabel("u2"),
        refused="edited since"),
    "rename_account": Case(
        lambda c, conn: _call(c, "PATCH", "/api/accounts/a1", name="Salary"),
        lambda c, conn: _call(c, "PATCH", "/api/accounts/a1", name="Bills"),
        refused="edited since"),
    "close_month": Case(
        lambda c, conn: _call(c, "POST", "/api/months/2026-10/close"),
        lambda c, conn: _call(c, "POST", "/api/months/2026-10/reopen"),
        setup=lambda c, conn: _label_everything(conn), refused="edited since"),
    "reopen_month": Case(
        lambda c, conn: _call(c, "POST", "/api/months/2026-10/reopen"),
        _relabel("t1"),
        setup=_closed, refused="Close October 2026 again"),
    "move_statement": Case(
        lambda c, conn: _call(c, "PATCH", "/api/statements/s2", account_id="a1"),
        lambda c, conn: _sql(conn, "INSERT INTO statements (id, bank_name, parser_version, statement_month, "
                             "account_id) VALUES ('s3', 'kotak', '1', '2026-12', 'a1')"),
        refused=MOVED_SINCE),
    "clear_statement_labels": Case(
        lambda c, conn: _call(c, "DELETE", "/api/statements/s1/data"),
        lambda c, conn: _sql(conn, *("INSERT INTO annotations (id, transaction_id, category, category_id, source) "
                             "VALUES ('new', 't1', 'Health', ?, 'manual')", category_id(conn, "Health"))),
        left={"edited since"},
        after=lambda conn: _values(conn, "SELECT transaction_id, category FROM annotations "
                                   "WHERE transaction_id IN ('t1', 't3') ORDER BY 1")
        == [("t1", "Health"), ("t3", "Food & Dining")]),
    "delete_statement": Case(
        lambda c, conn: _call(c, "DELETE", "/api/statements/s1"),
        lambda c, conn: _sql(conn, "INSERT INTO statements (id, bank_name, parser_version, statement_month, "
                             "file_sha256) VALUES ('again', 'kotak', '1', '2026-10', 'sha-s1')"),
        refused="added again"),
}


def test_every_action_of_this_part_is_covered():
    elsewhere = ("write_transactions", "write_labels", "write_outside")  # the last: test_agent_outside.py
    here = {a.name for a in actions() if a.effect == "write" and not a.handler.__module__.endswith(elsewhere)}
    assert here == set(CASES)


class _Ledger:
    """A connection a case can also keep an id on."""

    def __init__(self, conn):
        self.conn, self.policy = conn, None

    def __getattr__(self, name):
        return getattr(self.conn, name)


def _start(app, name):
    client, conn = app
    conn = _Ledger(conn)
    case = CASES[name]
    if case.setup:
        case.setup(client, conn)
    return client, conn, case


def _undo(client, change_id):
    return client.post(f"/api/changes/{change_id}/undo")


@pytest.mark.parametrize("name", list(CASES))
def test_undone_at_once_the_ledger_is_row_for_row_as_it_was(app, name):
    client, conn, case = _start(app, name)
    before = dump(conn)
    change_id = case.make(client, conn)["change_id"]
    assert change_id and dump(conn) != before
    assert one(conn, "SELECT action FROM change_sets WHERE id = ?", change_id) == name
    response = _undo(client, change_id)
    assert response.status_code == 200, response.text
    assert response.json()["left"] == []
    assert dump(conn) == before
    listed = client.get("/api/changes").json()[0]
    assert (listed["id"], listed["status"]) == (change_id, "reverted")
    assert listed["summary"] and "1111222233" not in listed["summary"]
    assert client.get(f"/api/changes/{change_id}").status_code == 200


@pytest.mark.parametrize("name", list(CASES))
def test_what_was_edited_in_between_stays(app, name):
    client, conn, case = _start(app, name)
    change_id = case.make(client, conn)["change_id"]
    case.between(client, conn)
    edited = dump(conn)
    response = _undo(client, change_id)
    if case.refused:
        assert response.status_code == 409, response.text
        body = response.json()
        said = body["detail"] + " ".join(item["why"] for item in body.get("left", []))
        assert case.refused in said, body
        assert dump(conn) == edited
    else:
        assert response.status_code == 200, response.text
        assert case.left <= {item["why"] for item in response.json()["left"]}, response.json()
    if case.after:
        assert case.after(conn)


@pytest.mark.parametrize("name", list(CASES))
def test_proposing_writes_nothing_and_deciding_it_does_the_same(app, name):
    """What an agent will do: the input is stored and run again, fields left out included."""
    from finance_copilot import changes

    client, conn, case = _start(app, name)
    made = case.make(client, conn)["change_id"]
    action, stored = conn.execute("SELECT action, input_json FROM change_sets WHERE id = ?", (made,)).fetchone()
    after = _shape(dump(conn))
    assert _undo(client, made).status_code == 200
    data = __import__("json").loads(stored)
    data.pop("left_as", None)
    before = dump(conn)
    _, proposed = changes.propose(conn.conn, action, data)
    assert dump(conn) == before
    assert changes.decide(conn.conn, proposed, True).status == "applied"
    assert _shape(dump(conn)) == after
    assert _undo(client, proposed).status_code == 200
    assert dump(conn) == before


def _shape(tables: dict) -> dict:
    """How many rows each table has: a second run makes new ids."""
    return {table: len(rows) for table, rows in tables.items()}


# --- what the two tables above cannot show ----------------------------------------------------


def _refused(client, change_id, words):
    response = _undo(client, change_id)
    assert response.status_code == 409, response.text
    assert words in response.json()["detail"], response.json()


def _overlap(conn) -> None:
    """s2 is the file of s1's first transaction once more, added to the other account."""
    _sql(conn, "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
         "VALUES ('d1', 's2', '2026-10-05', 100.1, 'debit', 'SHOP ONE')")
    _sql(conn, "UPDATE transactions SET user_note = 'mine' WHERE id = 'd1'")


def _copies(conn) -> int:
    return one(conn, "SELECT COUNT(*) FROM transactions WHERE txn_date = '2026-10-05' AND amount = 100.1")


def test_undoing_a_move_brings_back_the_duplicates_it_removed_and_no_more(app, embedded):
    client, conn = app
    _overlap(conn)
    before = dump(conn)
    moved = _call(client, "PATCH", "/api/statements/s2", account_id="a1")
    assert (moved["rows_already_there"], _copies(conn)) == (1, 1)
    assert _undo(client, moved["change_id"]).status_code == 200
    assert dump(conn) == before and _copies(conn) == 2
    assert "d1" not in embedded  # it had no category, so it has nothing to match by


def test_a_move_that_left_nothing_of_the_statement_is_undone_whole(app, embedded):
    client, conn = app
    conn.execute("DELETE FROM transaction_links")
    conn.execute("DELETE FROM annotations WHERE transaction_id IN ('t2', 'u1', 'u2')")
    conn.execute("DELETE FROM transactions WHERE statement_id = 's2'")
    _overlap(conn)
    conn.execute(*label("d1", "Health", "manual", 1.0, category_id=category_id(conn, "Health")))
    conn.commit()
    before = dump(conn)
    moved = _call(client, "PATCH", "/api/statements/s2", account_id="a1")
    assert moved["statement_deleted"]
    assert _undo(client, moved["change_id"]).status_code == 200
    assert dump(conn) == before
    assert "d1" in embedded


def test_undoing_a_move_to_a_new_account_takes_the_account_away(app):
    client, conn = app
    conn.execute("DELETE FROM transaction_links")
    conn.execute("DELETE FROM annotations WHERE transaction_id IN ('t2', 'u1')")
    _sql(conn, "UPDATE statements SET account_id = 'a1' WHERE id = 's2'")
    before = dump(conn)
    moved = _call(client, "PATCH", "/api/statements/s2", new_account=True, name="Card")
    assert _undo(client, moved["change_id"]).status_code == 200
    assert dump(conn) == before


def _add_statement(client, conn):
    _sql(conn, "INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
         "VALUES ('later', 'kotak', '1', '2026-12', 'a1')")


def _delete_and_put_back(client, conn):
    _call(client, "DELETE", "/api/statements/s2")
    _call(client, "POST", "/api/statements/bin/s2/put-back")


def _move_another_and_back(client, conn):
    """A statement with nothing to pair: moving it leaves the others' transactions alone."""
    _call(client, "PATCH", "/api/statements/s9", new_account=True, name="Card")
    _call(client, "PATCH", "/api/statements/s9", account_id="a9")


@pytest.mark.parametrize("since", [
    _add_statement,
    lambda c, conn: _call(c, "DELETE", "/api/statements/s2"),
    lambda c, conn: _sql(conn, "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, "
                         "raw_description) VALUES ('new', 's1', '2026-10-30', 5, 'debit', 'CHAI')"),
    lambda c, conn: _call(c, "PATCH", "/api/statements/s1", new_account=True, name="Card"),
], ids=["added", "deleted", "a payment added", "moved"])
def test_a_move_is_not_undone_once_the_statements_are_not_as_it_left_them(app, since):
    client, conn = app
    _overlap(conn)
    moved = _call(client, "PATCH", "/api/statements/s2", account_id="a1")
    since(client, conn)
    there = dump(conn)
    _refused(client, moved["change_id"], MOVED_SINCE)
    assert dump(conn) == there and _copies(conn) <= 1


@pytest.mark.parametrize("since", [_delete_and_put_back, _move_another_and_back], ids=["put back", "moved and back"])
def test_what_was_done_and_taken_back_again_does_not_stand_in_the_way(app, since):
    client, conn = app
    _overlap(conn)
    if since is _move_another_and_back:  # its statements are there before the first move
        _sql(conn, "INSERT INTO accounts (id, bank_name) VALUES ('a9', 'sbi')")
        _sql(conn, "INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
             "VALUES ('s9', 'sbi', '1', '2026-12', 'a9'), ('s8', 'sbi', '1', '2026-11', 'a9')")
        _sql(conn, "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
             "VALUES ('z', 's9', '2026-12-01', 3, 'debit', 'CHAI')")
    moved = _call(client, "PATCH", "/api/statements/s2", account_id="a1")
    since(client, conn)
    assert _undo(client, moved["change_id"]).status_code == 200
    assert _copies(conn) == 2


def test_a_later_move_that_was_undone_does_not_stand_in_the_way(app):
    client, conn = app
    before = dump(conn)
    first = _call(client, "PATCH", "/api/statements/s2", account_id="a1")["change_id"]
    second = _call(client, "PATCH", "/api/statements/s2", new_account=True, name="Card")
    assert _undo(client, second["change_id"]).status_code == 200
    assert _undo(client, first).status_code == 200
    assert dump(conn) == before


def test_start_over_undone_queues_the_matching_again(app, embedded):
    client, conn = app
    cleared = _call(client, "DELETE", "/api/statements/s1/data")
    assert embedded == []
    assert _undo(client, cleared["change_id"]).status_code == 200
    assert sorted(embedded) == ["t1", "t2", "t3", "u1"]  # u1 is the other side of t2's pair


def test_start_over_and_move_are_not_undone_while_sorting(app):
    client, conn = app
    cleared = _call(client, "DELETE", "/api/statements/s1/data")
    moved = _call(client, "PATCH", "/api/statements/s2", account_id="a1")
    _sql(conn, "INSERT INTO annotation_jobs (id, kind, status) VALUES ('j', 'annotate', 'running')")
    for change in (cleared, moved):
        _refused(client, change["change_id"], "being categorised right now")


def test_putting_a_statement_back_is_the_undo_of_its_delete(app, monkeypatch):
    client, conn = app
    deleted = _call(client, "DELETE", "/api/statements/s1")
    listed = client.get("/api/changes").json()[0]
    assert listed["summary"].startswith("Deleted ") and listed["transactions"] == 4
    assert listed["undo_until"] == client.get("/api/statements/bin").json()[0]["kept_until"]
    back = _call(client, "POST", "/api/statements/bin/s1/put-back")
    assert (back["put_back"], back["payments"], back["change_id"]) == ("s1", 4, deleted["change_id"])
    assert client.get("/api/changes").json()[0]["status"] == "reverted"
    assert client.post("/api/statements/bin/s1/put-back").status_code == 404


def test_a_statement_deleted_before_the_list_was_cleared_can_still_be_put_back(app):
    client, conn = app
    _call(client, "DELETE", "/api/statements/s1")
    conn.execute("DELETE FROM change_sets")
    conn.commit()
    assert _call(client, "POST", "/api/statements/bin/s1/put-back")["change_id"] is None


def test_undoing_a_delete_queues_the_sort_that_was_waiting(app, monkeypatch):
    queued = []
    monkeypatch.setattr(
        "finance_copilot.api.routes.annotations.enqueue_annotation_job",
        lambda conn, statement_id, **kw: queued.append(statement_id))
    client, conn = app
    _sql(conn, "INSERT INTO annotation_jobs (id, kind, status, statement_id) VALUES ('j', 'annotate', 'queued', 's1')")
    deleted = _call(client, "DELETE", "/api/statements/s1")
    assert _undo(client, deleted["change_id"]).status_code == 200
    assert queued == ["s1"]


def test_undoing_a_close_or_a_reopen_is_noted_in_the_months_history(app):
    client, conn = app
    _closed(client, conn)
    reopened = _call(client, "POST", "/api/months/2026-10/reopen")
    snapshot_is_back = _undo(client, reopened["change_id"])
    assert snapshot_is_back.status_code == 200, snapshot_is_back.text
    assert client.get("/api/months/2026-10").json()["state"] == "closed"
    assert _values(conn, "SELECT event FROM month_events ORDER BY id") == [("close",), ("reopen",), ("close",)]


def test_a_reopen_is_not_undone_when_a_payment_of_the_month_has_arrived(app):
    client, conn = app
    _closed(client, conn)
    reopened = _call(client, "POST", "/api/months/2026-10/reopen")
    _sql(conn, "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
         "VALUES ('new', 's1', '2026-10-30', 5, 'debit', 'CHAI')")
    _refused(client, reopened["change_id"], "Close October 2026 again")


def test_what_a_policy_decided_is_part_of_its_change(app):
    client, conn = app
    made = _policy(client, conn)
    assert made["resolved"] >= 1
    detail = client.get(f"/api/changes/{made['change_id']}").json()
    assert any(row["transaction_id"] == "t4" and row["again"] for row in detail["rows"])


def test_a_payment_that_arrives_after_a_policy_goes_back_to_review_when_it_is_undone(app):
    client, conn = app
    made = _policy(client, conn)
    _sql(conn, "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, "
         "counterparty_key) VALUES ('t9', 's1', '2026-10-20', 40, 'debit', 'UPI/RAVI KUMAR/123450000009/UPI', "
         "'RAVI KUMAR')")
    _sql(conn, *("INSERT INTO annotations (id, transaction_id, category, confidence, source) "
                 "VALUES ('n9', 't9', 'Transport', 0.9, 'policy')",))
    assert _undo(client, made["change_id"]).status_code == 200
    assert one(conn, "SELECT confidence FROM annotations WHERE transaction_id = 't9'") == settings.rag_defer_confidence_cap


def test_what_a_rule_teaches_is_part_of_applying_it(app, monkeypatch):
    client, conn = app

    from finance_copilot.db.connection import write_transaction

    def decides_again(own, ids, candidates, record):
        with write_transaction(own), record(own):
            own.execute("UPDATE annotations SET confidence = 0.99 WHERE transaction_id IN ('t3', 't4')")
        return []

    monkeypatch.setattr("finance_copilot.pipeline.annotate.reevaluate_after_teaching", decides_again)
    _sql(conn, "UPDATE user_rules SET category_id = ? WHERE id = 'r1'", category_id(conn, "Health"))
    conn.execute(*label("t4", "Shopping", category_id=category_id(conn, "Shopping")))
    conn.execute("UPDATE annotations SET source = 'llm' WHERE transaction_id = 't3'")
    conn.commit()
    before = dump(conn)
    applied = _call(client, "POST", "/api/rules/r1/apply")
    assert one(conn, "SELECT confidence FROM annotations WHERE transaction_id = 't4'") == 0.99
    assert _undo(client, applied["change_id"]).status_code == 200
    assert dump(conn) == before


def test_apply_rule_counts_are_taken_back(app):
    client, conn = app
    _sql(conn, "UPDATE user_rules SET category_id = ? WHERE id = 'r1'", category_id(conn, "Health"))
    applied = _call(client, "POST", "/api/rules/r1/apply")
    assert one(conn, "SELECT SUM(corrected) FROM feedback_stats") == 1
    _undo(client, applied["change_id"])
    assert one(conn, "SELECT COALESCE(SUM(corrected), 0) FROM feedback_stats") == 0


@pytest.mark.parametrize("call", [
    ("DELETE", "/api/groups/nope"), ("PATCH", "/api/people/nope"), ("DELETE", "/api/policies/nope"),
    ("POST", "/api/rules/nope/apply"), ("DELETE", "/api/statements/nope/data"),
])
def test_a_refusal_keeps_its_status_and_records_nothing(app, call):
    client, conn = app
    assert client.request(*call, json={} if call[0] == "PATCH" else None).status_code == 404
    assert one(conn, "SELECT COUNT(*) FROM change_sets") == 0


def test_an_edit_that_changes_nothing_has_no_change(app):
    client, conn = app
    assert _call(client, "PATCH", "/api/accounts/a1", name="")["change_id"] is None
    assert _call(client, "POST", "/api/groups/g1/members", transaction_id="t1")["change_id"] is None


# --- the review of this part -------------------------------------------------------------


def _close_october(conn):
    """The month is closed, however it got there."""
    _sql(conn, "INSERT INTO month_closes (month, summary) VALUES ('2026-10', '{}')")


def _month_closed(client, conn, change_id):
    there = dump(conn)
    response = _undo(client, change_id)
    assert response.status_code == 409, response.text
    assert "October 2026 is closed" in response.json()["detail"]
    assert dump(conn) == there


def test_a_move_is_not_undone_into_a_month_closed_since(app):
    client, conn = app
    moved = _call(client, "PATCH", "/api/statements/s2", account_id="a1")
    _close_october(conn)
    _month_closed(client, conn, moved["change_id"])


def test_a_move_that_paired_nothing_is_not_undone_into_a_month_closed_since(app):
    client, conn = app
    conn.execute("DELETE FROM transaction_links")
    conn.execute("DELETE FROM annotations WHERE transaction_id IN ('t2', 'u1')")
    _sql(conn, "UPDATE transactions SET amount = amount + 1 WHERE statement_id = 's2'")  # nothing to pair with
    moved = _call(client, "PATCH", "/api/statements/s2", account_id="a1")
    assert one(conn, "SELECT COUNT(*) FROM transaction_links") == 0
    _close_october(conn)
    _month_closed(client, conn, moved["change_id"])


def test_a_move_does_not_bring_a_duplicate_back_into_a_closed_month(app):
    client, conn = app
    conn.execute("DELETE FROM transaction_links")
    conn.execute("DELETE FROM annotations WHERE transaction_id IN ('t2', 'u1', 'u2')")
    conn.execute("DELETE FROM transactions WHERE statement_id = 's2'")
    _overlap(conn)
    _sql(conn, "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
         "VALUES ('n1', 's2', '2026-11-20', 9, 'debit', 'LATER')")
    moved = _call(client, "PATCH", "/api/statements/s2", account_id="a1")
    assert moved["rows_already_there"] == 1 and not moved["statement_deleted"]
    _close_october(conn)
    _month_closed(client, conn, moved["change_id"])


def test_start_over_undone_after_a_sort_gives_the_users_labels_back(app):
    client, conn = app
    conn.execute("UPDATE annotations SET source = 'manual', confidence = 1 WHERE transaction_id = 't1'")
    conn.commit()
    cleared = _call(client, "DELETE", "/api/statements/s1/data")
    conn.execute(*label("t1", "Health", "llm", 0.5, category_id=category_id(conn, "Health")))
    conn.execute(*label("t3", "Health", "manual", 1.0, category_id=category_id(conn, "Health")))
    conn.commit()
    assert _undo(client, cleared["change_id"]).status_code == 200
    assert _values(conn, "SELECT transaction_id, category, source FROM annotations "
                   "WHERE transaction_id IN ('t1', 't3') ORDER BY 1") == [
        ("t1", "Shopping", "manual"), ("t3", "Health", "manual")]


def test_a_move_whose_work_was_edited_since_is_not_half_undone(app):
    client, conn = app
    _overlap(conn)
    moved = _call(client, "PATCH", "/api/statements/s2", account_id="a1")
    assert one(conn, "SELECT user_note FROM transactions WHERE id = 't1'") == "mine"
    _call(client, "PUT", "/api/transactions/t1/note", note="edited")
    there = dump(conn)
    assert _undo(client, moved["change_id"]).status_code == 409
    assert dump(conn) == there


def test_a_move_that_remembers_nothing_is_not_undone(app):
    client, conn = app
    moved = _call(client, "PATCH", "/api/statements/s2", account_id="a1")
    assert "left_as" not in one(conn, "SELECT input_json FROM change_sets WHERE id = ?", moved["change_id"])
    _sql(conn, "UPDATE change_sets SET remember_json = NULL WHERE id = ?", moved["change_id"])
    _refused(client, moved["change_id"], MOVED_SINCE)


def test_moving_to_an_account_that_is_not_there_is_a_404(app):
    client, _ = app
    response = client.patch("/api/statements/s2", json={"account_id": "nope"})
    assert (response.status_code, response.json()["detail"]) == (404, "Account not found")


@pytest.mark.parametrize("action, data", [
    ("delete_statement", {"statement_id": "s1"}),
    ("move_statement", {"statement_id": "s2", "account_id": "a1"}),
])
def test_proposing_saves_no_restore_point(app, monkeypatch, action, data):
    client, conn = app
    conn.execute("DELETE FROM transaction_links")
    conn.execute("DELETE FROM annotations WHERE transaction_id IN ('t2', 'u1', 'u2')")
    conn.execute("DELETE FROM transactions WHERE statement_id = 's2'")
    _overlap(conn)  # moving s2 would leave nothing of it
    saved = []
    monkeypatch.setattr(
        "finance_copilot.actions.write_statements.create_restore_point", lambda *a, **kw: saved.append(1))
    assert changes.propose(conn, action, data)[1]
    assert saved == []


def test_a_reopen_is_not_undone_while_the_month_is_not_ready(app, monkeypatch):
    client, conn = app
    _closed(client, conn)
    reopened = _call(client, "POST", "/api/months/2026-10/reopen")
    monkeypatch.setenv("FC_TODAY", "2026-10-15")  # the figures stay, the month is not over
    assert client.get("/api/months/2026-10").json()["state"] == "open"
    _refused(client, reopened["change_id"], "Close October 2026 again")


def test_a_snapshot_with_other_keys_than_todays_can_still_be_put_back(app):
    client, conn = app
    _closed(client, conn)
    stored = json.loads(one(conn, "SELECT summary FROM month_closes"))
    stored["figures"]["verdict"]["from_another_version"] = 1
    stored["figures"]["breakdown"].pop("total")
    _sql(conn, "UPDATE month_closes SET summary = ?", json.dumps(stored))
    reopened = _call(client, "POST", "/api/months/2026-10/reopen")
    response = _undo(client, reopened["change_id"])
    assert response.status_code == 200, response.text


def test_undoing_a_policy_keeps_older_changes_up_to_date(app):
    client, conn = app
    first = _policy(client, conn)
    second = _call(client, "POST", "/api/policies", max_amount=1, category="Shopping")
    _sql(conn, "INSERT INTO user_rules (id, pattern, category_id) VALUES ('rv', 'ravi', ?)",
         category_id(conn, "Health"))
    assert _undo(client, second["change_id"]).status_code == 200
    assert one(conn, "SELECT source FROM annotations WHERE transaction_id = 't4'") == "user_rule"
    # What the older change says it left is what is there now.
    assert one(conn, "SELECT json_extract(after_json, '$.source') FROM change_log "
               "WHERE change_set_id = ? AND table_name = 'annotations' AND transaction_id = 't4'",
               first["change_id"]) == "user_rule"
    assert _undo(client, first["change_id"]).json()["left"] == []
    assert one(conn, "SELECT COUNT(*) FROM annotations WHERE transaction_id = 't4'") == 0


def test_undoing_an_applied_rule_looks_again_at_what_rested_on_it(app, monkeypatch):
    client, conn = app
    seen = []
    monkeypatch.setattr("finance_copilot.pipeline.annotate.reevaluate_after_undo",
                        lambda conn, taught, since, restored: seen.append(restored))
    _sql(conn, "UPDATE user_rules SET category_id = ? WHERE id = 'r1'", category_id(conn, "Health"))
    applied = _call(client, "POST", "/api/rules/r1/apply")
    assert _undo(client, applied["change_id"]).status_code == 200
    assert seen == [["t1"]]


@pytest.mark.parametrize("path", ["apply", "undo"])
def test_embedding_after_an_answer_uses_a_connection_of_its_own(app, monkeypatch, path):
    client, conn = app
    used = []
    monkeypatch.setattr("finance_copilot.pipeline.embed.embed_transactions", lambda c, ids: used.append(c))
    if path == "apply":
        _sql(conn, "UPDATE user_rules SET category_id = ? WHERE id = 'r1'", category_id(conn, "Health"))
        _call(client, "POST", "/api/rules/r1/apply")
    else:
        cleared = _call(client, "DELETE", "/api/statements/s1/data")
        assert _undo(client, cleared["change_id"]).status_code == 200
    assert len(used) == 1 and used[0] is not conn
    with pytest.raises(sqlite3.ProgrammingError):
        used[0].execute("SELECT 1")  # and it is closed afterwards


def test_dismissing_a_suggestion_about_a_missing_category_is_a_404(app):
    client, _ = app
    response = client.post(
        "/api/categories/tidy-up/dismiss", json={"keep_id": "u_cafes", "merge_id": "nope"})
    assert response.status_code == 404, response.text


def _fails(monkeypatch, name, times):
    """Make pipeline.annotate.`name` fail `times` times, then work. The calls made."""
    from finance_copilot.pipeline import annotate

    real, calls = getattr(annotate, name), []

    def failing(*args, **kwargs):
        calls.append(1)
        if len(calls) <= times:
            raise sqlite3.OperationalError("database is locked")
        return real(*args, **kwargs)

    monkeypatch.setattr(annotate, name, failing)
    return calls


@pytest.mark.parametrize("times, failed", [(0, False), (1, False), (2, True)])
@pytest.mark.parametrize("edit", ["create", "update", "delete"])
def test_a_policy_says_when_deciding_again_failed(app, monkeypatch, edit, times, failed):
    client, conn = app
    policy = None if edit == "create" else _policy(client, conn)["id"]
    calls = _fails(monkeypatch, "reevaluate_after_policy_change", times)
    if edit == "create":
        answer = _policy(client, conn)
    elif edit == "update":
        answer = _call(client, "PATCH", f"/api/policies/{policy}", category="Shopping")
    else:
        answer = _call(client, "DELETE", f"/api/policies/{policy}")
    assert answer["reevaluation_failed"] is failed and answer["change_id"]
    assert len(calls) == min(times + 1, 2)


@pytest.mark.parametrize("times, failed", [(0, False), (1, False), (99, True)])
def test_an_applied_rule_says_when_deciding_again_failed(app, monkeypatch, times, failed):
    client, conn = app
    _sql(conn, "UPDATE user_rules SET category_id = ? WHERE id = 'r1'", category_id(conn, "Health"))
    _fails(monkeypatch, "reevaluate_after_teaching", times)
    assert _call(client, "POST", "/api/rules/r1/apply")["reevaluation_failed"] is failed


@pytest.mark.parametrize("route, method, path, body", [
    ("groups", "POST", "/api/groups", {"name": "Trip"}),
    ("groups", "PATCH", "/api/groups/g2", {"name": "Q"}),
    ("people", "POST", "/api/people", {"name": "Ravi"}),
    ("people", "PATCH", "/api/people/pe1", {"name": "Q"}),
    ("rules", "POST", "/api/rules", {"pattern": "chai", "category": "Shopping"}),
    ("rules", "PATCH", "/api/rules/r2", {"enabled": False}),
    ("policies", "POST", "/api/policies", {"max_amount": 100, "category": "Transport"}),
    ("policies", "PATCH", "/api/policies/{policy}", {"max_amount": 90}),
    ("accounts", "PATCH", "/api/accounts/a1", {"name": "Q"}),
])
def test_what_is_gone_when_the_answer_is_read_back_is_a_404(app, monkeypatch, route, method, path, body):
    client, conn = app
    if "{policy}" in path:
        path = path.format(policy=_policy(client, conn)["id"])
    reader = {"groups": "get_group", "people": "get_person", "rules": "get_user_rule",
              "policies": "get_policy", "accounts": "get_account"}[route]
    monkeypatch.setattr(f"finance_copilot.api.routes.{route}.{reader}", lambda conn, found: None)
    response = TestClient(client.app, raise_server_exceptions=False).request(method, path, json=body)
    assert response.status_code == 404, response.text


def _summary(client) -> str:
    return client.get("/api/changes").json()[0]["summary"]


def test_no_summary_holds_a_long_number(app):
    client, conn = app
    _sql(conn, "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
         "VALUES ('q', 's1', '2026-10-12', 30, 'debit', 'NEFT-501000123456789-RENT')")
    _call(client, "POST", "/api/groups/g2/members", transaction_id="q")
    assert "501000123456789" not in _summary(client) and "··6789" in _summary(client)
    _call(client, "POST", "/api/groups", name="Loan 123456789")
    assert _summary(client) == "Made the group Loan ··6789"
    _call(client, "POST", "/api/groups", name="Year 12345678")
    assert _summary(client) == "Made the group Year 12345678"


def test_a_statement_is_named_with_its_days_in_brackets(app):
    client, _ = app
    for method, path, body, words in (
        ("PATCH", "/api/statements/s2", {"account_id": "a1"},
         "Moved HDFC ··8877 (1 Oct to 30 Nov) to Kotak ··2233"),
        ("DELETE", "/api/statements/s1/data", {}, "Started over with Kotak ··2233 (1 Oct to 30 Nov)"),
        ("DELETE", "/api/statements/s1", {}, "Deleted Kotak ··2233 (1 Oct to 30 Nov), 4 transactions"),
    ):
        _call(client, method, path, **body)
        assert _summary(client) == words


def test_the_policy_is_called_the_rule_for_small_payments_to_people(app):
    client, conn = app
    policy = _policy(client, conn)["id"]
    assert _summary(client) == "Added the rule for small payments to people, filed under Transport"
    _call(client, "PATCH", f"/api/policies/{policy}", enabled=False)
    assert _summary(client) == "Switched off the rule for small payments to people"
    _call(client, "PATCH", f"/api/policies/{policy}", max_amount=90)
    assert _summary(client) == "Changed the rule for small payments to people"
    _call(client, "DELETE", f"/api/policies/{policy}")
    assert _summary(client) == "Deleted the rule for small payments to people"


@pytest.mark.skipif(sys.version_info < (3, 11), reason="needs Connection.serialize")
def test_a_ledger_in_memory_with_vectors_is_copied(tmp_path):
    from finance_copilot.db.connection import get_connection
    from finance_copilot.db.restore_points import write_copy

    conn = ledger(":memory:")
    conn.execute("INSERT INTO vec_items (transaction_id, embedding) VALUES ('t1', ?)",
                 (struct.pack("768f", *[0.5] * 768),))
    conn.commit()
    write_copy(conn, tmp_path / "copy.db")
    copy = get_connection(str(tmp_path / "copy.db"))
    assert [tuple(r) for r in copy.execute("SELECT transaction_id, length(embedding) FROM vec_items")] == [
        ("t1", 768 * 4)]
    assert dump(copy) == dump(conn)
    copy.close()
    conn.close()


def test_a_statement_with_no_transactions_moves_and_is_kept(app):
    client, conn = app
    _sql(conn, "INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id) "
         "VALUES ('empty', 'kotak', '1', '2026-12', 'a1')")
    moved = _call(client, "PATCH", "/api/statements/empty", new_account=True, name="Card")
    assert not moved["statement_deleted"] and moved["account_label"] == "Card"
