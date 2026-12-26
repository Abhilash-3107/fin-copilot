"""The prompt text files are there to be read.

This runs against the installed wheel as well as a checkout, so a build that left the
files out fails here and not at the first question someone asks.
"""
from __future__ import annotations

import re
from importlib import resources

import pytest
from source_tree import NOT_A_CHECKOUT, source_root

from finance_copilot import prompts

NAMES = {
    "assistant_instructions", "chat_intro", "chat_only_answers", "chat_rules", "conduct",
    "sorting_closing", "sorting_examples", "sorting_retry", "sorting_system",
}


def test_the_package_holds_every_prompt_file():
    found = {f.name[:-3] for f in resources.files(prompts).iterdir() if f.name.endswith(".md")}
    assert found == NAMES
    for name in NAMES:
        text = prompts.load(name)
        assert text and text == text.strip(), name


def test_every_file_is_loaded_by_the_code_and_every_load_has_a_file():
    root = source_root()
    if root is None:
        pytest.skip(NOT_A_CHECKOUT)
    code = "".join(p.read_text(encoding="utf-8") for p in (root / "finance_copilot").rglob("*.py")
                   if "tests" not in p.parts)
    assert set(re.findall(r'\bload\("(\w+)"\)', code)) == NAMES
