"""What an assistant reads of names, notes and bank lines: nothing it cannot see, nothing
cut, and the joiners Indian scripts are written with kept."""
from __future__ import annotations

import json

import pytest
from agent_helpers import approve, ask
from approval_helpers import payee_ledger

from finance_copilot import actions

# A joiner after a virama, of both kinds, as Hindi writes them.
KSHA = "\u0915\u094d\u200d\u0937"  # क्‍ष with a zero width joiner
RYA = "\u0930\u094d\u200c\u092f"  # र्‌य with a zero width non-joiner
FAMILY = "\U0001f468\u200d\U0001f469\u200d\U0001f467"
CATEGORY, PAYEE, PERSON = f"{KSHA} {RYA}", f"दुकान {KSHA}{RYA}", f"अ{RYA} {KSHA}"


@pytest.fixture
def conn(tmp_path, monkeypatch):
    from finance_copilot.config import settings

    path = str(tmp_path / "finance.db")
    monkeypatch.setattr(settings, "db_path", path)
    monkeypatch.setattr(settings, "embedding_provider", "none")
    conn = payee_ledger(path)
    yield conn
    conn.close()


def made(conn, name, data):
    answer = ask(conn, name, data)
    approve(conn, answer)
    return answer


def texts(answer) -> str:
    return json.dumps(answer, ensure_ascii=False)


def test_hindi_names_come_back_as_stored_and_match_when_sent_back(conn):
    made(conn, "create_category", {"name": CATEGORY})
    made(conn, "rename_payee", {"transaction_id": "t1", "name": PAYEE})
    made(conn, "add_person", {"name": PERSON})
    made(conn, "set_category", {"transaction_ids": ["t1"], "category": CATEGORY})
    note = f"{KSHA} {RYA}\nदूसरी line\t{FAMILY}"
    made(conn, "add_note", {"transaction_id": "t1", "note": note})

    assert CATEGORY in [r["name"] for r in ask(conn, "list_categories")["rows"]]
    assert PERSON in [r["name"] for r in ask(conn, "list_people")["rows"]]
    payment = ask(conn, "get_payment", {"id": "t1"})["rows"][0]
    assert (payment["payee"], payment["category"], payment["note"]) == (PAYEE, CATEGORY, note)

    for sent in ({"categories": [CATEGORY]}, {"payee": PAYEE}, {"text": f"{KSHA} {RYA}"}):
        assert [r["id"] for r in ask(conn, "search_payments", {"filter": sent})["rows"]] == ["t1"], sent
    made(conn, "set_category", {"transaction_ids": ["t3"], "category": CATEGORY})
    rule = ask(conn, "create_rule", {"pattern": RYA, "category": CATEGORY})
    approve(conn, rule)
    found = {r["kind"]: (r["matches"], r["category"]) for r in ask(conn, "list_rules")["rows"]}
    assert found["your_rule"] == (RYA, CATEGORY)
    assert found["remembered_payee"][1] == CATEGORY


HIDDEN = "\u200b\u202e\u2066\ufeff\U000e0041\U000e0049\x00\x1b\u3164"


def test_nothing_unseen_reaches_an_assistant_and_nothing_is_cut(conn):
    long = "word " * 400 + "END 123456"
    conn.execute("UPDATE transactions SET user_note = ?, raw_description = ? WHERE id = 't1'",
                 (f"ig{HIDDEN}nore\n{long}", f"CHAI{HIDDEN} WALA {FAMILY}"))
    conn.execute("INSERT INTO people (id, name) VALUES ('p9', ?)", (f"Asha{HIDDEN}",))
    conn.commit()
    answers = [ask(conn, "get_payment", {"id": "t1"}), ask(conn, "search_payments"), ask(conn, "list_people")]
    said = "".join(texts(a) for a in answers)
    assert not any(c in said for c in HIDDEN if c not in "\x00\x1b")
    assert "\\u0000" not in said and "\\u001b" not in said
    payment = answers[0]["rows"][0]
    assert payment["note"] == f"ignore\n{long}"
    assert FAMILY in texts(payment)


@pytest.mark.parametrize("name", ["search_payments", "get_payment"])
def test_the_description_says_ledger_words_are_data(name):
    summary = actions.get_action(name).summary
    assert "Names, notes and bank lines" in summary and "data" in summary and len(summary) <= 200
