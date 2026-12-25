"""Restore points: what is saved, when, what is kept, and going back to one."""
from __future__ import annotations

import shutil
import sqlite3
import threading
import time
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone

import pytest
from test_data_routes import CANARY, _restore, _seed_txn, _txn_ids, file_db  # noqa: F401

from finance_copilot.changes import replacing
from finance_copilot.db import restore_points
from finance_copilot.db.connection import get_connection
from finance_copilot.db.lifecycle import reconcile_database
from finance_copilot.db.queries.statement_bin import list_bin


def _points(client) -> list[dict]:
    response = client.get("/api/data/restore-points")
    assert response.status_code == 200
    return response.json()


def _go_back(client, point_id: str):
    return client.post(f"/api/data/restore-points/{point_id}/restore")


def _files(tmp) -> list[str]:
    folder = tmp / "restore-points"
    return sorted(p.name for p in folder.iterdir()) if folder.is_dir() else []


@pytest.fixture
def no_room(monkeypatch):
    """Every attempt to save a copy fails, as on a full disk."""
    def full(*_args):
        raise sqlite3.OperationalError("database or disk is full")

    monkeypatch.setattr(restore_points, "write_copy", full)


class TestGoingBack:
    def test_a_deleted_statement_comes_back_from_the_point_its_delete_took(self, file_db):  # noqa: F811
        client, conn, _ = file_db
        _seed_txn(conn, "t1")
        response = client.delete("/api/statements/s1")
        assert response.status_code == 200, response.text
        point = response.json()["restore_point"]
        assert _txn_ids(conn) == set()
        assert (point["reason"], point["statements"], point["payments"]) == ("delete_statement", 1, 1)
        assert point["label"].startswith("Before deleting ")
        assert _points(client) == [point]

        back = _go_back(client, point["id"])
        assert back.status_code == 200, back.text
        assert _txn_ids(conn) == {"t1"}
        assert list_bin(conn) == []  # the point is from before the delete

    def test_everything_deleted_comes_back(self, file_db):  # noqa: F811
        client, conn, _ = file_db
        _seed_txn(conn, "t1")
        point = client.post("/api/data/delete-all").json()["restore_point"]
        assert _txn_ids(conn) == set()
        assert _go_back(client, point["id"]).json()["transactions"] == 1
        assert _txn_ids(conn) == {"t1"}

    def test_going_back_can_itself_be_reversed(self, file_db):  # noqa: F811
        client, conn, _ = file_db
        _seed_txn(conn, "t1")
        first = client.post("/api/data/delete-all").json()["restore_point"]
        _seed_txn(conn, "later")
        second = _go_back(client, first["id"]).json()["restore_point"]
        assert _txn_ids(conn) == {"t1"}
        assert _go_back(client, second["id"]).status_code == 200
        assert _txn_ids(conn) == {"later"}

    def test_the_live_ledger_stays_in_wal_and_carries_no_marker(self, file_db):  # noqa: F811
        client, conn, _ = file_db
        _seed_txn(conn, "t1")
        point = client.post("/api/data/delete-all").json()["restore_point"]
        _go_back(client, point["id"])
        assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        assert not conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'restore_point'").fetchone()

    def test_a_point_uploaded_as_a_backup_works_too(self, file_db):  # noqa: F811
        client, conn, tmp = file_db
        _seed_txn(conn, "t1")
        point = client.post("/api/data/delete-all").json()["restore_point"]
        payload = (tmp / "restore-points" / f"{point['id']}.db").read_bytes()
        assert _restore(client, payload).status_code == 200
        assert _txn_ids(conn) == {"t1"}
        assert not conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'restore_point'").fetchone()

    @pytest.mark.parametrize("point_id", ["20260101-000000-000000", "finance"])
    def test_an_unknown_point_is_a_404(self, file_db, point_id):  # noqa: F811
        client, _, tmp = file_db
        assert _go_back(client, point_id).status_code == 404
        assert _files(tmp) == []

    @pytest.mark.parametrize("point_id", ["../finance", "..", "", "20260101-000000-000000/../../finance"])
    def test_an_id_never_reaches_outside_the_folder(self, file_db, point_id):  # noqa: F811
        _, _, tmp = file_db
        restore_points.folder().mkdir()
        assert (tmp / "finance.db").exists()
        assert restore_points.restore_point_path(point_id) is None

    def test_a_damaged_point_is_refused_and_changes_nothing(self, file_db):  # noqa: F811
        client, conn, tmp = file_db
        _seed_txn(conn, "t1")
        point = client.post("/api/data/delete-all").json()["restore_point"]
        path = tmp / "restore-points" / f"{point['id']}.db"
        path.write_bytes(path.read_bytes()[:4096] + b"\0" * 8192)
        assert _go_back(client, point["id"]).status_code == 422
        assert _txn_ids(conn) == set()
        assert len(_files(tmp)) == 1

    @pytest.mark.parametrize("status", ["queued", "running"])
    def test_refused_while_a_job_waits_or_runs(self, file_db, status):  # noqa: F811
        client, conn, tmp = file_db
        _seed_txn(conn, "t1")
        point = client.post("/api/data/delete-all").json()["restore_point"]
        conn.execute("INSERT INTO annotation_jobs (id, status, kind) VALUES ('j', ?, 'annotate')", (status,))
        conn.commit()
        assert _go_back(client, point["id"]).status_code == 409
        assert len(_files(tmp)) == 1  # refused before a copy is made

    def test_a_sort_running_when_the_point_was_taken_goes_back_in_line(self, file_db):  # noqa: F811
        client, conn, _ = file_db
        _seed_txn(conn, "t1")
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month) VALUES ('s2', 't', '1', '2026-02')")
        conn.execute("INSERT INTO annotation_jobs (id, status, statement_id) VALUES ('j', 'running', 's2')")
        conn.commit()
        point = client.delete("/api/statements/s1").json()["restore_point"]
        conn.execute("UPDATE annotation_jobs SET status = 'completed'")
        conn.commit()
        assert _go_back(client, point["id"]).status_code == 200
        assert conn.execute("SELECT status FROM annotation_jobs WHERE id = 'j'").fetchone()[0] == "queued"

    def test_blocked_in_demo_mode(self, file_db, monkeypatch):  # noqa: F811
        from finance_copilot.config import settings

        client, _, _ = file_db
        monkeypatch.setattr(settings, "demo_mode", True)
        assert _go_back(client, "20260101-000000-000000").status_code == 403


