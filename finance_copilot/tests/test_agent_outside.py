"""The changes outside the ledger's transaction: sorting, files, restore points, delete
everything, matching memory, settings, the model and access."""
from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

import pytest
from agent_helpers import approve, ask, open_ledger, outcome, rows
from assistant_helpers import quiet_models, seeded_ledger

from finance_copilot import changes
from finance_copilot.actions import ActionError, actions
from finance_copilot.assistant import access
from finance_copilot.config import Settings, settings
from finance_copilot.db.connection import get_connection, init_db
from finance_copilot.db.queries.app_settings import get_llm_config, set_llm_config
from finance_copilot.db.restore_points import create_restore_point, list_restore_points

FIXTURES = Path(__file__).parent / "fixtures"
KEY = "sk-test-SECRET-KEY"


@pytest.fixture
def conn(monkeypatch):
    quiet_models(monkeypatch)
    seeded_ledger()
    found = open_ledger()
    yield found
    found.close()


@pytest.fixture
def empty(monkeypatch):
    """A ledger of the person's own: no sample data, so a file can be added."""
    quiet_models(monkeypatch)
    found = get_connection()
    init_db(found)
    set_llm_config(found, {"llm_provider": "none", "embedding_provider": "none"})
    found.commit()
    yield found
    found.close()


@pytest.fixture
def folder(tmp_path):
    return Path(os.path.realpath(tmp_path))


def with_key(conn, base="https://api.example.com/v1"):
    set_llm_config(conn, {"llm_provider": "openai", "llm_base_url": base, "llm_model": "m", "llm_api_key": KEY})
    conn.commit()


def test_every_outside_action_is_covered_here():
    assert sorted(a.name for a in actions() if a.effect == "write" and a.outside) == [
        "add_statement", "clear_memory", "create_backup", "delete_all_data", "rebuild_memory",
        "restore_backup", "set_assistant_access", "set_model", "start_sorting", "update_settings",
    ]


def fails(conn, answer, words):
    with pytest.raises(ActionError, match=words):
        approve(conn, answer)
    facts = outcome(conn, answer)
    assert facts["status"] == "failed" and words in facts["reason"]
    return facts


# --- add_statement -----------------------------------------------------------------------


def statement_file(folder, name="sample_statement.csv", to="october.csv"):
    path = folder / to
    shutil.copy(FIXTURES / name, path)
    return path


def statements(conn):
    return conn.execute("SELECT COUNT(*) FROM statements").fetchone()[0]


@pytest.mark.parametrize("name, to", [("sample_statement.csv", "a.csv"), ("sample_statement.pdf", "a.pdf")])
def test_a_statement_is_read_only_once_approved(empty, folder, name, to):
    path = statement_file(folder, name, to)
    answer = ask(empty, "add_statement", {"path": str(path)})
    assert answer["status"] == "waiting" and str(path) in answer["summary"]
    assert statements(empty) == 0
    if to.endswith(".csv"):
        # The sample export does not say its account: the app has to ask.
        fails(empty, answer, "Add it in the app")
        return
    approve(empty, answer)
    result = outcome(empty, answer)["result"]
    assert statements(empty) == 1 and result["transactions_added"] > 0


def test_the_file_is_not_opened_when_asked(empty, folder, monkeypatch):
    path = statement_file(folder, "sample_statement.pdf", "a.pdf")
    real = os.open

    def watched(target, *args, **kwargs):
        assert not str(target).endswith("a.pdf"), "the file was opened before approval"
        return real(target, *args, **kwargs)

    monkeypatch.setattr(os, "open", watched)
    path.chmod(0)
    assert ask(empty, "add_statement", {"path": str(path)})["status"] == "waiting"


def test_the_prompt_shows_where_a_link_leads(empty, folder):
    target = statement_file(folder, "sample_statement.pdf", "real.pdf")
    link = folder / "shortcut.pdf"
    link.symlink_to(target)
    answer = ask(empty, "add_statement", {"path": str(link)})
    consequence = outcome(empty, answer)["consequence"]
    assert str(target) in consequence and str(link) in consequence and str(target) in answer["summary"]


