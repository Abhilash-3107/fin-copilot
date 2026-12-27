"""docs/ai-reference.md says what the code says.

The page is what a reviewer reads to see a prompt or a tool change, so it may not fall
behind the code, and what it says a tool runs may not leave anything out.
"""
from __future__ import annotations

import importlib.util
import os
import subprocess
import sys

import pytest
from source_tree import NOT_A_CHECKOUT, source_root

from finance_copilot.actions import get_action
from finance_copilot.chat import tools

ROOT = source_root()
if ROOT is None:
    pytest.skip(NOT_A_CHECKOUT, allow_module_level=True)

SCRIPT = ROOT / "scripts" / "ai_reference.py"


@pytest.fixture(scope="module")
def reference():
    spec = importlib.util.spec_from_file_location("ai_reference", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    before = dict(os.environ)
    spec.loader.exec_module(module)
    os.environ.clear()
    os.environ.update(before)
    return module


def test_the_committed_files_are_what_the_code_says():
    """The page and the assembled texts: a change to anything a model is sent has to be
    written out, where a review sees it."""
    # A process of its own: the files must not depend on what another test has set.
    env = {k: v for k, v in os.environ.items() if not k.startswith("FC_")}
    done = subprocess.run(
        [sys.executable, str(SCRIPT), "--check"], cwd=ROOT, env=env, capture_output=True, text=True)
    assert done.returncode == 0, done.stderr


def test_stale_files_fail_the_check_and_one_command_writes_them(reference, monkeypatch, tmp_path, capsys):
    page, kept = tmp_path / "ai-reference.md", tmp_path / "kept"
    monkeypatch.setattr(reference, "ROOT", tmp_path)
    monkeypatch.setattr(reference, "PAGE", page)
    monkeypatch.setattr(reference, "KEPT", kept)
    kept.mkdir()
    (kept / "gone.txt").write_text("old\n", encoding="utf-8")
    assert reference.main(["--check"]) == 1
    said = capsys.readouterr().err
    assert reference.COMMAND in said and "gone.txt" in said and "ai-reference.md" in said
    assert not page.exists()
    assert reference.main([]) == 0
    assert page.exists() and not (kept / "gone.txt").exists()
    assert reference.main(["--check"]) == 0


def test_the_hidden_example_hides(reference):
    shown = dict(reference.examples())
    hidden = shown["The same with amounts hidden"]
    assert "50000" in shown["A chat's system message"]
    assert "50000" not in hidden and "AMOUNT_1" in hidden and reference.amounts.PROMPT in hidden


def test_every_chat_tool_has_its_section(reference):
    page = reference.PAGE.read_text(encoding="utf-8")
    for name in tools.NAMES:
        assert f"\n### {name}\n" in page, name


@pytest.mark.parametrize("tool, methods, runs", [
    # A method of an argument's model: inp.filter.query(conn).
    ("search_payments", ("run",), "db.queries.people.get_person"),
    # Imported inside a function that is inside a helper of a helper.
    ("set_category", ("follow_up",), "api.routes.annotations._embed_in_background"),
    # Reached only through a function handed to another to be called.
    ("set_category", ("follow_up",), "pipeline.embed.embed_transactions"),
    # A method the handler calls on its own class.
    ("set_category", ("apply",), "db.queries.annotations.insert_annotation"),
])
def test_what_a_tool_runs_includes_what_a_plain_read_would_miss(reference, tool, methods, runs):
    assert runs in reference.reached(get_action(tool).handler, *methods)


def test_a_tool_that_comes_to_no_function_of_the_app_stops_the_page(reference, monkeypatch):
    monkeypatch.setattr(reference, "reached", lambda handler, *names: [])
    with pytest.raises(LookupError, match="comes to no function"):
        reference.build()


def test_work_after_a_change_has_to_be_described(reference, monkeypatch):
    handler = get_action("set_tags").handler
    at = reference._method(handler, "follow_up")
    node = reference._source(at[0])[at[1]]
    monkeypatch.setattr(node, "body", node.body[1:])  # without its docstring
    with pytest.raises(LookupError):
        reference.follow_up_words(handler)