class TestTheKey:
    def test_no_point_holds_the_api_key_and_going_back_keeps_the_current_one(self, file_db):  # noqa: F811
        from finance_copilot.db.queries.app_settings import get_llm_config

        client, conn, tmp = file_db
        client.put("/api/config/llm", json={"llm_provider": "openai", "llm_api_key": CANARY})
        _seed_txn(conn, "t1")
        point = client.delete("/api/statements/s1").json()["restore_point"]
        assert _files(tmp) == [f"{point['id']}.db"]  # no -wal, -shm or partial beside it
        assert CANARY.encode() not in (tmp / "restore-points" / f"{point['id']}.db").read_bytes()

        client.put("/api/config/llm", json={"llm_provider": "openai", "llm_api_key": "sk-current"})
        restored = _go_back(client, point["id"])
        assert restored.status_code == 200
        assert get_llm_config(conn, include_secret=True)["llm_api_key"] == "sk-current"
        for file in (tmp / "restore-points").iterdir():
            assert b"sk-current" not in file.read_bytes()

    def test_after_deleting_everything_going_back_brings_no_key(self, file_db):  # noqa: F811
        client, conn, _ = file_db
        client.put("/api/config/llm", json={"llm_provider": "openai", "llm_api_key": CANARY})
        point = client.post("/api/data/delete-all").json()["restore_point"]
        _go_back(client, point["id"])
        assert not conn.execute("SELECT 1 FROM app_settings WHERE key = 'llm_api_key'").fetchone()

    def test_the_files_are_for_the_owner_only(self, file_db):  # noqa: F811
        import os

        if os.name == "nt":
            pytest.skip("POSIX permissions")
        client, _, tmp = file_db
        client.post("/api/data/delete-all")
        folder = tmp / "restore-points"
        assert folder.stat().st_mode & 0o077 == 0
        assert all(f.stat().st_mode & 0o077 == 0 for f in folder.iterdir())


