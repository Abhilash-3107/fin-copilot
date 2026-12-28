"""Amounts kept from a hosted model: what is sent, and what comes back."""
from __future__ import annotations

import json
import re

import pytest
from chat_helpers import FakeServer, delta, sse

from finance_copilot.actions import ActionError, agent
from finance_copilot.chat import amounts, tools
from finance_copilot.chat.amounts import Filler, Hidden, Names, hide_messages
from finance_copilot.chat.figures import unsupported_figures
from finance_copilot.chat.fixture import TODAY, fixture_ledger
from finance_copilot.chat.loop import compact_json, run_turn
from finance_copilot.chat.prompt import system_prompt
from finance_copilot.chat.providers.openai import OpenAIProvider
from finance_copilot.chat.types import Message, Reply, Tool, ToolCall, TurnDone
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
    assert len(offered) == 26
    found = {k for t in offered for k in _numbers(t.output_schema, t.output_schema.get("$defs", {}))}
    assert found - amounts.MONEY - amounts.NOT_MONEY == set()
    assert not amounts.MONEY & amounts.NOT_MONEY


def test_one_name_for_a_value_and_the_minus_outside():
    names = Names()
    hidden = names.hide({"amount": 500.0, "balance": -500, "count": 3, "number_ends": "1234",
                         "rows": [{"total": 0.5, "id": "12"}]})
    assert hidden == {"amount": "AMOUNT_1", "balance": "-AMOUNT_1", "count": 3,
                      "rows": [{"total": "AMOUNT_2", "id": "12"}]}
    assert names.entries == {1: 500.0, 2: 0.5}
    assert Names({"1": 500.0, "2": "12 000"}).name(500) == "AMOUNT_1"


def test_a_zero_in_a_result_is_sent_as_it_is():
    """A name for it once stood where a count belonged: "review \u20b90 in guessed transactions"."""
    names = Names()
    sent = names.hide({"to_confirm": 9, "unsorted_total": 0.0, "change": -0.0, "balance": 0, "kept": 0.004,
                       "spent": 0.01, "rows": [{"total": 0}]})
    assert json.dumps(sent) == json.dumps({
        "to_confirm": 9, "unsorted_total": 0, "change": 0, "balance": 0, "kept": 0, "spent": "AMOUNT_1",
        "rows": [{"total": 0}]})
    assert names.entries == {1: 0.01}
    # In someone's words too.
    assert names.hide({"note": "\u20b90 due"}) == {"note": "\u20b90 due"}


def test_an_older_conversations_name_for_zero_still_stands_for_it():
    names = Names({"1": 0.0, "2": 500.0})
    assert names.hide({"total_in": 0.0, "total_out": 500.0}) == {"total_in": 0, "total_out": "AMOUNT_2"}
    assert names.fill("AMOUNT_1 in, AMOUNT_2 out") == "\u20b90 in, \u20b9500 out"
    asked = {"filter": {"amount": {"min": "AMOUNT_1", "max": "AMOUNT_2"}}}
    ran = names.unhide(asked)
    assert ran == {"filter": {"amount": {"min": 0, "max": 500}}}
    assert names.hide(ran, argument=True) == asked, "a call goes back as the model wrote it"
    # A model that reads 0 may ask with it.
    assert names.unhide({"filter": {"amount": {"min": 0}}}) == {"filter": {"amount": {"min": 0}}}


def test_a_zero_the_model_writes_is_a_figure_the_result_holds():
    result = {"facts": {"to_confirm": 9, "unsorted_total": 0.0}}
    names = Names()
    names.hide(result)
    said = names.fill("Nothing is unsorted: \u20b90. 9 guesses wait.")
    assert said == "Nothing is unsorted: \u20b90. 9 guesses wait." and unsupported_figures(said, [result]) == []
    assert unsupported_figures(said, [{"facts": {"unsorted_total": 12.0}}]) == ["\u20b90"]


# --- one rule for numbers in any text ------------------------------------------------------


@pytest.mark.parametrize("text, written", [
    ("700 for cab", "700"), ("rent 12000", "12000"), ("advance 2000", "2000"), ("$1200", "$1200"),
    ("send 12 000 now", "12 000"), ("Rs. 1,200/- paid", "Rs. 1,200/-"), ("got 1.2k", "1.2k"),
    ("HDFC ••1234", "1234"), ("UPI/412345678901/RAM", "412345678901"), ("AMT1200", "1200"),
    ("500x3", "500"), ("१२०० रुपये", "१२०० रुपये"), ("रु. 1,200", "रु. 1,200"), ("call 9876543210", "9876543210"),
    ("back in 2024", "2024"), ("owes 2 lakh", "2 lakh"), ("₹5 tip", "₹5"), ("INR1200", "INR1200"),
    ("1 20 000 due", "1 20 000"), ("12'000", "12'000"), ("interest 12.5", "12.5"),
])
def test_every_number_in_text_is_a_name_and_comes_back_as_written(text, written):
    names = Names()
    sent = names.hide_text(text)
    assert written not in sent and names.entries == {1: written}
    assert names.fill(sent) == text


