"""The reasons the server gives for a category are the sentences Check's list knows
(ui/src/lib/serverReasons.json, read here and by ui/src/lib/checkGroups.test.js)."""
from __future__ import annotations

import json

import pytest
from source_tree import NOT_A_CHECKOUT, source_root

from finance_copilot.pipeline import suggestions
from finance_copilot.pipeline.sources import VERIFIED_SOURCES

ROOT = source_root()
if ROOT is None:
    pytest.skip(NOT_A_CHECKOUT, allow_module_level=True)

SENTENCES = json.loads((ROOT / "ui/src/lib/serverReasons.json").read_text(encoding="utf-8"))


def built() -> set[str]:
    food = {"category": "Food & Dining", "subcategory": "Groceries", "payee": "Meadow Bakery"}
    out = {suggestions._history_reason(n, "Meadow Bakery") for n in (1, 3)}
    out.add(suggestions._similar_reason("Harbour Cafe"))
    for source in ("llm", "rag_direct", "learned_rule", "policy", "user_rule", "imported", "manual"):
        out.add(suggestions._guess_reason({"source": source, "confidence": 0.8}))
    out.add(suggestions._guess_reason({"source": "llm", "confidence": 0.1}))
    out |= {suggestions.why_from_trace({"stage": stage}, food) for stage in suggestions._STAGE_WHY}
    donor = {"category": "Food & Dining", "source": sorted(VERIFIED_SOURCES)[0]}
    out.add(suggestions.why_from_trace({"neighbours": [donor]}, food))
    out.add(suggestions.why_from_trace({"neighbours": [donor | {"subcategory": "Groceries"}] * 4}, food))
    out.add(suggestions.why_from_trace({"counterparty_prior_category": "Food & Dining", "counterparty_prior_n": 3}, food))
    return out


def test_every_sentence_is_in_the_list_the_screen_reads() -> None:
    assert built() == set(SENTENCES["tells"]) | set(SENTENCES["silent"])