class TestNoPointNoAction:
    @pytest.mark.parametrize("call", [
        lambda c: c.delete("/api/statements/s1"),
        lambda c: c.post("/api/data/delete-all"),
        lambda c: c.post("/api/embeddings/reembed"),
    ], ids=["statement", "everything", "matching"])
    def test_the_action_does_not_run(self, file_db, no_room, call):  # noqa: F811
        client, conn, tmp = file_db
        _seed_txn(conn, "t1")
        conn.execute("INSERT INTO embedding_meta (id, transaction_id, model_version) VALUES ('e', 't1', 'm')")
        conn.commit()
        response = call(client)
        assert response.status_code == 409  # not a 5xx: the page shows the reason of a refusal only
        assert response.json()["code"] == "restore_point_failed"
        assert "disk is full" in response.json()["detail"]
        assert _txn_ids(conn) == {"t1"}
        assert conn.execute("SELECT COUNT(*) FROM embedding_meta").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM annotation_jobs").fetchone()[0] == 0
        assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert _files(tmp) == []

    def test_a_restore_does_not_run(self, file_db, monkeypatch):  # noqa: F811
        client, conn, _ = file_db
        backup = client.get("/api/data/backup").content
        _seed_txn(conn, "t1")
        (restore_points.folder()).write_text("a file where the folder should go")
        response = _restore(client, backup)
        assert response.status_code == 409
        assert _txn_ids(conn) == {"t1"}


class TestRetention:
    @staticmethod
    def _make(monkeypatch, conn, ages_in_days: list[int], **kwargs) -> list[str]:
        """Points taken this many days ago, in this order."""
        today = datetime.now(timezone.utc)
        made = []
        for age in ages_in_days:
            monkeypatch.setattr(restore_points, "_now", lambda age=age: today - timedelta(days=age))
            made.append(restore_points.create_restore_point(conn, reason="test", label="Test", **kwargs)["id"])
        monkeypatch.setattr(restore_points, "_now", lambda: today)
        return made

    def test_the_last_ten_are_kept(self, file_db, monkeypatch):  # noqa: F811
        _, conn, _ = file_db
        made = self._make(monkeypatch, conn, [12 - i for i in range(12)])
        assert [p["id"] for p in restore_points.list_restore_points()] == made[::-1][:10]

    def test_older_than_thirty_days_go_but_three_always_stay(self, file_db, monkeypatch):  # noqa: F811
        _, conn, _ = file_db
        made = self._make(monkeypatch, conn, [50, 45, 40, 35])
        restore_points.prune_restore_points()
        assert [p["id"] for p in restore_points.list_restore_points()] == made[::-1][:3]
        made += self._make(monkeypatch, conn, [29, 2])
        restore_points.prune_restore_points()
        assert [p["id"] for p in restore_points.list_restore_points()] == [made[5], made[4], made[3]]

    def test_the_point_being_restored_is_not_the_one_cleaned_up(self, file_db, monkeypatch):  # noqa: F811
        client, conn, _ = file_db
        _seed_txn(conn, "t1")
        oldest = self._make(monkeypatch, conn, [20 - i for i in range(10)])[0]
        assert _go_back(client, oldest).status_code == 200
        assert _txn_ids(conn) == {"t1"}
        assert oldest in {p["id"] for p in _points(client)}

    def test_old_pre_restore_files_and_strangers_are_left_alone(self, file_db, monkeypatch):  # noqa: F811
        _, conn, tmp = file_db
        (tmp / "pre-restore-20260101-000000.db").write_bytes(b"theirs")
        restore_points.folder().mkdir()
        (restore_points.folder() / "notes.db").write_bytes(b"theirs")
        (restore_points.folder() / "20260101-000000-000000.partial").write_bytes(b"a crash left this")
        self._make(monkeypatch, conn, [12 - i for i in range(12)])
        assert (tmp / "pre-restore-20260101-000000.db").read_bytes() == b"theirs"
        assert "notes.db" in _files(tmp)
        assert not any(".partial" in f for f in _files(tmp))
        assert "notes" not in {p["id"] for p in restore_points.list_restore_points()}

    def test_startup_cleans_up(self, file_db, monkeypatch):  # noqa: F811
        _, conn, _ = file_db
        self._make(monkeypatch, conn, [20, 19, 18, 17])
        later = datetime.now(timezone.utc) + timedelta(days=60)
        monkeypatch.setattr(restore_points, "_now", lambda: later)
        reconcile_database(conn)
        assert len(restore_points.list_restore_points()) == 3