@pytest.mark.parametrize("text", [
    "on 2026-03-04", "at 2026-03-04T10:15:00Z", "on 04/03/2026", "4 March 2026", "March 4, 2026",
    "in March 2026", "in 2026 Feb", "Feb-2026", "since 2026-03", "at 10:15",
    "(01J9ZQ4C8N5T2K7M3P6R1S8V0W)", "conv_01J9ZQ4C8N5T2K7M3P6R1S8V0W", "3 of them", "a 2x return",
    "1 to 14 March", "in FY 2026-27", "on 4 Mar", "rent Mar 2000", "Dec 2050", "2000-10", "at 9:05 pm",
    "2026-03-04T10:15:00.000+05:30", "on 04.03.2026", "due 12/04/26", 
])
def test_dates_times_and_ids_stay(text):
    names = Names()
    assert names.hide_text(text) == text


@pytest.mark.parametrize("text, sent", [
    ("12 Mar 2026 500", "12 Mar 2026 AMOUNT_1"), ("2026-03-04 500", "2026-03-04 AMOUNT_1"),
    ("\u20b912 Mar", "\u20b9AMOUNT_1 Mar"),
])
def test_a_number_beside_a_date_is_hidden_and_the_date_stays(text, sent):
    assert Names().hide_text(text) == sent.replace("\u20b9AMOUNT_1", "AMOUNT_1")


@pytest.mark.parametrize("text", [
    # No count or share is excepted: the same words carry an amount.
    "Matches 3 earlier 649 payments to Netflix", "Recurring 649 payment", "Rent 12000 transfer on 5 March",
    "a 45000 credit from Acme", "45000 credits", "You paid 12000 monthly rent payments", "12000 debit",
    "Your rent is a 45000 debit", "Tag P 881098 payments: a", "14 payments", "40% of it",
    # Only what lies wholly inside a real date or time stays.
    "Day 12:4500", "flat 10:1200", "12:30:4500", "items 10/12/1200", "10-20-4500", "rent Mar 12 000",
    "Mar 12 500", "500'12 Mar 2026", "45.50 pm", "FY 1200", "fy2500", "May 45", "2 Mar-4500", "paid 1200:50",
])
def test_a_number_beside_words_or_like_a_date_is_hidden(text):
    names = Names()
    sent = names.hide_text(text)
    left = re.sub(r"AMOUNT_\d+| Mar 2026", "", sent)
    assert not re.search(r"\d{3}|45|12000|12 000", left), sent
    assert names.entries and names.fill(sent) == text


def test_the_apps_words_and_the_models_are_read_like_any_other():
    names = Names()
    hidden = names.hide({"summary": "Tag P 881098 payments: a", "reason": "a 45000 debit", "message": "649 payments"})
    (answer_,) = hide_messages([Message("assistant", "Your rent is a 45000 debit.")], names)
    assert not re.search(r"\d{3}", re.sub(r"AMOUNT_\d+", "", json.dumps(hidden) + answer_.content))


def test_a_long_name_in_a_note_is_text_like_any_other():
    """It once pushed every later name past what was read back."""
    names = Names()
    sent = names.hide_text("see AMOUNT_999999")
    assert "999999" not in sent and names.fill(sent) == "see AMOUNT_999999"
    later = names.hide({"total": 8404.0})["total"]
    assert len(later) <= len("AMOUNT_99") and names.fill(f"You spent {later}.") == "You spent \u20b98,404."
    far = Names({10_000_000: 5.0})
    assert far.fill("AMOUNT_10000000") == "\u20b95"


@pytest.mark.parametrize("said, shown", [
    ("AMOUNT_1 Cr", "\u20b98,054 Cr"), ("AMOUNT_1 Dr", "\u20b98,054 Dr"), ("**AMOUNT_1** CR.", "**\u20b98,054** CR."),
])
def test_credit_and_debit_after_a_name_are_no_scale(said, shown):
    assert Names({1: 8054.0}).fill(said) == shown


def test_names_start_after_the_ones_typed_or_written_in_the_ledger():
    names = Names()
    sent = hide_messages([Message("user", "What is AMOUNT_2? I paid 500."),
                          Message("tool", compact_json({"note": NOTE}), tool_call_id="c")], names)
    assert sent[0].content == "What is AMOUNT_2? I paid 500."
    assert min(names.entries) == 8, "after AMOUNT_7 in the note"
    assert "AMOUNT_7" not in sent[1].content and "1,200" not in sent[1].content
    assert names.fill(json.loads(sent[1].content)["note"]) == NOTE
    assert names.fill("AMOUNT_2 then") == "AMOUNT_2 then"


