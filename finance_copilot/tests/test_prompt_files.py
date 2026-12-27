"""The prompt text files are there to be read.

This runs against the installed wheel as well as a checkout, so a build that left the
files out fails here and not at the first question someone asks.
"""
from __future__ import annotations

import re
from importlib import resources
from pathlib import Path

import finance_copilot
from finance_copilot import prompts

PACKAGE = Path(finance_copilot.__file__).parent


def test_the_folder_holds_a_file_for_every_text_the_code_loads_and_no_other():
    # The sources of the package as installed, so a file a wheel left out is missed here.
    code = "".join(p.read_text(encoding="utf-8") for p in PACKAGE.rglob("*.py") if "tests" not in p.parts)
    loaded = set(re.findall(r'\bload\("(\w+)"\)', code))
    there = {f.name[:-3] for f in resources.files(prompts).iterdir() if f.name.endswith(".md")}
    assert "conduct" in loaded and there == loaded
    for name in there:
        text = prompts.load(name)
        assert text and text == text.strip(), name
