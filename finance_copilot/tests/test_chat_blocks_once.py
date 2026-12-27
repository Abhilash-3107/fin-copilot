"""Rows are given to the person once: under the answer, or in a table the answer holds."""
from __future__ import annotations

from chat_helpers import asks, call, says
from test_chat_changes import script, told  # noqa: F401
from test_chat_routes import client, model, new  # noqa: F401

from finance_copilot.chat import shown


def row(payee: str, amount: float) -> dict:
    return {"id": payee, "date": "2026-03-04", "payee": payee, "category": "Food & Dining", "amount": amount,
            "direction": "out"}


def search(*rows: dict) -> list:
    result = {"facts": {"count": len(rows), "total_out": sum(r["amount"] for r in rows), "total_in": 0},
              "rows": list(rows), "more": 0, "link": "#/transactions?category=Food"}
    return [("search_payments", {}, result)]


FOUND = search(row("Chai Point", 40), row("Swiggy", 1234.5), row("Swiggy", 300))
TABLE = """Here they are.

| Date | Payee | Amount |
| --- | --- | ---: |
| 4 March | Chai Point | ₹40 |
| 4 March | **Swiggy** | ₹1,234.50 |
| 4 March | Swiggy | ₹300 |
"""


def test_a_table_of_the_same_rows_leaves_only_the_link():
    (block,) = shown.blocks(FOUND, [], TABLE)
    assert block["rows"] == [] and block["more"] == 0 and block["in_answer"] is True
    assert block["link"] == "/transactions?category=Food" and block["count"] == 3


def test_the_block_stays_unless_every_row_of_it_is_in_the_table():
    short = TABLE.replace("| 4 March | Swiggy | ₹300 |\n", "")
    for text in (short, "Chai Point ₹40, Swiggy ₹1,234.50 and Swiggy ₹300.", "",
                 TABLE.replace("₹300", "₹3,000"), TABLE.replace("Chai Point", "Tea")):
        (block,) = shown.blocks(FOUND, [], text)
        assert len(block["rows"]) == 3 and "in_answer" not in block, text


def test_a_block_with_no_link_is_left_out_whole():
    result = {"facts": {"total_out": 50, "total_in": 0}, "rows": [{"name": "Food", "total_out": 50, "count": 2}],
              "more": 0, "link": None}
    calls = [("summarise_payments", {"group_by": "category"}, result)]
    assert shown.blocks(calls, [], "| Food | ₹50 |") == []
    assert len(shown.blocks(calls, [], "Food: ₹50")[0]["rows"]) == 1


def test_the_answer_as_stored_holds_the_link_and_no_rows(client, script):  # noqa: F811
    conversation = new(client)
    look = call("search_payments", {"filter": {"period": {"month": "2026-03"}}, "limit": 2})

    def table(messages, deadline):
        import json

        found = json.loads(messages[-1].content)["rows"]
        lines = "\n".join(f"| {r['payee']} | {r['amount']} |" for r in found)
        return says(f"| Payee | Amount |\n| --- | --- |\n{lines}")

    script.steps = [asks(look), table]
    message = told(client, conversation, text="Show two of March in a table")
    (block,) = message["blocks"]
    assert block["rows"] == [] and block["in_answer"] is True and block["link"]
    stored = client.get(f"/api/chat/conversations/{conversation}").json()["messages"][-1]
    assert stored["blocks"] == [block]