# --- what comes back -----------------------------------------------------------------------


@pytest.mark.parametrize("said, shown", [
    ("AMOUNT_1", "₹8,054"), ("**AMOUNT_1**", "**₹8,054**"), ("₹AMOUNT_1", "₹8,054"),
    ("₹**AMOUNT_1**", "**₹8,054**"), ("₹ **AMOUNT_1**", "**₹8,054**"), ("Rs. AMOUNT_2", "₹1,23,456.50"),
    ("$AMOUNT_1", "₹8,054"), ("-AMOUNT_1", "-₹8,054"), ("−₹AMOUNT_1", "-₹8,054"), ("₹-AMOUNT_1", "-₹8,054"),
    ("AMOUNT_1 INR", "₹8,054"), ("**AMOUNT_1** rupees.", "**₹8,054**."), ("AMOUNT_1/-", "₹8,054"),
    ("amount_1", "₹8,054"), ("AMOUNT 1", "₹8,054"), ("AMOUNT-1", "₹8,054"), ("AMOUNT\\_1", "₹8,054"),
    ("- AMOUNT_1", "- ₹8,054"), ("(AMOUNT_1)", "(₹8,054)"),
    ("AMOUNT_1 lakh", amounts.NOT_FOUND), ("AMOUNT_1k", amounts.NOT_FOUND), ("AMOUNT_1 crore", amounts.NOT_FOUND),
    ("AMOUNT_9", amounts.NOT_FOUND), ("AMOUNT_1 more", "₹8,054 more"), ("AMOUNT_1 last", "₹8,054 last"),
    ("the amount 9 times", "the amount 9 times"), ("the amount 1 of them paid", "the amount 1 of them paid"),
    ("AMOUNT_3", "12 000"), ("₹AMOUNT_3", "₹12 000"), ("₹AMOUNT_4", "Rs 700"), ("AMOUNT_4 rupees", "Rs 700 rupees"),
])
def test_filling_in(said, shown):
    assert Names({1: 8054.0, 2: 123456.5, 3: "12 000", 4: "Rs 700"}).fill(said) == shown


@pytest.mark.parametrize("size", [1, 2, 3, 5, 9, 40])
def test_a_name_split_over_pieces_is_filled(size):
    text = ("You spent ₹**AMOUNT_1** on DNA, Rs. AMOUNT_2 more, then AMOUNT_1 lakh and a long tail of words to "
            "push the rest out. AMOUNT_2 rupees. A")
    names = Names({1: 8054.0, 2: 12.0})
    filler = Filler(names)
    out = [filler.feed(text[i:i + size]) for i in range(0, len(text), size)] + [filler.flush()]
    assert "".join(out) == names.fill(text)
    assert not any("AMOUNT" in piece for piece in out)


# --- arguments ----------------------------------------------------------------------------


def test_a_name_in_arguments_becomes_what_it_stands_for_only_where_that_belongs():
    names = Names({1: 8054.0, 2: "12 000"})
    assert names.unhide({"filter": {"amount": {"min": "AMOUNT_1", "max": "-\u20b9AMOUNT_1"}, "text": "AMOUNT_2",
                                    "payee": "Cab AMOUNT_2", "accounts": ["AMOUNT_1"]},
                         "tags": ["AMOUNT_2"], "limit": "AMOUNT_1", "transaction_ids": ["AMOUNT_1"]}) == {
        "filter": {"amount": {"min": 8054, "max": -8054}, "text": "12 000", "payee": "Cab 12 000",
                   "accounts": ["AMOUNT_1"]},
        "tags": ["12 000"], "limit": "AMOUNT_1", "transaction_ids": ["AMOUNT_1"]}
    assert names.unhide({"filter": {"amount": {"min": "AMOUNT_2"}}}) == {"filter": {"amount": {"min": "AMOUNT_2"}}}
    assert names.unhide({"note": "paid AMOUNT_1 and \u20b9AMOUNT_1, ref AMOUNT_2"}) == {
        "note": "paid \u20b98,054 and \u20b98,054, ref 12 000"}


