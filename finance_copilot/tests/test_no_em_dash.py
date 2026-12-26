"""The em dash reads as machine-written: no Python or SQL source, and no prompt, may contain one.

The UI has the same guard (ui/src/lib/noEmDash.test.js). The forms it looks for
are built from pieces, so this file holds none of them and needs no exemption.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from source_tree import NOT_A_CHECKOUT, source_root

ROOT = source_root()
if ROOT is None:
    pytest.skip(NOT_A_CHECKOUT, allow_module_level=True)

EM_DASH = chr(0x2014)
FORMS = (EM_DASH, "\\" + "u2014", "&md" + "ash;", "&#" + "8212;")

# LLM prompt text is sent to a model, and changing a character there changes
# what the model reads and the eval results. List every such file here.
PROMPT_FILES = {"finance_copilot/prompts/sorting_system.md"}


def _sources() -> list[Path]:
    folders = [ROOT / "finance_copilot", ROOT / "scripts"]
    code = [p for folder in folders for suffix in ("*.py", "*.sql") for p in folder.rglob(suffix)]
    return sorted(code + list((ROOT / "finance_copilot/prompts").glob("*.md")))


def test_finds_the_sources_it_is_meant_to_check() -> None:
    sources = _sources()
    assert len([p for p in sources if p.suffix == ".py"]) > 40
    assert len([p for p in sources if p.suffix == ".sql"]) > 20  # the migrations
    assert len([p for p in sources if p.suffix == ".md"]) > 5  # the prompts


def test_sources_have_no_em_dash() -> None:
    offenders = []
    for path in _sources():
        rel = path.relative_to(ROOT).as_posix()
        if rel in PROMPT_FILES:
            continue
        text = path.read_text(encoding="utf-8")
        if any(form in text for form in FORMS):
            offenders.append(rel)
    assert offenders == []


def test_the_exempt_prompt_files_still_need_it() -> None:
    for rel in PROMPT_FILES:
        assert EM_DASH in (ROOT / rel).read_text(encoding="utf-8")
