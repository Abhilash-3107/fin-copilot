"""Amounts kept from a hosted model: what is sent, and what comes back."""
from __future__ import annotations

import json
import re

import pytest
from chat_helpers import FakeServer, delta, sse

from finance_copilot.actions import agent
from finance_copilot.chat import amounts, tools
from finance_copilot.chat.amounts import Filler, Hidden, Names, hide_messages
from finance_copilot.chat.fixture import TODAY, fixture_ledger
from finance_copilot.chat.loop import compact_json, run_turn
from finance_copilot.chat.prompt import system_prompt
from finance_copilot.chat.providers.openai import OpenAIProvider
from finance_copilot.chat.types import Message, TurnDone
from finance_copilot.config import settings

NOTE = "paid Rs. 1,200/- and 1.2k, AMOUNT_7 more"


def _numbers(schema, defs, key=""):
    """The keys under which `schema` can hold a number."""
    if "$ref" in schema:
        yield from _numbers(defs[schema["$ref"].rsplit("/", 1)[-1]], defs, key)
        return
    if schema.get("type") in ("number", "integer"):
        yield key
    for part in [*schema.get("anyOf", []), *schema.get("allOf", [])]:
        yield from _numbers(part, defs, key)
    if "items" in schema:
        yield from _numbers(schema["items"], defs, key)
    if isinstance(schema.get("additionalProperties"), dict):
        yield from _numbers(schema["additionalProperties"], defs, key)
    for name, part in schema.get("properties", {}).items():
        yield from _numbers(part, defs, name)


def test_every_number_the_tools_answer_is_money_or_is_not():
    offered = agent.tools("chat", only=tools.NAMES)
    assert len(offered) == 25
    found = {k for t in offered for k in _numbers(t.output_schema, t.output_schema.get("$defs", {}))}
    assert found - amounts.MONEY - amounts.NOT_MONEY == set()
    assert not amounts.MONEY & amounts.NOT_MONEY


def test_one_name_for_a_value_and_the_minus_outside():
    names = Names()
    hidden = names.hide({"amount": 500.0, "balance": -500, "count": 3, "rows": [{"total": 0.5, "id": "12"}]})
    assert hidden == {"amount": "AMOUNT_1", "balance": "-AMOUNT_1", "count": 3,
                      "rows": [{"total": "AMOUNT_2", "id": "12"}]}
    assert names.values == [500.0, 0.5]
    assert Names(names.values).name(500) == "AMOUNT_1"


@pytest.mark.parametrize("text", ["Rs. 1,200/-", "1.2k", "\u20b91,200", "INR 1200", "paid 1,200 for it"])
def test_amounts_in_words_are_hidden(text):
    names = Names()
    assert "200" not in names.hide_text(text) and "1.2" not in names.hide_text(text)
    assert names.values == [1200.0]


def test_dates_counts_shares_and_ids_stay():
    text = "In March 2026, on 2026-03-04, 12 payments were 40% of it (01J9ZQ4C8N5T2K7M3P6R1S8V0W)"
    assert Names().hide_text(text) == text


def test_a_bare_number_that_is_a_known_amount_is_hidden_wherever_it_stands():
    messages = [
        Message("tool", compact_json({"note": "cab 1200"}), tool_call_id="c"),
        Message("assistant", "That was \u20b91,200."),
    ]
    first, second = hide_messages(messages, Names())
    assert "1200" not in first.content and "1,200" not in second.content


def test_what_the_person_typed_is_sent_as_typed_and_a_note_cannot_name_an_amount():
    names = Names([99.0])
    sent = hide_messages([Message("user", "What is AMOUNT_2? I paid 500."),
                          Message("tool", compact_json({"note": NOTE}), tool_call_id="c")], names)
    assert sent[0].content == "What is AMOUNT_2? I paid 500."
    assert "AMOUNT_7" not in sent[1].content and "1,200" not in sent[1].content
    # The name the person typed never comes to mean an amount, and is left as written.
    assert names.values[1] is None
    assert names.fill("AMOUNT_2 and AMOUNT_1") == "AMOUNT_2 and \u20b999"


def test_what_comes_back_is_filled():
    names = Names([8054.0, 123456.5])
    assert names.fill("**AMOUNT_1**, \u20b9AMOUNT_1, Rs. AMOUNT_2 and -AMOUNT_1\n- AMOUNT\\_1") == (
        "**\u20b98,054**, \u20b98,054, \u20b91,23,456.50 and -\u20b98,054\n- \u20b98,054")
    assert names.fill("AMOUNT_9") == amounts.NOT_FOUND
    assert names.unhide({"filter": {"amount": {"min": "AMOUNT_1", "max": "-\u20b9AMOUNT_2"}}, "n": ["AMOUNT_1 x"]}) == {
        "filter": {"amount": {"min": 8054, "max": -123456.5}}, "n": ["\u20b98,054 x"]}