@pytest.mark.parametrize("arguments", [
    {"filter": {"text": "AMOUNT_1"}}, {"filter": {"payee": "x AMOUNT_1"}}, {"name": "as \u20b9AMOUNT_1"},
    {"tags": ["ok", "AMOUNT_1"]}, {"filter": {"categories": ["AMOUNT_1"]}},
])
def test_a_values_name_among_words_refuses_the_call(arguments):
    """Searched for as it is, it answers a false "none"; in a name it would be kept."""
    names = Names({1: 8054.0})
    ran = []

    class Model:
        provider, model, hosted, context_tokens = "openai", "m", True, None
        replies = [Reply("", (ToolCall("c", "search_payments", arguments),)), Reply("done")]

        def complete(self, messages, offered, *, deadline):
            yield self.replies.pop(0)

    offered = [Tool("search_payments", "", {})]
    events = list(run_turn(Hidden(Model(), names), [Message("user", "q")], offered,
                           run=lambda n, a: ran.append(a) or {}))
    (result,) = [m for m in events[-1].messages if m.role == "tool"]
    assert not ran and json.loads(result.content) == {
        "error": "AMOUNT_1 is an amount. Use filter.amount for it, or write the words the person gave."}


def _paths(schema, defs, path=()):
    """Every argument a tool takes, as (path, whether it is in a list)."""
    if "$ref" in schema:
        yield from _paths(defs[schema["$ref"].rsplit("/", 1)[-1]], defs, path)
        return
    for part in [*schema.get("anyOf", []), *schema.get("allOf", [])]:
        yield from _paths(part, defs, path)
    if "items" in schema:
        yield from ((p, True) for p, _ in _paths(schema["items"], defs, path))
    for name, part in schema.get("properties", {}).items():
        yield from _paths(part, defs, (*path, name))
    if path and schema.get("type") not in (None, "object", "array", "null"):
        yield path, False


def test_no_argument_brings_an_amount_back_to_the_model():
    secret = 93857.0
    offered = agent.tools("chat", only=tools.NAMES)
    wanted = sorted({(t.name, p, many) for t in offered for p, many in _paths(t.input_schema,
                                                                              t.input_schema.get("$defs", {}))})
    assert len({name for name, _, _ in wanted}) >= 20
    conn = fixture_ledger()
    for name, path, many in wanted:
        names = Names({1: secret})
        value: object = ["AMOUNT_1"] if many else "AMOUNT_1"
        for key in reversed(path):
            value = {key: value}
        arguments = names.unhide(value)
        try:
            result = tools.run(conn, name, arguments)
        except ActionError as e:
            result = {"error": e.message}
        sent = hide_messages(
            [Message("assistant", "", (ToolCall("c", name, arguments),)),
             Message("tool", compact_json(result), tool_call_id="c")], names)
        body = json.dumps([sent[0].tool_calls[0].arguments, sent[1].content])
        assert not re.search(r"93,?857", body), (name, path, body[:300])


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
    conn.execute("UPDATE accounts SET name = 'HDFC ••4321'")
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
    server.responses.append({"lines": sse(delta("The total is AMOU"), delta("NT_2.", finish="stop"))})
    for key, value in (("llm_provider", "openai"), ("llm_base_url", server.url + "/v1"), ("llm_model", "m")):
        monkeypatch.setattr(settings, key, value)

    def run(name, arguments):
        result = tools.run(conn, name, arguments)
        real.append(result)
        return result

    offered = [t for t in tools.chat_tools(conn) if t.name in READS]
    names = Names()
    history = [Message("system", system_prompt(conn, TODAY, names.hide_text)), Message("user", "How am I doing?")]
    provider = Hidden(OpenAIProvider(), names)
    try:
        events = list(run_turn(provider, history, offered, run=run))
    finally:
        server.close()

    done = events[-1]
    assert isinstance(done, TurnDone) and len(real) == 14 == len(READS)
    assert not any("error" in r for r in real)
    assert done.text.startswith("The total is ") and "AMOUNT" not in done.text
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
    assert "1.2k" not in bodies and "4321" not in bodies and "AMOUNT_" in bodies and amounts.PROMPT in bodies
    assert "April" in bodies and "2026-03" in bodies


def test_a_name_the_model_wrote_stays_the_same_name():
    """A refused argument goes back as the model wrote it, in the call and in the error."""
    names = Names({1: 8404.0})
    sent = hide_messages([
        Message("assistant", "", (ToolCall("c", "search_payments", {"limit": "AMOUNT_1"}),)),
        Message("tool", compact_json({"error": 'no payee matches "AMOUNT_1"'}), tool_call_id="c"),
    ], names)
    assert sent[0].tool_calls[0].arguments == {"limit": "AMOUNT_1"}
    assert json.loads(sent[1].content) == {"error": 'no payee matches "AMOUNT_1"'}
    assert names.entries == {1: 8404.0}


def test_a_zero_in_text_is_sent_as_it_is():
    """An answer that said "₹0" goes back with the next question: named, the zero would again
    be a name that stands for nothing."""
    names = Names()
    text = "₹0 is unsorted, Rs 0.00 is owed, and ₹1,200 is left."
    assert names.hide_text(text, quoted=True) == "₹0 is unsorted, Rs 0.00 is owed, and AMOUNT_1 is left."
    assert names.fill(names.hide_text(text, quoted=True)) == text