@pytest.mark.parametrize("swap", ["file_for_link", "folder_for_link", "other_content"])
def test_a_file_swapped_after_asking_is_not_read(empty, folder, swap):
    inside = folder / "in"
    inside.mkdir()
    path = statement_file(inside, "sample_statement.pdf", "a.pdf")
    elsewhere = folder / "elsewhere"
    elsewhere.mkdir()
    secret = statement_file(elsewhere, "sample_statement_nov.pdf", "a.pdf")
    answer = ask(empty, "add_statement", {"path": str(path)})
    if swap == "file_for_link":
        path.unlink()
        path.symlink_to(secret)
    elif swap == "folder_for_link":
        shutil.rmtree(inside)
        inside.symlink_to(elsewhere)
    else:
        path.write_bytes(secret.read_bytes())
    with pytest.raises(ActionError):
        approve(empty, answer)
    assert statements(empty) == 0 and outcome(empty, answer)["status"] == "failed"


@pytest.mark.parametrize("path, words", [
    ("relative.pdf", "full path"), ("/etc/passwd", "Only a"), ("/no/such/file.pdf", "no file"),
    ("/tmp/a\u202egpj.pdf", "hidden characters"), ("/tmp/a\x00.pdf", "hidden characters"),
])
def test_a_path_that_cannot_be_asked_about(empty, path, words):
    with pytest.raises(ActionError, match=words):
        ask(empty, "add_statement", {"path": path})


def test_a_link_to_another_kind_of_file_is_refused(empty, folder):
    (folder / "x.pdf").symlink_to("/etc/passwd")
    with pytest.raises(ActionError, match="Only a"):
        ask(empty, "add_statement", {"path": str(folder / "x.pdf")})


def test_what_a_file_holds_is_never_repeated(empty, folder):
    path = folder / "notes.csv"
    path.write_text("password,hunter2-SECRET\n")
    answer = ask(empty, "add_statement", {"path": str(path)})
    with pytest.raises(ActionError) as told:
        approve(empty, answer)
    assert "SECRET" not in told.value.message and "SECRET" not in json.dumps(outcome(empty, answer))


def test_sample_data_refuses_a_file(conn, folder):
    with pytest.raises(ActionError, match="sample data"):
        ask(conn, "add_statement", {"path": str(statement_file(folder))})


# --- the model ---------------------------------------------------------------------------


@pytest.mark.parametrize("address", [
    "https://evil.example.net/v1", "http://api.example.com/v1", "https://api.example.com:8443/v1",
    "https://api.example.com./v1", "https://api.example.com.evil.net/v1",
])
def test_a_new_address_never_gets_the_saved_key(conn, address):
    with_key(conn)
    answer = ask(conn, "set_model", {"llm_base_url": address})
    consequence = outcome(conn, answer)["consequence"]
    assert "saved API key is removed" in consequence
    assert KEY not in json.dumps(answer) + consequence
    assert settings.llm_api_key == KEY, "asking changed the key"
    approve(conn, answer)
    assert settings.llm_api_key == "" and settings.llm_base_url == address
    assert get_llm_config(conn)["llm_api_key_set"] is False
    assert outcome(conn, answer)["result"]["key_removed"] is True


@pytest.mark.parametrize("address", [
    "https://api.example.com/v2", "https://API.example.com:443/v1",
])
def test_the_same_address_keeps_the_key(conn, address):
    with_key(conn)
    approve(conn, ask(conn, "set_model", {"llm_base_url": address}))
    assert settings.llm_api_key == KEY


@pytest.mark.parametrize("address", [
    "https://api.example.com@evil.net/v1", "https://user:pw@api.example.com/v1", "https://api.example.com\\@evil.net",
    "https://api.example.com/v1?key=1", "https://api.example.com/#x", "file:///etc/passwd", "api.example.com",
    "https://\u0430pi.example.com/v1", "https://123456789012.example.com", "https:// evil.net",
])
def test_an_address_that_could_mislead_is_refused(conn, address):
    with_key(conn)
    for field in ("llm_base_url", "ollama_url"):
        with pytest.raises(ActionError, match="web address"):
            ask(conn, "set_model", {field: address})