@pytest.mark.parametrize("size", [1, 2, 3, 5, 9])
def test_a_name_split_over_pieces_is_filled(size):
    text = "You spent \u20b9AMOUNT_1 on DNA, Rs. AMOUNT_2 more. A"
    names = Names([8054.0, 12.0])
    filler = Filler(names)
    out = [filler.feed(text[i:i + size]) for i in range(0, len(text), size)] + [filler.flush()]
    assert "".join(out) == "You spent \u20b98,054 on DNA, \u20b912 more. A"
    assert not any("AMOUNT" in piece for piece in out)


# --- over every read, against a fake hosted server ----------------------------------------

READS = {
    "get_overview": {}, "search_payments": {"limit": 99}, "summarise_payments": {"group_by": "payee"},
    "get_payment": {"id": None}, "list_recurring": {}, "list_categories": {}, "list_accounts": {},
    "list_rules": {}, "get_sort_queue": {}, "get_month_status": {"month": "2026-03"}, "list_people": {},
    "get_person": {"id": "fx_person_meera"}, "list_groups": {}, "get_group": {"id": "fx_group_flat"},
}


def _ledger():
    conn = fixture_ledger()
    (payment,) = conn.execute("SELECT transaction_id FROM annotations WHERE merchant = 'Ravi Traders' "
                              "ORDER BY transaction_id DESC LIMIT 1").fetchone()
    conn.execute("UPDATE transactions SET user_note = ? WHERE id = ?", (NOTE, payment))
    conn.commit()
    return conn, payment


def test_no_amount_of_the_ledger_is_in_any_request(monkeypatch):
    conn, payment = _ledger()
    real = []
    names_of = [(n, {**a, "id": payment} if n == "get_payment" else a) for n, a in READS.items()]
    rounds = [names_of[i:i + 3] for i in range(0, len(names_of), 3)]

    server = FakeServer()
    for r, calls in enumerate(rounds):
        server.responses.append({"lines": sse(delta(tool_calls=[
            {"index": i, "id": f"c{r}_{i}", "function": {"name": n, "arguments": json.dumps(a)}}
            for i, (n, a) in enumerate(calls)]), delta(finish="tool_calls"))})
    server.responses.append({"lines": sse(delta("The total is AMOU"), delta("NT_1.", finish="stop"))})
    for key, value in (("llm_provider", "openai"), ("llm_base_url", server.url + "/v1"), ("llm_model", "m")):
        monkeypatch.setattr(settings, key, value)

    def run(name, arguments):
        result = tools.run(conn, name, arguments)
        real.append(result)
        return result

    offered = [t for t in tools.chat_tools(conn) if t.name in READS]
    history = [Message("system", system_prompt(conn, TODAY)), Message("user", "How am I doing?")]
    provider = Hidden(OpenAIProvider(), Names())
    try:
        events = list(run_turn(provider, history, offered, run=run))
    finally:
        server.close()

    done = events[-1]
    assert isinstance(done, TurnDone) and len(real) == 14 == len(READS)
    assert not any("error" in r for r in real)
    assert re.fullmatch("The total is \u20b9[0-9,.]+\\.", done.text)
    ledger = {float(r[0]) for r in conn.execute(
        "SELECT amount FROM transactions UNION SELECT running_balance FROM transactions")}

    def money(value, key=""):
        if isinstance(value, dict):
            for k, v in value.items():
                yield from money(v, k)
        elif isinstance(value, list):
            for v in value:
                yield from money(v, key)
        elif key in amounts.MONEY and isinstance(value, int | float):
            yield abs(float(value))

    counts = {r["facts"].get("count") for r in real}
    secret = {v for v in (ledger | set(money(real)) | {1200.0}) if v >= 100 and v not in counts}
    assert len(secret) > 100
    # The tools are the same words for every ledger; their limits are no amounts.
    sent = [body.pop("tools") for _, body, _ in server.requests]
    assert sent == [[{"type": "function", "function": {
        "name": t.name, "description": t.description, "parameters": t.schema}} for t in offered]] * len(sent)
    bodies = json.dumps([body for _, body, _ in server.requests], ensure_ascii=False)
    found = {float(n.replace(",", "")) for n in re.findall(
        r"(?<![A-Za-z0-9_.,-])-?(\d[\d,]*(?:\.\d+)?)(?![A-Za-z0-9_-])", bodies.replace("\\n", " "))}
    assert found & secret == set()
    assert "1.2k" not in bodies and "AMOUNT_1" in bodies and amounts.PROMPT in bodies