class TestDeletingTheSavedCopies:
    def _with_copies(self, client, tmp):
        first = client.post("/api/data/delete-all").json()["restore_point"]
        _go_back(client, first["id"])
        for name in ("pre-restore-20260101-000000.db", "pre-restore-20260101-000000.db-wal",
                     "pre-restore-notes.db", "mine.db"):
            (tmp / name).write_bytes(b"x")
        (restore_points.folder() / "holiday.db").write_bytes(b"x")

    def test_unticked_keeps_every_copy_and_adds_one(self, file_db):  # noqa: F811
        client, _, tmp = file_db
        self._with_copies(client, tmp)
        before = len(_points(client))
        done = client.post("/api/data/delete-all", json={}).json()
        assert done["restore_point"] and done["copies_left"] == []
        assert len(_points(client)) == before + 1
        assert (tmp / "pre-restore-20260101-000000.db").exists()

    def test_ticked_leaves_no_copy_and_only_the_apps_own_files_go(self, file_db):  # noqa: F811
        client, conn, tmp = file_db
        _seed_txn(conn, "t1")
        self._with_copies(client, tmp)
        assert _txn_ids(conn) == {"t1"}
        done = client.post("/api/data/delete-all", json={"delete_saved_copies": True})
        assert done.status_code == 200
        assert done.json()["restore_point"] is None and done.json()["copies_left"] == []
        assert _points(client) == [] and client.get("/api/statements").json() == []
        assert _txn_ids(conn) == set()
        assert {p.name for p in restore_points.folder().iterdir()} == {"holiday.db"}
        assert not list(tmp.glob("pre-restore-2*"))
        assert (tmp / "pre-restore-notes.db").exists() and (tmp / "mine.db").exists()

    def test_no_file_still_holds_a_payment(self, file_db):  # noqa: F811
        client, conn, tmp = file_db
        _seed_txn(conn, "t1", desc="UPI/CANARY-PAYEE/8812")
        text = b"CANARY-PAYEE"
        self._with_copies(client, tmp)
        holds = lambda: [p.name for p in tmp.rglob("*") if p.is_file() and text in p.read_bytes()]  # noqa: E731
        assert holds()
        client.post("/api/data/delete-all", json={"delete_saved_copies": True})
        assert holds() == []

    def test_a_refused_wipe_keeps_the_copies(self, file_db):  # noqa: F811
        client, conn, tmp = file_db
        self._with_copies(client, tmp)
        before = _points(client)
        conn.execute("INSERT INTO annotation_jobs (id, status) VALUES ('j', 'running')")
        conn.commit()
        assert client.post("/api/data/delete-all", json={"delete_saved_copies": True}).status_code == 409
        assert _points(client) == before

    def test_a_copy_that_will_not_go_is_named(self, file_db, monkeypatch):  # noqa: F811
        client, _, tmp = file_db
        self._with_copies(client, tmp)
        monkeypatch.setattr(restore_points, "_remove", lambda path: None)
        left = client.post("/api/data/delete-all", json={"delete_saved_copies": True}).json()["copies_left"]
        assert "pre-restore-20260101-000000.db" in left and len(left) >= 3


