"""The statement bin: a deleted statement goes away whole and comes back whole."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest
from test_data_routes import file_db  # noqa: F401

from finance_copilot.db.queries.statement_bin import list_bin

FIXTURES = Path(__file__).parent / "fixtures"

# What a put-back has to reproduce, row for row. The bin and the job list are bookkeeping.
TABLES = (
    "accounts", "statements", "transactions", "annotations", "embedding_meta", "transaction_links",
    "transfer_unpaired", "transaction_group_members", "transaction_groups", "people", "import_layouts",
    "month_closes", "payee_names",
)


def _dump(conn) -> dict:
    out = {t: sorted((tuple(r) for r in conn.execute(f"SELECT * FROM {t}")), key=repr) for t in TABLES}
    if _has_vec(conn):
        out["vec_items"] = sorted(tuple(r) for r in conn.execute("SELECT transaction_id, embedding FROM vec_items"))
    return out


def _has_vec(conn) -> bool:
    try:
        conn.execute("SELECT vec_version()")
        return True
    except sqlite3.OperationalError:
        return False


def _statement(conn, sid, account, month="2026-10", sha=None):
    conn.execute(
        "INSERT INTO statements (id, bank_name, parser_version, statement_month, file_sha256, account_ref, account_id, "
        "period_start, period_end, rows_in_file, rows_added) "
        "SELECT ?, bank_name, '1', ?, ?, account_ref, id, ?, ?, 5, 5 FROM accounts WHERE id = ?",
        (sid, month, sha or f"sha-{sid}", f"{month}-01", f"{month}-28", account),
    )


def _txn(conn, tid, sid, day="2026-10-10", amount=100.0, dc="debit", text="SHOP", balance=None):
    conn.execute(
        "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, running_balance) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)", (tid, sid, day, amount, dc, text, balance))


def _label(conn, tid, category="Shopping", source="manual"):
    from finance_copilot.db.queries.categories import resolve_category_ids

    conn.execute(
        "INSERT INTO annotations (id, transaction_id, category, category_id, tags, confidence, source) "
        "VALUES (?, ?, ?, ?, '[\"x\"]', 0.9, ?)",
        (f"ann-{tid}", tid, category, resolve_category_ids(conn, category, None)[0], source))


@pytest.fixture
def rich(file_db):  # noqa: F811
    """Two accounts. s1 (kotak, all of its account) holds one payment of every kind of attachment;
    s2 (hdfc) holds the other sides."""
    from finance_copilot.config import current_embedding_dim
    from finance_copilot.db.queries.app_settings import _set, apply_llm_config
    from finance_copilot.db.queries.embeddings import ensure_vec_dimension, upsert_embedding
    from finance_copilot.pipeline.pairing import pair_transfers_locked

    client, conn, tmp = file_db
    # Every ledger the app has opened holds its choice of models. Without one a restore makes
    # it, by looking for Ollama, and the size of the vectors then depends on the machine.
    _set(conn, "llm_provider", "none")
    _set(conn, "embedding_provider", "none")
    apply_llm_config(conn)
    conn.execute("INSERT INTO accounts (id, bank_name, account_ref, name) VALUES ('a1', 'kotak', '1111222233', 'Salary')")
    conn.execute("INSERT INTO accounts (id, bank_name, account_ref) VALUES ('a2', 'hdfc', '9999888877')")
    conn.execute("INSERT INTO import_layouts (signature, mapping, account_id) VALUES ('sig', '{}', 'a1')")
    _statement(conn, "s1", "a1")
    _statement(conn, "s2", "a2")
    _txn(conn, "t1", "s1", text="SHOP ONE", balance=900.10)
    _txn(conn, "t2", "s1", text="TO OWN ACCOUNT", amount=5000.0)
    _txn(conn, "t3", "s1", text="DINNER", amount=600.33)
    _txn(conn, "t4", "s1", text="ONCE PAIRED", amount=70.0)
    _txn(conn, "u2", "s2", text="FROM OWN ACCOUNT", amount=5000.0, dc="credit", day="2026-10-11")
    _txn(conn, "u3", "s2", text="PAID BACK", amount=300.0, dc="credit", day="2026-10-12")
    _txn(conn, "u4", "s2", text="STRANGER", amount=70.0, dc="credit")
    conn.execute("UPDATE transactions SET user_note = 'my note', display_name = 'My shop' WHERE id = 't1'")
    conn.execute("UPDATE transactions SET review_snoozed_at = '2026-10-20 10:00:00' WHERE id = 't4'")
    _label(conn, "t1")
    _label(conn, "t3", "Food & Dining")
    assert pair_transfers_locked(conn) == [("t2", "u2")]
    conn.execute("INSERT INTO transaction_links (id, txn_a, txn_b, link_type, note) VALUES ('l3', 't3', 'u3', 'reimbursement', 'half')")
    conn.execute("INSERT INTO transfer_unpaired (txn_a, txn_b) VALUES ('t4', 'u4')")
    conn.execute("INSERT INTO people (id, name) VALUES ('p1', 'Asha')")
    conn.execute("INSERT INTO transaction_groups (id, name) VALUES ('g1', 'Dinner')")
    conn.execute(
        "INSERT INTO transaction_group_members (group_id, transaction_id, txn_type, people, labels) "
        "VALUES ('g1', 't3', 'split', '[\"p1\"]', '[\"food\"]')")
    if _has_vec(conn):
        # The size this machine's model uses: going back to a point clears vectors of any other.
        ensure_vec_dimension(conn)
        upsert_embedding(conn, "t1", [0.123456789] * current_embedding_dim(), "some-model", "hash")
    conn.commit()
    return client, conn, tmp


# The change that deleted each statement, so that it can be put back: by its undo, as in the app.
_DELETED: dict[str, str] = {}


def _delete(client, sid):
    response = client.delete(f"/api/statements/{sid}")
    assert response.status_code == 200, response.text
    _DELETED[sid] = response.json()["change_id"]
    return response.json()


def _put_back(client, sid):
    return client.post(f"/api/changes/{_DELETED[sid]}/undo")


def _bin_ids(conn):
    return [b["statement_id"] for b in list_bin(conn)]


class TestPutBack:
    def test_the_ledger_is_row_for_row_what_it_was(self, rich):
        client, conn, _ = rich
        before = _dump(conn)
        _delete(client, "s1")
        during = _dump(conn)
        assert {r[0] for r in during["transactions"]} == {"u2", "u3", "u4"}
        assert during["annotations"] == [] and during["transaction_links"] == [] and during["transfer_unpaired"] == []
        assert [r[0] for r in during["accounts"]] == ["a2"]

        response = _put_back(client, "s1")
        assert response.status_code == 200, response.text
        answer = response.json()
        assert (answer["restored"], answer["already_there"], answer["groups_missing"], answer["left"]) == (4, 0, 0, [])
        assert _dump(conn) == before
        assert _bin_ids(conn) == []

    def test_the_restore_point_is_the_second_way_back(self, rich):
        client, conn, _ = rich
        before = _dump(conn)
        point = _delete(client, "s1")["restore_point"]
        assert client.post(f"/api/data/restore-points/{point['id']}/restore").status_code == 200
        assert _dump(conn) == before

    @pytest.mark.parametrize("back", [("s1", "s2"), ("s2", "s1")])
    @pytest.mark.parametrize("gone", [("s1", "s2"), ("s2", "s1")])
    def test_two_linked_statements_come_back_in_either_order(self, rich, gone, back):
        client, conn, _ = rich
        before = _dump(conn)
        for sid in gone:
            _delete(client, sid)
        assert conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0] == 0
        for sid in back:
            assert _put_back(client, sid).status_code == 200
        assert _dump(conn) == before

    def test_the_list_names_the_statement_and_never_shows_the_account_number(self, rich):
        client, conn, _ = rich
        _delete(client, "s2")
        (item,) = list_bin(conn)
        assert (item["account_label"], item["span"], item["payments"]) == ("HDFC ··8877", "Oct 2026", 3)
        assert item["deleted_at"] < item["kept_until"]
        assert "9999888877" not in json.dumps(item) + client.get("/api/changes").text

    def test_it_stays_thirty_days(self, rich):
        client, conn, _ = rich
        _delete(client, "s1")
        conn.execute("UPDATE statement_bin SET deleted_at = datetime('now', '-29 days')")
        conn.commit()
        assert _bin_ids(conn) == ["s1"]
        conn.execute("UPDATE statement_bin SET deleted_at = datetime('now', '-30 days', '-1 minute')")
        conn.commit()
        assert _bin_ids(conn) == []
        assert _put_back(client, "s1").status_code == 409
        _delete(client, "s2")  # the next delete empties what has expired
        assert [r[0] for r in conn.execute("SELECT statement_id FROM statement_bin")] == ["s2"]

    def test_delete_everything_empties_the_bin(self, rich):
        client, conn, _ = rich
        _delete(client, "s1")
        assert client.post("/api/data/delete-all").status_code == 200
        assert conn.execute("SELECT COUNT(*) FROM statement_bin").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM transfer_unpaired").fetchone()[0] == 0

    def test_deleting_and_putting_back_twice(self, rich):
        client, conn, _ = rich
        before = _dump(conn)
        for _ in range(2):
            _delete(client, "s1")
            assert _put_back(client, "s1").status_code == 200
        assert _dump(conn) == before
        assert _put_back(client, "s1").status_code == 409

    def test_a_pair_the_delete_made_possible_is_taken_back(self, rich):
        """Two credits fit one debit, so nothing pairs. Deleting one leaves a clear pair;
        putting it back makes it unclear again, as it was."""
        client, conn, _ = rich
        conn.execute("INSERT INTO accounts (id, bank_name, account_ref) VALUES ('a3', 'sbi', '5555444433')")
        _statement(conn, "s3", "a3")
        _txn(conn, "d", "s2", text="TO OWN", amount=42.0)
        _txn(conn, "c1", "s1", text="IN", amount=42.0, dc="credit")
        _txn(conn, "c3", "s3", text="IN", amount=42.0, dc="credit")
        _label(conn, "c3", source="llm")
        conn.commit()
        before = _dump(conn)
        _delete(client, "s1")
        assert conn.execute("SELECT COUNT(*) FROM annotations WHERE source = 'pair'").fetchone()[0] == 2
        assert _put_back(client, "s1").status_code == 200
        assert _dump(conn) == before


class TestTheLedgerMovedOn:
    def test_a_partner_the_user_sorted_since_keeps_their_label(self, rich):
        client, conn, _ = rich
        _delete(client, "s1")
        _label(conn, "u2", "Income")
        conn.commit()
        assert _put_back(client, "s1").status_code == 200
        assert tuple(conn.execute("SELECT source, category FROM annotations WHERE transaction_id = 'u2'").fetchone()) == (
            "manual", "Income")
        assert not conn.execute("SELECT 1 FROM annotations WHERE transaction_id = 't2'").fetchone()  # to sort
        assert [r[0] for r in conn.execute("SELECT id FROM transaction_links")] == ["l3"]

    def test_a_group_a_person_and_a_category_changed_since(self, rich):
        from finance_copilot.db.queries.categories import add_subcategory, merge_subcategory

        client, conn, _ = rich
        food = conn.execute("SELECT category_id FROM annotations WHERE transaction_id = 't3'").fetchone()[0]
        old, new = add_subcategory(conn, food, "Zz old"), add_subcategory(conn, food, "Zz new")
        conn.execute("UPDATE annotations SET subcategory = 'Zz old', subcategory_id = ? WHERE transaction_id = 't3'", (old["id"],))
        conn.execute("INSERT INTO transaction_groups (id, name) VALUES ('g2', 'Trip')")
        conn.execute("INSERT INTO transaction_group_members (group_id, transaction_id, txn_type) VALUES ('g2', 't1', 'event')")
        conn.commit()
        _delete(client, "s1")
        merge_subcategory(conn, old["id"], new["id"])
        conn.commit()
        assert client.delete("/api/people/p1").status_code in (200, 204)
        assert client.delete("/api/groups/g2").status_code in (200, 204)

        assert _put_back(client, "s1").json()["groups_missing"] == 1
        label = conn.execute("SELECT subcategory, subcategory_id FROM annotations WHERE transaction_id = 't3'").fetchone()
        assert tuple(label) == ("Zz old", None)
        people = conn.execute("SELECT people FROM transaction_group_members WHERE transaction_id = 't3'").fetchone()[0]
        assert json.loads(people) == ["Asha"]

    def test_a_renamed_category_comes_back_with_its_new_name(self, rich):
        from finance_copilot.db.queries.categories import add_subcategory, rename_subcategory

        client, conn, _ = rich
        food = conn.execute("SELECT category_id FROM annotations WHERE transaction_id = 't3'").fetchone()[0]
        sub = add_subcategory(conn, food, "Zz old")
        conn.execute("UPDATE annotations SET subcategory = 'Zz old', subcategory_id = ? WHERE transaction_id = 't3'", (sub["id"],))
        conn.commit()
        _delete(client, "s1")
        rename_subcategory(conn, sub["id"], "Zz new")
        conn.commit()
        _put_back(client, "s1")
        assert conn.execute("SELECT subcategory FROM annotations WHERE transaction_id = 't3'").fetchone()[0] == "Zz new"

    def test_vectors_of_another_size_are_left_behind(self, rich):
        client, conn, _ = rich
        if not _has_vec(conn):
            pytest.skip("sqlite-vec is not available")
        _delete(client, "s1")
        conn.execute("DROP TABLE vec_items")
        conn.execute("CREATE VIRTUAL TABLE vec_items USING vec0(transaction_id TEXT PRIMARY KEY, embedding FLOAT[16])")
        conn.commit()
        assert _put_back(client, "s1").status_code == 200
        assert conn.execute("SELECT COUNT(*) FROM embedding_meta").fetchone()[0] == 0


class TestClosedMonths:
    @staticmethod
    def _close(conn, month):
        conn.execute("INSERT INTO month_closes (month, summary) VALUES (?, '{}')", (month,))
        conn.commit()

    def test_a_statement_of_a_closed_month_is_not_deleted_and_takes_no_restore_point(self, rich):
        client, conn, _ = rich
        self._close(conn, "2026-10")
        assert client.delete("/api/statements/s1").status_code == 409
        assert client.get("/api/data/restore-points").json() == []
        assert _bin_ids(conn) == []

    def test_a_month_closed_since_refuses_the_put_back_and_names_it(self, rich):
        client, conn, _ = rich
        before = _dump(conn)
        _delete(client, "s1")
        self._close(conn, "2026-10")
        during = _dump(conn)
        response = _put_back(client, "s1")
        assert response.status_code == 409
        assert response.json()["detail"] == "October 2026 is closed. Reopen it to put this statement back."
        assert _dump(conn) == during and _bin_ids(conn) == ["s1"]
        conn.execute("DELETE FROM month_closes")
        conn.commit()
        assert _put_back(client, "s1").status_code == 200
        assert _dump(conn) == before

    def test_a_partner_in_a_month_closed_since_refuses_too(self, rich):
        """The pair would change the closed month's figures."""
        client, conn, _ = rich
        conn.execute("UPDATE transactions SET txn_date = '2026-11-01' WHERE id = 'u2'")
        conn.commit()
        _delete(client, "s1")
        self._close(conn, "2026-11")
        response = _put_back(client, "s1")
        assert response.status_code == 409 and "November 2026" in response.json()["detail"]

    def test_a_restore_point_brings_back_a_closed_month_still_locked(self, rich):
        client, conn, _ = rich
        self._close(conn, "2026-10")
        point = client.post("/api/data/delete-all").json()["restore_point"]
        assert client.post(f"/api/data/restore-points/{point['id']}/restore").status_code == 200
        with pytest.raises(sqlite3.IntegrityError, match="month_closed"):
            conn.execute("DELETE FROM transactions WHERE id = 't1'")


