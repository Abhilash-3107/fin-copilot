"""What is sent fits the model's window, counted on the careful side, before every call."""
from __future__ import annotations

import json

from finance_copilot.chat import fit
from finance_copilot.chat.loop import compact_json, run_turn
from finance_copilot.chat.types import Message, Reply, TextDelta, Tool, ToolCall

OFFERED = [Tool("search_payments", "d" * 6000, {"type": "object"})]


def _result(n: int, rows: int = 20) -> str:
    return compact_json({"facts": {"count": n}, "rows": [{"name": "x" * 60}] * rows})


def _turn(n: int, rows: int = 20) -> list[Message]:
    return [Message("user", f"question {n}"),
            Message("assistant", "", (ToolCall(f"c{n}", "search_payments", {}),)),
            Message("tool", _result(n, rows), tool_call_id=f"c{n}", tool_name="search_payments"),
            Message("assistant", f"answer {n} " + "and so on " * 60)]


class Model:
    provider, context_tokens, constrained = "openai", 16_384, False

    def __init__(self, *replies):
        self.replies, self.sent = list(replies), []

    def complete(self, messages, tools, *, deadline):
        self.sent.append(messages)
        reply = self.replies.pop(0)
        yield TextDelta(reply.text)
        yield reply


def _size(messages):
    return fit.size(messages) + fit.tools_size(OFFERED, Model()) + fit.ANSWER_ROOM


def test_every_character_that_is_not_ascii_counts_for_a_token_and_json_for_more():
    assert fit.tokens("\u0916" * 300, 3) == 300
    assert fit.tokens("a" * 300, 3) == 100
    assert fit.size([Message("tool", "a" * 300)]) > fit.size([Message("user", "a" * 300)])


def test_a_long_conversation_keeps_the_newest_turns():
    history = [Message("system", "system"), *[m for n in range(60) for m in _turn(n)],
               Message("user", "the question " * 300)]
    sent = fit.fit(history, OFFERED, Model())
    assert _size(sent) <= 16_384
    assert sent[0].content == "system" and sent[-1].content == "the question " * 300
    asked = [m.content for m in sent if m.role == "user"]
    assert asked[-3:-1] == ["question 58", "question 59"] and "question 0" not in asked and len(asked) > 10
    assert [m.role for m in sent[1:5]] == ["user", "assistant", "tool", "assistant"]


def test_what_fits_is_sent_as_it_is():
    history = [Message("system", "s"), *_turn(1), Message("user", "q")]
    assert fit.fit(history, OFFERED, Model()) == history


def test_each_call_of_a_turn_is_trimmed():
    """Three wide reads in one turn: the earlier results go down to their facts."""
    def read(n):
        return Reply("", (ToolCall(f"r{n}", "search_payments", {}),))

    model = Model(read(1), read(2), read(3), Reply("done"))
    history = [Message("system", "s"), *_turn(1, 100), *_turn(2, 100), Message("user", "compare")]
    list(run_turn(fit.Fitted(model), history, OFFERED,
                  run=lambda name, args: {"facts": {"n": 1}, "rows": [{"name": "y" * 60}] * 150}))
    assert all(_size(sent) <= 16_384 for sent in model.sent), [_size(s) for s in model.sent]
    last = [m for m in model.sent[-1] if m.role == "tool"]
    assert "rows" in last[-1].content and not any("rows" in m.content for m in last[:-1])
    assert model.sent[-1][-1].role == "tool", "calls and their results stay together"


def test_a_question_too_big_for_the_window_is_still_whole():
    sent = fit.fit([Message("system", "s"), *_turn(1), Message("user", "q" * 100_000)], [], Model())
    assert [m.role for m in sent] == ["system", "user"] and len(sent[1].content) == 100_000


def test_more_than_eight_calls_in_a_reply_are_refused():
    ran = []
    many = Reply("", tuple(ToolCall(f"c{i}", "search_payments", {}) for i in range(20)))
    model = Model(many, Reply("done"))
    events = list(run_turn(model, [Message("user", "q")], OFFERED, run=lambda n, a: ran.append(n) or {"rows": []}))
    results = [m for m in events[-1].messages if m.role == "tool"]
    assert len(ran) == 8 and len(results) == 20 and "Not run" in results[8].content
    assert events[-1].text == "done"


def test_the_newest_result_loses_rows_from_its_end_before_it_loses_them_all():
    """One read of 40 ordinary rows with every tool offered, in 16k."""
    rows = [{"n": n, "payee": "Corner Chai Stall", "note": "x" * 150} for n in range(40)]
    result = compact_json({"facts": {"count": 45}, "rows": rows, "more": 5})
    history = [Message("system", "s"), Message("user", "q"),
               Message("assistant", "", (ToolCall("a", "search_payments", {}),)),
               Message("tool", result, tool_call_id="a", tool_name="search_payments")]
    wide = [Tool("search_payments", "d" * 36_000, {"type": "object"})]
    sent = fit.fit(history, wide, Model())
    kept = json.loads(sent[-1].content)
    assert 0 < len(kept["rows"]) < 40 and kept["rows"] == rows[:len(kept["rows"])]
    assert kept["more"] == 5 + 40 - len(kept["rows"]) and kept["facts"] == {"count": 45}
    assert fit.size(sent) + fit.tools_size(wide, Model()) + fit.ANSWER_ROOM <= 16_384


def test_tools_count_three_characters_a_token():
    assert 1_000 <= fit.tools_size([Tool("t", "d" * 3_000, {})], Model()) <= 1_020


def test_what_became_of_a_change_is_told_whole_however_old():
    result = Message("tool", '{"change_id":"c","status":"declined","summary":"Add a note"}', tool_call_id="c1")
    assert fit.facts_only(result) == result


def test_a_cut_is_made_once_well_below_the_window_and_stays_made():
    """Each request begins with the one before until the window is nearly full again."""
    model = Model()
    history, sent, breaks = [Message("system", "s")], [], []
    for n in range(40):
        history += _turn(n, 30)[:3]
        sent.append(fit.fit(history, OFFERED, model))
        history.append(_turn(n, 30)[3])
    assert all(_size(s) <= 16_384 for s in sent)
    for n, (before, after) in enumerate(zip(sent, sent[1:], strict=False)):
        if after[:len(before)] != before:
            breaks.append(n + 1)
    assert breaks, "the window filled"
    assert min(b - a for a, b in zip(breaks, breaks[1:], strict=False)) >= 3, breaks
    room = 16_384 - fit.ANSWER_ROOM - fit.tools_size(OFFERED, model) - fit.size(history[:1])
    assert all(fit.size(sent[n][1:]) <= room * 0.75 for n in breaks)


def test_the_oldest_results_go_to_their_facts_first():
    history = [Message("system", "s"), *_turn(1, 40), *_turn(2, 40), *_turn(3, 40), Message("user", "q")]
    wide = [Tool("search_payments", "d" * 30_000, {"type": "object"})]
    sent = fit.fit(history, wide, Model())
    results = [m.content for m in sent if m.role == "tool"]
    assert len(results) == 3 and "rows" not in results[0] and "rows" in results[-1]