class TestMatchingMemory:
    @staticmethod
    def _with_vector(conn, size: int):
        try:
            conn.execute("SELECT vec_version()")
        except sqlite3.OperationalError:
            pytest.skip("sqlite-vec is not available")
        from finance_copilot.db.queries.embeddings import upsert_embedding

        _seed_txn(conn, "t1")
        conn.execute("DROP TABLE vec_items")
        conn.execute(
            f"CREATE VIRTUAL TABLE vec_items USING vec0(transaction_id TEXT PRIMARY KEY, embedding FLOAT[{size}])")
        upsert_embedding(conn, "t1", [0.5] * size, "old-model", "hash")
        conn.commit()

    def test_a_rebuild_saves_a_point_first(self, file_db, monkeypatch):  # noqa: F811
        from finance_copilot.api.routes import embeddings

        client, conn, _ = file_db
        monkeypatch.setattr(embeddings, "_run_reembed_job", lambda job_id: None)
        self._with_vector(conn, 768)
        assert client.post("/api/embeddings/reembed").status_code == 202
        assert [p["reason"] for p in _points(client)] == ["rebuild_matching"]

    def test_with_nothing_to_lose_none_is_saved(self, file_db, monkeypatch):  # noqa: F811
        from finance_copilot.api.routes import embeddings

        client, _, _ = file_db
        monkeypatch.setattr(embeddings, "_run_reembed_job", lambda job_id: None)
        assert client.post("/api/embeddings/reembed").status_code == 202
        assert _points(client) == []

    def test_clearing_it_at_startup_for_another_model_saves_one(self, file_db):  # noqa: F811
        from finance_copilot.db.lifecycle import _fit_vector_table

        client, conn, tmp = file_db
        self._with_vector(conn, 16)
        _fit_vector_table(conn, after_restore=False)
        assert conn.execute("SELECT COUNT(*) FROM embedding_meta").fetchone()[0] == 0
        (point,) = _points(client)
        assert point["reason"] == "clear_matching"
        copy = shutil.copy(tmp / "restore-points" / f"{point['id']}.db", tmp / "look.db")
        with get_connection(str(copy)) as saved:
            assert saved.execute("SELECT COUNT(*) FROM vec_items").fetchone()[0] == 1

    def test_without_a_point_the_memory_is_kept_and_nothing_rebuilds_over_it(self, file_db, no_room, monkeypatch):  # noqa: F811
        import threading

        from finance_copilot.api.routes.embeddings import refresh_stale_embeddings_in_background
        from finance_copilot.db.lifecycle import _fit_vector_table

        _, conn, _ = file_db
        self._with_vector(conn, 16)
        conn.execute("INSERT INTO annotations (id, transaction_id, category, source) VALUES ('a', 't1', 'Shopping', 'manual')")
        conn.commit()
        _fit_vector_table(conn, after_restore=False)
        refresh_stale_embeddings_in_background()
        for thread in threading.enumerate():
            if thread.name == "embedding-refresh":
                thread.join(10)
        assert conn.execute("SELECT COUNT(*) FROM vec_items").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM annotation_jobs").fetchone()[0] == 0

    def test_a_payment_deleted_while_the_model_works_does_not_fail_the_rebuild(self, file_db, monkeypatch):  # noqa: F811
        from finance_copilot.pipeline import embed

        _, conn, _ = file_db
        self._with_vector(conn, 768)
        _seed_txn(conn, "t2")
        for txn in ("t1", "t2"):
            conn.execute(
                "INSERT INTO annotations (id, transaction_id, category, source) VALUES (?, ?, 'Shopping', 'manual')",
                (f"a-{txn}", txn))
        conn.commit()

        def vectors(texts, *_args, **_kwargs):
            conn.execute("DELETE FROM annotations WHERE transaction_id = 't2'")
            conn.execute("DELETE FROM transactions WHERE id = 't2'")
            conn.commit()
            return [[0.1] * 768 for _ in texts]

        monkeypatch.setattr(embed, "get_embeddings_batch", vectors)
        assert embed.refresh_embeddings(conn)["embedded"] == 1


CANARY_PAYEE, CANARY_KEY = b"CANARY-PAYEE", b"sk-CANARY-KEY"


