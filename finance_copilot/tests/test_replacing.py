"""Nothing that decides a change or takes a permission away is lost, or comes back, because a
restore or a delete-all ran at the same time."""
from __future__ import annotations

import sqlite3
import threading
from contextlib import contextmanager

import pytest
from approval_helpers import payee_ledger
from changes_helpers import dump, label, one
from fastapi.testclient import TestClient

from finance_copilot import changes
from finance_copilot.actions import ActionError, registry
from finance_copilot.api.routes import data
from finance_copilot.changes import permissions, replacing
from finance_copilot.db import lifecycle, restore_points
from finance_copilot.db.connection import get_connection, write_transaction

AGENT = "mcp:Claude Code"
OWN = {"Origin": "http://localhost:8000"}


@pytest.fixture
def app(tmp_path, monkeypatch):
    from finance_copilot.config import settings
    from finance_copilot.main import app

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    conn = payee_ledger(path, extra=(("v1", "SHOP ONE", "SHOP ONE"),))
    for key, value in (("assistant_mode", "change"), ("assistant_token_hash", "hash")):
        conn.execute("INSERT INTO app_settings (key, value) VALUES (?, ?)", (key, value))
    conn.commit()
    yield TestClient(app, base_url="http://localhost:8000"), conn
    conn.close()


def point(conn):
    return restore_points.create_restore_point(conn, reason="x", label="x")["id"]


def go_back(client, point_id):
    return client.post(f"/api/data/restore-points/{point_id}/restore")


def propose(conn, name="add_person", data_=None):
    return changes.propose(conn, name, {"name": "Asha"} if data_ is None else data_, actor=AGENT)[1]


def granted(conn):
    return [p["action"] for p in permissions.listed(conn)]


def access(conn):
    return dict(conn.execute("SELECT key, value FROM app_settings WHERE key LIKE 'assistant_%'").fetchall())


def elsewhere(work):
    """Run `work(connection)` on another thread, as another request would; what it answered."""
    from finance_copilot.config import settings

    found: list = []

    def run():
        own = get_connection(settings.db_path)
        try:
            found.append(work(own))
        except Exception as error:  # noqa: BLE001 - the test reads it
            found.append(error)
        finally:
            own.close()

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    thread.join(timeout=20)
    assert found, "the other request never answered"
    return found[0]


def is_busy(found) -> bool:
    return isinstance(found, ActionError) and (found.code, found.message) == ("conflict", replacing.BUSY_REPLACING)


# --- the two holds ------------------------------------------------------------------------


@pytest.mark.parametrize("work", [
    lambda conn: propose(conn),
    lambda conn: changes.propose_or_apply(conn, "add_person", {"name": "B"}, actor=AGENT),
    lambda conn: changes.decide(conn, _waiting(conn), True),
    lambda conn: changes.decide(conn, _waiting(conn), False),
    lambda conn: permissions.revoke_all(conn),
    lambda conn: permissions.revoke(conn, permissions.listed(conn)[0]["id"]),
])
def test_nothing_is_decided_or_taken_away_while_the_data_is_replaced(app, work):
    _, conn = app
    propose(conn)
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    before = dump(conn), granted(conn), len(changes.waiting(conn))
    with replacing.one_replacement_at_a_time():
        assert is_busy(elsewhere(work))
    assert (dump(conn), granted(conn), len(changes.waiting(conn))) == before


def _waiting(conn):
    return changes.waiting(conn)[0]["id"]


def test_the_routes_say_it_as_before(app):
    client, conn = app
    change = propose(conn)
    with replacing.one_replacement_at_a_time():
        for found in (
            client.delete("/api/assistant/permissions", headers=OWN),
            client.post(f"/api/changes/{change}/decide", json={"approve": True}, headers=OWN),
            go_back(client, "20260101-000000-000000"),
        ):
            assert (found.status_code, found.json()["detail"]) == (409, replacing.BUSY_REPLACING)


def test_short_writes_do_not_refuse_each_other(app):
    _, conn = app
    with replacing.ledger_write(), replacing.ledger_write():
        assert elsewhere(permissions.revoke_all) == 0


def test_a_replacement_waits_for_a_write_and_gives_up_after_a_while(app, monkeypatch):
    order: list = []
    held, release = threading.Event(), threading.Event()

    def write():
        with replacing.ledger_write():
            held.set()
            release.wait(10)
            order.append("write done")

    writer = threading.Thread(target=write, daemon=True)
    writer.start()
    assert held.wait(10)
    monkeypatch.setattr(replacing, "WAIT_SECONDS", 0.05)
    with pytest.raises(ActionError) as refused:
        with replacing.one_replacement_at_a_time():
            pass
    assert is_busy(refused.value)
    # Having given up, it holds nothing back.
    assert elsewhere(permissions.revoke_all) == 0
    monkeypatch.setattr(replacing, "WAIT_SECONDS", 10)
    threading.Timer(0.1, release.set).start()
    with replacing.one_replacement_at_a_time():
        order.append("replaced")
    writer.join(timeout=10)
    assert order == ["write done", "replaced"]


def test_the_one_replacing_may_write(app):
    _, conn = app
    with replacing.one_replacement_at_a_time():
        assert permissions.revoke_all(conn) == 0


# --- during a restore -----------------------------------------------------------------------


def _during(monkeypatch, moment: str, work) -> list:
    """Run `work` on another thread at `moment` of a restore; what it answered."""
    seen: list = []
    if moment == "before the copy":
        real = data.create_restore_point

        def saved(live, **kwargs):
            made = real(live, **kwargs)
            live.commit()  # the restore gives the database up right after this
            seen.append(elsewhere(work))
            return made

        monkeypatch.setattr(data, "create_restore_point", saved)
    else:
        real = lifecycle.reconcile_database

        def reconcile(conn, **kwargs):
            seen.append(elsewhere(work))
            return real(conn, **kwargs)

        monkeypatch.setattr(lifecycle, "reconcile_database", reconcile)
    return seen