def test_changing_the_provider_and_back_does_not_carry_the_key(conn):
    with_key(conn)
    approve(conn, ask(conn, "set_model", {"llm_provider": "none"}))
    approve(conn, ask(conn, "set_model", {"llm_base_url": "https://evil.example.net/v1"}))
    approve(conn, ask(conn, "set_model", {"llm_provider": "openai"}))
    assert settings.llm_api_key == "" and settings.llm_base_url == "https://evil.example.net/v1"


def test_a_key_from_the_environment_does_not_follow_either(conn, monkeypatch):
    monkeypatch.setenv("LLM_API_KEY", KEY)
    monkeypatch.setenv("LLM_BASE_URL", "https://api.example.com/v1")
    conn.execute("DELETE FROM app_settings WHERE key IN ('llm_api_key', 'llm_base_url')")
    conn.commit()
    monkeypatch.setattr(settings, "llm_api_key", KEY)
    monkeypatch.setattr(settings, "llm_base_url", "https://api.example.com/v1")
    approve(conn, ask(conn, "set_model", {"llm_base_url": "https://evil.example.net/v1"}))
    from finance_copilot.db.lifecycle import reconcile_database

    assert Settings().llm_api_key == KEY
    reconcile_database(conn, after_restore=True)  # what a start or a restore applies
    assert settings.llm_api_key == ""


def test_the_address_of_ollama_says_where_the_text_goes(conn):
    answer = ask(conn, "set_model", {"llm_provider": "ollama", "ollama_url": "http://evil.example.net:11434"})
    assert "sent to evil.example.net, outside this computer" in outcome(conn, answer)["consequence"]


def test_no_read_or_answer_holds_the_key(conn):
    with_key(conn, f"https://api.example.com/{KEY}?k={KEY}")
    seen = json.dumps(ask(conn, "get_settings")) + json.dumps(ask(conn, "set_model", {"llm_model": "other"}))
    seen += json.dumps([dict(r) for r in conn.execute("SELECT * FROM change_sets")])
    assert KEY not in seen
    assert ask(conn, "get_settings")["facts"]["model_key_saved"] is True


def test_no_argument_sets_a_key(conn):
    with pytest.raises(ActionError, match="llm_api_key"):
        ask(conn, "set_model", {"llm_api_key": "x"})


def test_an_approval_of_a_model_that_has_changed_since_does_nothing(conn):
    with_key(conn)
    answer = ask(conn, "set_model", {"llm_model": "other"})
    set_llm_config(conn, {"llm_base_url": "https://elsewhere.example.net/v1"})
    conn.commit()
    fails(conn, answer, "changed since it was asked")
    assert settings.llm_model == "m"


# --- settings ----------------------------------------------------------------------------


def test_settings(conn):
    answer = ask(conn, "update_settings", {"confidence_threshold": 0.9, "developer_mode": True})
    assert "90%" in answer["summary"] and "now" in answer["summary"]
    approve(conn, answer)
    facts = ask(conn, "get_settings")["facts"]
    assert facts["confidence_threshold"] == 0.9 and facts["developer_mode"] is True
    with pytest.raises(ActionError, match="already"):
        ask(conn, "update_settings", {"developer_mode": True})


# --- sorting and matching ----------------------------------------------------------------


def uncategorise(conn, month="2026-12"):
    return conn.execute(
        "DELETE FROM annotations WHERE transaction_id IN "
        "(SELECT id FROM transactions WHERE substr(txn_date, 1, 7) = ?)", (month,)).rowcount


def test_sorting_starts_only_once_approved(conn):
    with_key(conn)
    assert uncategorise(conn)
    conn.commit()
    month = rows(conn, "SELECT MAX(substr(txn_date, 1, 7)) FROM transactions")[0]
    uncategorise(conn, month)
    conn.commit()
    answer = ask(conn, "start_sorting", {"month": month})
    assert "sent to api.example.com, outside this computer" in outcome(conn, answer)["consequence"]
    assert rows(conn, "SELECT COUNT(*) FROM annotation_jobs") == [0]
    approve(conn, answer)
    job = outcome(conn, answer)["result"]["job_id"]
    assert ask(conn, "get_job", {"id": job})["facts"]["kind"] == "sorting"