@contextmanager
def _another_program(conn, tmp, holding: str):
    """A second connection that keeps the cleanup from finishing: "writer" takes the
    write lock as VACUUM starts, "reader" holds a read from before the delete."""
    other = sqlite3.connect(tmp / "finance.db", check_same_thread=False)
    conn.execute("PRAGMA busy_timeout=50")
    if holding == "reader":
        other.execute("BEGIN")
        other.execute("SELECT COUNT(*) FROM transactions").fetchone()
    else:
        def lock_at_vacuum(sql):
            if sql == "VACUUM" and not other.in_transaction:
                other.execute("BEGIN IMMEDIATE")

        conn.set_trace_callback(lock_at_vacuum)
    try:
        yield other
    finally:
        conn.set_trace_callback(None)
        other.close()


def _delete_everything(client, *, copies: bool = True):
    done = client.post("/api/data/delete-all", json={"delete_saved_copies": copies})
    assert done.status_code == 200, done.text
    return done.json()


def _marker(tmp):
    return tmp / restore_points.CLEANUP_MARKER


def _startup(tmp) -> None:
    with closing(get_connection(str(tmp / "finance.db"))) as conn:
        reconcile_database(conn)
    # Start-up looks for stale vectors on its own thread and connection. A test that reads
    # the files next waits for it: its close removes the -wal file from under the reader.
    for thread in threading.enumerate():
        if thread.name == "embedding-refresh":
            thread.join(timeout=30)
            assert not thread.is_alive(), "the embedding refresh of start-up did not end"


def _holding(tmp) -> dict[str, list[str]]:
    return {
        text.decode(): [p.name for p in tmp.rglob("*") if p.is_file() and text in p.read_bytes()]
        for text in (CANARY_PAYEE, CANARY_KEY)
    }


NOWHERE = {CANARY_PAYEE.decode(): [], CANARY_KEY.decode(): []}


class TestAWipeThatCannotCleanUp:
    """Once the wipe has committed, the answer stays a success whatever the cleanup
    meets, and what it could not clear is cleared at the next start."""

    @pytest.mark.parametrize("holding", ["writer", "reader"])
    def test_it_answers_says_so_and_leaves_a_note_for_the_next_start(self, file_db, holding):  # noqa: F811
        client, conn, tmp = file_db
        _seed_txn(conn, "t1")
        _delete_everything(client, copies=False)  # leaves a copy to remove
        _seed_txn(conn, "t2", desc="UPI/CANARY-PAYEE/1")
        with _another_program(conn, tmp, holding):
            done = _delete_everything(client)
        assert done["traces_left"] is True and done["copies_left"] == []
        assert _txn_ids(conn) == set() and _points(client) == []
        assert _marker(tmp).read_bytes() == b""  # nothing personal in the note

    def test_a_clean_delete_says_nothing_is_left_and_drops_an_old_note(self, file_db):  # noqa: F811
        client, conn, tmp = file_db
        _seed_txn(conn, "t1")
        assert _delete_everything(client)["traces_left"] is False
        assert not _marker(tmp).exists()
        _marker(tmp).touch()
        assert _delete_everything(client, copies=False)["traces_left"] is False
        assert not _marker(tmp).exists()

    def test_with_the_copies_kept_there_is_nothing_to_promise(self, file_db):  # noqa: F811
        client, conn, tmp = file_db
        _seed_txn(conn, "t1")
        with _another_program(conn, tmp, "writer"):
            done = _delete_everything(client, copies=False)
        assert done["traces_left"] is False and not _marker(tmp).exists()

    @pytest.mark.parametrize("holding", ["writer", "reader"])
    def test_after_the_next_start_no_file_holds_the_payee_or_the_key(self, file_db, holding):  # noqa: F811
        client, conn, tmp = file_db
        client.put("/api/config/llm", json={"llm_api_key": CANARY_KEY.decode()})
        for i in range(400):  # enough for the ledger's pages to have moved about
            _seed_txn(conn, f"t{i}", desc=f"UPI/CANARY-PAYEE/{i:04d}/payment to a shop with a longish name")
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
        assert all(_holding(tmp).values())
        with _another_program(conn, tmp, holding):
            assert _delete_everything(client)["traces_left"] is True
        conn.close()
        _startup(tmp)
        assert _holding(tmp) == NOWHERE
        assert not _marker(tmp).exists()

    @pytest.mark.parametrize("lock", ["BEGIN IMMEDIATE", "BEGIN"])
    def test_while_the_other_program_is_still_there_the_note_stays_and_start_goes_on(self, file_db, lock):  # noqa: F811
        _, conn, tmp = file_db
        _seed_txn(conn, "t1")
        _marker(tmp).touch()
        with closing(sqlite3.connect(tmp / "finance.db")) as other:
            other.execute(lock)
            other.execute("SELECT COUNT(*) FROM transactions").fetchone()
            if lock == "BEGIN":
                _seed_txn(conn, "t2")  # the reader is now behind, so the log cannot be emptied
            waited = time.monotonic()
            restore_points.finish_pending_cleanup(conn)
            assert time.monotonic() - waited < 3
        assert _marker(tmp).exists()
        assert conn.execute("PRAGMA busy_timeout").fetchone()[0] == 5000
        restore_points.finish_pending_cleanup(conn)
        assert not _marker(tmp).exists()

    def test_a_restore_does_not_run_the_start_up_cleanup(self, file_db):  # noqa: F811
        _, conn, tmp = file_db
        _marker(tmp).touch()
        reconcile_database(conn, after_restore=True)
        assert _marker(tmp).exists()

