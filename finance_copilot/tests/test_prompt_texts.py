"""What every model is told, byte for byte.

A change of one character can change how a model answers or sorts, and what the model
check and the sorting eval measured. So each assembled text is kept whole in
fixtures/prompts/, and a change to one has to be made there too, where a review sees it.
"""
from __future__ import annotations

import sqlite3
from datetime import date
from pathlib import Path

import pytest

from finance_copilot.assistant.conduct import CONDUCT
from finance_copilot.assistant.server import INSTRUCTIONS
from finance_copilot.chat.prompt import system_prompt
from finance_copilot.config import settings
from finance_copilot.db.connection import init_db
from finance_copilot.pipeline import llm

KEPT = Path(__file__).parent / "fixtures" / "prompts"
TODAY = date(2026, 5, 5)
CATEGORIES = ["Food & Dining > Food Delivery", "Food & Dining > Groceries", "Miscellaneous", "Transport"]


def _ledger(*, empty: bool = False) -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    init_db(conn)
    if not empty:
        conn.execute("INSERT INTO accounts (id, bank_name, account_ref, name) "
                     "VALUES ('acc_1', 'kotak', 'XXXXXXXX0001', 'Everyday')")
        conn.execute(
            "INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id, "
            "printed_start, printed_end) VALUES ('st_1', 'kotak', '1', '2026-04', 'acc_1', "
            "'2026-04-01', '2026-04-30')")
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
            "VALUES ('tx_1', 'st_1', '2026-04-03', 250, 'debit', 'CARD CORNER STALL')")
    return conn


def _txn(raw: str, debit_credit: str = "debit") -> dict:
    return {"id": "tx_1", "txn_date": "2026-04-03", "amount": 250.0, "debit_credit": debit_credit,
            "raw_description": raw, "upi_meta": None}


def _example(raw: str, category: str, subcategory: str | None, merchant: str | None) -> dict:
    return {"txn_date": "2026-03-02", "amount": 199.0, "debit_credit": "debit", "raw_description": raw,
            "upi_note": None, "category": category, "subcategory": subcategory, "merchant": merchant}


EXAMPLES = [
    _example("CARD CORNER STALL", "Food & Dining", "Cafe & Snacks", "Corner Stall"),
    _example("CARD NORTH FUELS", "Transport", None, None),
]


def _retry_message(monkeypatch) -> str:
    """The last message of the request sent again after an answer that is not JSON."""
    sent = []

    def post(url, payload, headers, **kwargs):
        sent.append(list(payload["messages"]))
        content = "no" if len(sent) == 1 else '{"category": "Transport", "confidence": 0.5}'
        return {"message": {"content": content}}

    monkeypatch.setattr(settings, "llm_provider", "ollama")
    monkeypatch.setattr(llm, "_post_chat", post)
    assert llm._call_llm("the question", CATEGORIES, "tx_1", "test", max_retries=1) is not None
    assert sent[1][:2] == sent[0]
    return sent[1][-1]["content"]


TEXTS = {
    "conduct": lambda mp: CONDUCT,
    "mcp_instructions": lambda mp: INSTRUCTIONS,
    "chat_system": lambda mp: system_prompt(_ledger(), TODAY),
    "chat_system_only_answers": lambda mp: system_prompt(_ledger(), TODAY, answers_only=True),
    "chat_system_empty": lambda mp: system_prompt(_ledger(empty=True), TODAY),
    "sorting_system": lambda mp: llm._SYSTEM_PROMPT,
    "sorting_user": lambda mp: llm._build_user_prompt(_txn("CARD CORNER STALL"), CATEGORIES),
    "sorting_user_no_catch_all": lambda mp: llm._build_user_prompt(_txn("CARD X", "credit"), ["Transport"]),
    "sorting_user_examples": lambda mp: llm._build_fewshot_user_prompt(
        _txn("CARD CORNER STALL"), CATEGORIES, EXAMPLES, "Food & Dining", 1),
    "sorting_user_examples_no_majority": lambda mp: llm._build_fewshot_user_prompt(
        _txn("CARD CORNER STALL"), CATEGORIES, EXAMPLES),
    "sorting_retry": _retry_message,
}


@pytest.mark.parametrize("name", TEXTS)
def test_the_text_is_what_it_was(name, monkeypatch):
    assert TEXTS[name](monkeypatch) == (KEPT / f"{name}.txt").read_bytes().decode("utf-8")


def test_every_kept_text_is_checked():
    assert {p.stem for p in KEPT.glob("*.txt")} == set(TEXTS)
