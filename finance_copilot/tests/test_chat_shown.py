"""Step labels, figures and blocks."""
from __future__ import annotations

import pytest

from finance_copilot.chat import shown
from finance_copilot.chat.tools import NAMES

JUNK = [
    None, "{oops", {"filter": 3}, {"filter": {"period": "March"}}, {"filter": {"categories": [1, {}]}},
    {"filter": {"period": {"from": "2026-13-01", "to": "2026-13-31"}}}, {"period": {"financial_year": "\u00b2"}},
    {"filter": {"period": {"from": "0000-01-01", "to": "x"}}}, {"month": 7, "group_by": []},
]


@pytest.mark.parametrize("arguments", JUNK)
def test_a_label_for_whatever_the_model_sent(arguments):
    for name in NAMES[:14]:
        label = shown.step_label(name, arguments)
        assert label and name not in label and "_" not in label


@pytest.mark.parametrize("arguments, words", [
    ({"period": {"month": "2026-03"}}, "Looked at March 2026"),
    ({"period": {"financial_year": 2026}}, "Looked at 2026-27"),
    ({"period": {"from": "2026-03-01", "to": "2026-03-31"}}, "Looked at March 2026"),
    ({"period": {"from": "2026-03-02", "to": "2026-03-31"}}, "Looked at 2 March 2026 to 31 March 2026"),
    ({}, "Looked at the latest month"),
])
def test_the_period_in_words(arguments, words):
    assert shown.step_label("get_overview", arguments) == words


def test_a_bare_count_is_no_money_figure():
    found = shown.money_figures("12 payments, 500 in all: \u20b9500 and 1,500", [{"total": 500.0}])
    assert [f["found"] for f in found] == [True, False]


def test_one_figure_from_an_overview_has_no_block():
    result = {"facts": {"month": "2026-03"}, "rows": [{"category": "Food", "spent": 1.0, "count": 1}], "more": 0,
              "link": "#/month/2026-03"}
    calls = [("get_overview", {}, result)]
    assert shown.blocks(calls, [{}]) == []
    (block,) = shown.blocks(calls, [{}, {}])
    assert block == {"kind": "totals", "title": "Spending by category, March 2026",
                     "rows": [{"name": "Food", "amount": 1.0, "count": 1}], "more": 0, "link": "/month/2026-03"}