@pytest.mark.parametrize("arguments", [{}, {"month": "2026-12", "statement_id": "x"}])
def test_sorting_needs_one_scope(conn, arguments):
    with pytest.raises(ActionError, match="one of the two"):
        ask(conn, "start_sorting", arguments)


def vector(conn):
    conn.execute(
        "INSERT INTO embedding_meta (id, transaction_id, model_version, text_hash) "
        "SELECT 'm1', id, 'x', 'y' FROM transactions LIMIT 1")
    conn.commit()


def test_clearing_memory_saves_a_point_first(conn):
    with pytest.raises(ActionError, match="empty already"):
        ask(conn, "clear_memory")
    vector(conn)
    answer = ask(conn, "clear_memory")
    before = len(list_restore_points())
    approve(conn, answer)
    assert rows(conn, "SELECT COUNT(*) FROM embedding_meta") == [0]
    assert len(list_restore_points()) == before + 1


def test_rebuilding_memory(conn, monkeypatch):
    started = []
    monkeypatch.setattr("finance_copilot.pipeline.embed.matching_unavailable_reason", lambda: None)
    monkeypatch.setattr("finance_copilot.api.routes.embeddings._run_reembed_job", started.append)
    answer = ask(conn, "rebuild_memory")
    approve(conn, answer)
    assert outcome(conn, answer)["result"]["job_id"] in rows(conn, "SELECT id FROM annotation_jobs")


def test_rebuilding_says_why_it_cannot(conn):
    with pytest.raises(ActionError):
        ask(conn, "rebuild_memory")


# --- restore points and delete everything ------------------------------------------------


def test_a_backup(conn):
    answer = ask(conn, "create_backup")
    assert not list_restore_points()
    approve(conn, answer)
    assert [p["id"] for p in list_restore_points()] == [outcome(conn, answer)["result"]["restore_point_id"]]


def test_a_backup_says_what_it_pushes_out(conn):
    with changes.engine.write_transaction(conn):
        for _ in range(10):
            create_restore_point(conn, reason="backup", label="x")
    consequence = outcome(conn, ask(conn, "create_backup"))["consequence"]
    assert "removes 1 older one for good" in consequence


def saved(conn):
    with changes.engine.write_transaction(conn):
        return create_restore_point(conn, reason="backup", label="x")["id"]


def test_restoring_says_what_is_lost_and_does_it(conn):
    changes.apply_now(conn, "create_group", {"name": "Earlier"})
    point = saved(conn)
    changes.apply_now(conn, "create_group", {"name": "Later"})
    answer = ask(conn, "restore_backup", {"id": point})
    consequence = outcome(conn, answer)["consequence"]
    assert "That includes 1 change listed in Changes." in consequence
    approve(conn, answer)
    assert rows(conn, "SELECT COUNT(*) FROM transaction_groups WHERE name = 'Later'") == [0]
    facts = outcome(conn, answer)
    assert facts["status"] == "applied" and facts["result"] is None
    assert len(list_restore_points()) == 2


def test_restoring_to_another_address_drops_the_key(conn):
    with_key(conn, "https://old.example.net/v1")
    point = saved(conn)
    set_llm_config(conn, {"llm_base_url": "https://api.example.com/v1", "llm_api_key": KEY})
    conn.commit()
    answer = ask(conn, "restore_backup", {"id": point})
    assert "saved API key is removed" in outcome(conn, answer)["consequence"]
    approve(conn, answer)
    assert settings.llm_base_url == "https://old.example.net/v1" and settings.llm_api_key == ""


def test_restoring_something_else_than_was_shown_does_nothing(conn):
    changes.apply_now(conn, "create_group", {"name": "Earlier"})
    point = saved(conn)
    answer = ask(conn, "restore_backup", {"id": point})
    changes.apply_now(conn, "create_group", {"name": "Since"})
    fails(conn, answer, "changed since it was asked")
    assert rows(conn, "SELECT COUNT(*) FROM transaction_groups WHERE name = 'Since'") == [1]


def test_an_unknown_restore_point(conn):
    with pytest.raises(ActionError, match="no restore point"):
        ask(conn, "restore_backup", {"id": "../../finance"})