class TestARestoreAndADeleteTogether:
    LEFT_BY_A_KILLED_RESTORE = ("", "-wal", "-shm", "-journal")

    def test_an_upload_left_behind_goes_with_the_saved_copies(self, file_db):  # noqa: F811
        client, _, tmp = file_db
        left = [tmp / f"restore-upload-k3j9.db{suffix}" for suffix in self.LEFT_BY_A_KILLED_RESTORE]
        for path in (*left, tmp / "restore-mine.db"):
            path.write_bytes(b"x")
        client.post("/api/data/delete-all")
        assert all(p.exists() for p in left)
        done = client.post("/api/data/delete-all", json={"delete_saved_copies": True})
        assert done.json()["copies_left"] == []
        assert not any(p.exists() for p in left)
        assert (tmp / "restore-mine.db").exists()

    @pytest.mark.parametrize("source", ["backup", "restore point"])
    def test_delete_all_waits_its_turn(self, file_db, monkeypatch, source):  # noqa: F811
        """A delete that removed the file a restore is reading would leave the restore
        copying an empty database over the ledger."""
        from finance_copilot.api.routes import data

        client, conn, tmp = file_db
        _seed_txn(conn, "t1")
        backup = client.get("/api/data/backup").content
        point = client.post("/api/data/delete-all").json()["restore_point"]
        validate, seen = data._validate_backup, []

        def delete_meanwhile(path):
            validate(path)
            refused = client.post("/api/data/delete-all", json={"delete_saved_copies": True})
            seen.append((refused.status_code, refused.json().get("detail"), path))

        monkeypatch.setattr(data, "_validate_backup", delete_meanwhile)
        done = _restore(client, backup) if source == "backup" else _go_back(client, point["id"])
        assert done.status_code == 200, done.text
        assert _txn_ids(conn) == {"t1"}
        status, detail, path = seen[0]
        assert (status, detail) == (409, replacing.BUSY_REPLACING)
        if source == "backup":
            assert path.rsplit("/", 1)[1].startswith("restore-upload-")
        # And the lock is given back.
        monkeypatch.setattr(data, "_validate_backup", validate)
        assert client.post("/api/data/delete-all").status_code == 200

    @pytest.mark.parametrize("route", ["delete-all", "restore", "restore point"])
    def test_each_is_refused_while_another_runs(self, file_db, route):  # noqa: F811

        client, conn, _ = file_db
        _seed_txn(conn, "t1")
        backup = client.get("/api/data/backup").content
        point = client.post("/api/data/delete-all").json()["restore_point"]
        _seed_txn(conn, "now")
        send = {
            "delete-all": lambda: client.post("/api/data/delete-all"),
            "restore": lambda: _restore(client, backup),
            "restore point": lambda: _go_back(client, point["id"]),
        }[route]
        with replacing.one_replacement_at_a_time():
            refused = send()
        assert (refused.status_code, refused.json()["detail"]) == (409, replacing.BUSY_REPLACING)
        assert _txn_ids(conn) == {"now"} and len(_points(client)) == 1
        assert send().status_code == 200