class TestAddedAgain:
    """Through the real upload route, with the real fixtures."""

    @pytest.fixture(autouse=True)
    def _no_model(self, monkeypatch):
        """An upload sorts what it added; here that must not reach a model on this machine."""
        from finance_copilot.config import settings

        monkeypatch.setattr(settings, "llm_provider", "none")
        monkeypatch.setattr(settings, "embedding_provider", "none")

    @staticmethod
    def _upload(client, name):
        with open(FIXTURES / name, "rb") as f:
            return client.post("/api/statements/upload", files={"file": (name, f, "application/pdf")})

    def test_the_same_file_can_be_added_again_and_the_old_copy_waits(self, file_db):  # noqa: F811
        client, conn, _ = file_db
        first = self._upload(client, "sample_statement.pdf").json()
        txn = conn.execute("SELECT id FROM transactions ORDER BY rowid LIMIT 1").fetchone()[0]
        client.put(f"/api/transactions/{txn}/note", json={"note": "mine"})
        before = _dump(conn)
        _delete(client, first["id"])
        again = self._upload(client, "sample_statement.pdf")
        assert again.status_code == 200, again.text

        response = _put_back(client, first["id"])
        assert response.status_code == 409 and response.json()["code"] == "already_added"
        assert _bin_ids(conn) == [first["id"]]

        _delete(client, again.json()["id"])
        assert _put_back(client, first["id"]).status_code == 200
        assert _dump(conn) == before
        assert _bin_ids(conn) == [again.json()["id"]]

    def test_payments_an_overlapping_file_brought_since_are_not_doubled(self, file_db):  # noqa: F811
        client, conn, _ = file_db
        whole = "SELECT txn_date, amount, debit_credit, running_balance FROM transactions ORDER BY 1, 2, 3, 4"
        october = self._upload(client, "sample_statement.pdf").json()
        conn.execute("UPDATE transactions SET user_note = 'note ' || running_balance")
        conn.commit()
        _delete(client, october["id"])
        overlap = self._upload(client, "sample_statement_overlap.pdf").json()
        result = _put_back(client, october["id"])
        assert result.status_code == 200, result.text
        assert result.json()["already_there"] > 0
        rows = [tuple(r) for r in conn.execute(whole)]
        assert len(rows) == len(set(rows))
        # One account, and the notes made before the delete are on the copies that stayed.
        assert conn.execute("SELECT COUNT(*) FROM accounts").fetchone()[0] == 1
        carried = conn.execute(
            "SELECT COUNT(*) FROM transactions WHERE statement_id = ? AND user_note IS NOT NULL", (overlap["id"],)
        ).fetchone()[0]
        assert carried == result.json()["already_there"]
        counts = conn.execute("SELECT rows_added FROM statements WHERE id = ?", (october["id"],)).fetchone()[0]
        assert counts == result.json()["restored"]

    def test_a_statement_with_nothing_left_to_bring_is_refused(self, rich):
        client, conn, _ = rich
        _delete(client, "s2")
        conn.execute("INSERT INTO accounts (id, bank_name, account_ref) VALUES ('new', 'hdfc', '9999888877')")
        _statement(conn, "other", "new")
        for tid, amount, day, text in (("x2", 5000.0, "2026-10-11", "FROM OWN ACCOUNT"),
                                       ("x3", 300.0, "2026-10-12", "PAID BACK"), ("x4", 70.0, "2026-10-10", "STRANGER")):
            _txn(conn, tid, "other", amount=amount, day=day, text=text, dc="credit")
        conn.commit()
        during = _dump(conn)
        response = _put_back(client, "s2")
        assert response.status_code == 409 and response.json()["code"] == "nothing_new"
        assert _dump(conn) == during and _bin_ids(conn) == ["s2"]

    def test_payments_held_twice_before_the_delete_come_back_twice(self, rich):
        client, conn, _ = rich
        _statement(conn, "s1b", "a1")
        _txn(conn, "t1b", "s1b", text="SHOP ONE", balance=900.10)
        conn.commit()
        before = _dump(conn)
        _delete(client, "s1")
        assert _put_back(client, "s1").json()["already_there"] == 0
        assert _dump(conn) == before