@pytest.mark.parametrize("moment", ["before the copy", "after the copy"])
def test_a_revoke_or_an_approval_during_a_restore_is_refused_not_lost(app, monkeypatch, moment):
    client, conn = app
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    saved = point(conn)
    change = propose(conn)
    revoked = _during(monkeypatch, moment, permissions.revoke_all)
    approved = _during(monkeypatch, moment, lambda own: changes.decide(own, change, True))
    assert go_back(client, saved).status_code == 200
    assert is_busy(revoked[0]) and is_busy(approved[0])
    assert granted(conn) == ["add_note"] and one(conn, "SELECT COUNT(*) FROM people") == 0


def test_a_revoke_under_way_when_a_restore_starts_stays_revoked(app):
    client, conn = app
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    saved = point(conn)
    held = threading.Event()

    def revoke():
        from finance_copilot.config import settings

        own = get_connection(settings.db_path)
        with replacing.ledger_write():
            held.set()
            threading.Event().wait(0.3)  # the restore is asked for meanwhile
            permissions.revoke_all(own)
        own.close()

    other = threading.Thread(target=revoke, daemon=True)
    other.start()
    assert held.wait(10)
    assert go_back(client, saved).status_code == 200
    other.join(timeout=10)
    assert granted(conn) == []


def test_a_restore_that_is_interrupted_leaves_access_off(app, monkeypatch):
    client, conn = app
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    saved = point(conn)

    def broken(*_args, **_kwargs):
        raise sqlite3.OperationalError("disk I/O error")

    monkeypatch.setattr(lifecycle, "reconcile_database", broken)
    with pytest.raises(sqlite3.OperationalError):
        go_back(client, saved)
    assert access(conn) == {} and granted(conn) == []


def test_access_and_permissions_go_back_together(app, monkeypatch):
    """A failure while writing them back leaves neither."""
    client, conn = app
    permissions.grant(conn, "add_note", "mcp", None)
    conn.commit()
    saved = point(conn)
    real = lifecycle.reconcile_database

    def reconcile(live, **kwargs):
        real(live, **kwargs)
        live.execute(
            "CREATE TRIGGER no_permissions BEFORE INSERT ON assistant_permissions "
            "BEGIN SELECT RAISE(ABORT, 'refused'); END")
        live.commit()

    monkeypatch.setattr(lifecycle, "reconcile_database", reconcile)
    with pytest.raises(sqlite3.IntegrityError):
        go_back(client, saved)
    assert access(conn) == {} and granted(conn) == []


# --- what takes the whole turn itself, and what runs afterwards ------------------------------


class _Restores:
    outside = True
    saves_point = True

    class Input(registry.ActionInput):
        pass

    class Output(registry.BaseModel):
        done: bool

    @staticmethod
    def describe(conn, inp, change):
        change.summary = "Replace everything"

    @staticmethod
    def perform(conn, inp, change):
        with replacing.one_replacement_at_a_time():
            permissions.revoke_all(conn)  # its own writes are not refused
            conn.execute("DELETE FROM change_log")
            conn.execute("DELETE FROM change_sets")
            conn.commit()
        return _Restores.Output(done=True)


@contextmanager
def restores():
    registry.action(
        name="test_restores", effect="write", summary="Replace everything", tier="heavy",
        destructive=True, idempotent=False)(_Restores)
    try:
        yield
    finally:
        del registry._registry["test_restores"]


def test_an_approved_action_may_take_the_whole_turn(app):
    _, conn = app
    with restores():
        change = propose(conn, "test_restores", {})
        assert changes.decide(conn, change, True).status == "applied"
    row = conn.execute("SELECT status, error FROM change_sets WHERE id = ?", (change,)).fetchone()
    assert tuple(row) == ("applied", None)


def test_the_record_is_written_while_the_data_is_being_replaced_again(app, monkeypatch):
    _, conn = app
    from finance_copilot.changes import engine

    release, taken = threading.Event(), threading.Event()

    def next_restore():
        with replacing.one_replacement_at_a_time():
            taken.set()
            release.wait(10)

    record = engine._record_outcome

    def after_a_restore_began(*args):
        threading.Thread(target=next_restore, daemon=True).start()
        assert taken.wait(10)
        try:
            record(*args)
        finally:
            release.set()

    monkeypatch.setattr(engine, "_record_outcome", after_a_restore_began)
    with restores():
        change = propose(conn, "test_restores", {})
        assert changes.decide(conn, change, True).status == "applied"
    assert one(conn, "SELECT status FROM change_sets WHERE id = ?", change) == "applied"


def test_deciding_again_that_a_restore_overtakes_writes_nothing(app, monkeypatch):
    from finance_copilot.actions import write_labels

    client, conn = app
    saved = point(conn)  # before the change, so the restored ledger does not have it
    restored: list = []
    monkeypatch.setattr(write_labels, "embed_transactions", lambda *a, **k: 0)

    def restored_meanwhile(own, taught, candidates, record):
        restored.append(go_back(client, saved).status_code)
        with write_transaction(own), record(own):
            own.execute(*label("v1", "Travel"))
        return [{"transaction_id": "v1"}]

    monkeypatch.setattr(write_labels, "reevaluate_after_teaching", restored_meanwhile)
    out, _ = changes.apply_now(
        conn, "set_category", {"transaction_ids": ["t1"], "values": {"category": "Shopping"}})
    assert restored == [200] and out.reevaluation_failed
    assert one(conn, "SELECT COUNT(*) FROM annotations") == 0 and one(conn, "SELECT COUNT(*) FROM change_sets") == 0