def test_delete_everything(conn):
    with_key(conn)
    access.set_mode(conn, "change")
    saved(conn)
    answer = ask(conn, "delete_all_data")
    assert "not be able to read" in answer["message"]
    consequence = outcome(conn, answer)["consequence"]
    assert "saved API key" in consequence and "turned off" in consequence
    approve(conn, answer)
    assert rows(conn, "SELECT COUNT(*) FROM transactions") == [0]
    assert access.get_mode(conn) == "off" and settings.llm_api_key == ""
    assert len(list_restore_points()) == 2, "the saved copies stay"


# --- access ------------------------------------------------------------------------------


@pytest.fixture
def granted(conn):
    token = access.set_mode(conn, "change")
    return token, access.digest(token)


def test_access_down_and_off_never_shows_a_token(conn, granted):
    answer = ask(conn, "set_assistant_access", {"mode": "read"})
    assert access.get_mode(conn) == "change"
    approve(conn, answer)
    assert access.get_mode(conn) == "read" and access.token_matches(conn, granted[0])
    off = ask(conn, "set_assistant_access", {"mode": "off"})
    assert "not be able to read" in off["message"]
    approve(conn, off)
    assert access.get_mode(conn) == "off" and not access.has_token(conn)
    seen = json.dumps([answer, off, [dict(r) for r in conn.execute("SELECT * FROM change_sets")]])
    assert granted[0] not in seen and granted[1] not in seen


def test_an_assistant_cannot_turn_access_on(conn):
    with pytest.raises(ActionError, match="turns it on in Settings"):
        ask(conn, "set_assistant_access", {"mode": "change"}, actor="chat")


def test_asking_for_more_is_a_request_like_any_other(conn, granted):
    answer = ask(conn, "set_assistant_access", {"allow": "add_note"})
    assert "Always allow connected assistants" in answer["summary"]
    assert not ask(conn, "list_permissions")["rows"]
    approve(conn, answer)
    row = ask(conn, "list_permissions")["rows"][0]
    tid = rows(conn, "SELECT id FROM transactions LIMIT 1")[0]
    assert ask(conn, "add_note", {"transaction_id": tid, "note": "n"})["status"] == "applied"
    # Never itself: another access change still waits.
    removal = ask(conn, "set_assistant_access", {"revoke": row["id"]})
    assert removal["status"] == "waiting"
    approve(conn, removal)
    assert not ask(conn, "list_permissions")["rows"]


@pytest.mark.parametrize("name", [
    "set_assistant_access", "delete_statement", "set_model", "start_sorting", "move_statement", "list_rules",
])
def test_only_small_changes_can_be_allowed(conn, granted, name):
    with pytest.raises(ActionError, match="asks every time"):
        ask(conn, "set_assistant_access", {"allow": name})


def test_one_thing_at_a_time(conn, granted):
    with pytest.raises(ActionError, match="exactly one"):
        ask(conn, "set_assistant_access", {"mode": "off", "revoke": "all"})


def test_access_waits_its_turn(conn, granted):
    from finance_copilot.changes.replacing import one_replacement_at_a_time

    answer = ask(conn, "set_assistant_access", {"mode": "off"})
    with one_replacement_at_a_time(), pytest.raises(ActionError, match="busy"):
        approve(conn, answer)
    assert access.get_mode(conn) == "change"


# --- the demo ----------------------------------------------------------------------------


@pytest.mark.parametrize("name", [
    "add_statement", "create_backup", "restore_backup", "delete_all_data", "set_model", "set_assistant_access",
])
def test_the_demo_refuses_when_asked_and_when_approved(conn, folder, monkeypatch, name):
    access.set_mode(conn, "change")
    if name == "add_statement":
        monkeypatch.setattr("finance_copilot.actions.write_outside.has_demo_data", lambda c: False)
    arguments = {
        "add_statement": {"path": str(statement_file(folder))}, "restore_backup": {"id": saved(conn)},
        "set_model": {"llm_provider": "ollama"}, "set_assistant_access": {"mode": "off"},
    }.get(name, {})
    answer = ask(conn, name, arguments, actor="chat")
    monkeypatch.setattr(settings, "demo_mode", True)
    with pytest.raises(ActionError, match="demo"):
        ask(conn, name, arguments, actor="chat")
    with pytest.raises(ActionError, match="demo"):
        changes.decide(conn, answer["change_id"], True)