class TestSorting:
    @pytest.mark.parametrize("kind", ["annotate", "reembed"])
    def test_a_put_back_waits_for_a_running_job(self, rich, kind):
        client, conn, _ = rich
        _delete(client, "s1")
        conn.execute("INSERT INTO annotation_jobs (id, status, kind) VALUES ('j', 'running', ?)", (kind,))
        conn.commit()
        assert _put_back(client, "s1").status_code == 409
        assert _bin_ids(conn) == ["s1"]

    def test_a_sort_that_was_waiting_waits_again(self, rich, monkeypatch):
        from finance_copilot.api.routes.annotations import runner

        client, conn, _ = rich
        monkeypatch.setattr(runner, "wake", lambda: None)
        conn.execute("INSERT INTO annotation_jobs (id, status, statement_id) VALUES ('j', 'queued', 's1')")
        conn.commit()
        _delete(client, "s1")
        assert conn.execute("SELECT COUNT(*) FROM annotation_jobs").fetchone()[0] == 0
        _put_back(client, "s1")
        assert tuple(conn.execute("SELECT status, statement_id FROM annotation_jobs").fetchone()) == ("queued", "s1")


class TestSampleData:
    def test_a_real_statement_is_not_put_back_beside_sample_data(self, rich):
        client, conn, _ = rich
        _delete(client, "s1")
        _delete(client, "s2")
        assert client.post("/api/data/demo").status_code == 200
        response = _put_back(client, "s1")
        assert response.status_code == 409 and response.json()["code"] == "sample_data"
        assert conn.execute("SELECT COUNT(*) FROM transactions WHERE id = 't1'").fetchone()[0] == 0
        # Removing the sample empties the ledger and forgets the list of changes, all but
        # the deletes that are the way back to the person's own statements.
        assert client.delete("/api/data/demo").status_code == 200
        assert [c["id"] for c in client.get("/api/changes").json()] == [_DELETED["s2"], _DELETED["s1"]]
        assert _put_back(client, "s1").status_code == 200
        assert _put_back(client, "s2").status_code == 200

    def test_removing_the_sample_takes_its_deleted_statements_too(self, file_db):  # noqa: F811
        client, conn, _ = file_db
        client.post("/api/data/demo")
        sid = conn.execute("SELECT id FROM statements LIMIT 1").fetchone()[0]
        _delete(client, sid)
        assert client.delete("/api/data/demo").status_code == 200
        assert _bin_ids(conn) == []


def test_every_statement_of_the_sample_ledger_survives_a_round_trip(file_db):  # noqa: F811
    client, conn, _ = file_db
    client.post("/api/data/demo")
    before = _dump(conn)
    for sid in [r[0] for r in conn.execute("SELECT id FROM statements")]:
        _delete(client, sid)
        assert _put_back(client, sid).status_code == 200
        assert _dump(conn) == before, sid


def test_a_move_that_leaves_nothing_of_the_statement_saves_a_restore_point(rich):
    client, conn, _ = rich
    _statement(conn, "dup", "a2")
    _txn(conn, "dup1", "dup", text="SHOP ONE", balance=900.10)
    conn.commit()
    assert client.patch("/api/statements/dup", json={"account_id": "a1"}).json()["statement_deleted"] is True
    assert [p["reason"] for p in client.get("/api/data/restore-points").json()] == ["move_statement"]
