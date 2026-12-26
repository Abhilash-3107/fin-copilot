"""get_overview by_month: several months in one call, by the overview's own figures."""
from __future__ import annotations

import json

import pytest
from chat_helpers import ledger

from finance_copilot.actions import agent
from finance_copilot.chat import amounts, shown, tools

MONEY = ("money_in", "money_out", "invested", "kept")


@pytest.fixture
def conn():
    connection = ledger()
    yield connection
    connection.close()


def months_of(conn) -> list[str]:
    return [r[0] for r in conn.execute("SELECT DISTINCT substr(txn_date, 1, 7) FROM transactions ORDER BY 1")]


def ask(conn, **arguments) -> dict:
    return agent.call(conn, "get_overview", arguments, actor="chat", origin="chat")


def test_each_month_is_what_the_overview_of_that_month_says(conn):
    together = ask(conn, by_month=True)
    assert [r["month"] for r in together["rows"]] == months_of(conn)
    for row in together["rows"]:
        alone = ask(conn, period={"month": row["month"]})
        assert {k: row[k] for k in MONEY} == {k: alone["facts"][k] for k in MONEY}, row["month"]
        assert dict(row["categories"]) == {r["category"]: r["spent"] for r in alone["rows"]}, row["month"]
    for name in MONEY:
        assert together["facts"][name] == pytest.approx(sum(r[name] for r in together["rows"])), name
    assert together["more"] == 0 and together["link"] is None


def test_the_months_of_a_period_and_of_one_account(conn):
    first, second, third, *_ = months_of(conn)
    account = conn.execute("SELECT account_id FROM statements WHERE account_id IS NOT NULL LIMIT 1").fetchone()[0]
    found = ask(conn, by_month=True, account=account, period={"from": f"{second}-01", "to": f"{third}-28"})
    assert [r["month"] for r in found["rows"]] == [second, third]
    assert found["facts"]["period"] == {"from": f"{second}-01", "to": f"{third}-28"}
    for row in found["rows"]:
        cut = ask(conn, account=account, period={"from": f"{row['month']}-01", "to": _end(row["month"], third)})
        assert row["money_out"] == cut["facts"]["money_out"]


def _end(month: str, last: str) -> str:
    from calendar import monthrange

    year, number = map(int, month.split("-"))
    return f"{month}-28" if month == last else f"{month}-{monthrange(year, number)[1]}"


def test_only_the_latest_two_years_of_months(conn):
    account = conn.execute("SELECT id, account_id FROM statements WHERE account_id IS NOT NULL LIMIT 1").fetchone()
    for n in range(30):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, raw_description, amount, debit_credit) "
            "VALUES (?, ?, ?, 'OLD', 10, 'debit')",
            (f"old{n}", account["id"], f"{2021 + n // 12}-{n % 12 + 1:02d}-05"))
    conn.commit()
    found = ask(conn, by_month=True)
    assert [r["month"] for r in found["rows"]] == months_of(conn)[-24:]
    assert found["facts"]["period"]["from"] == f"{months_of(conn)[-24]}-01"


def test_the_screen_is_given_each_categorys_total_over_the_months(conn):
    result = tools.run(conn, "get_overview", {"by_month": True})
    (block,) = shown.blocks([("get_overview", {"by_month": True}, result)], [])
    total: dict[str, float] = {}
    for row in result["rows"]:
        for name, spent in row["categories"]:
            total[name] = total.get(name, 0) + spent
    assert block["kind"] == "totals" and block["title"].startswith("Spending by category, ")
    assert [(r["name"], r["amount"]) for r in block["rows"]] == [
        (n, round(v, 2)) for n, v in sorted(total.items(), key=lambda t: -t[1])[:5]]
    assert block["more"] == len(total) - 5 and block["link"] is None
    assert shown.step_label("get_overview", {"by_month": True}, result).endswith(", month by month")


def test_hidden_amounts_hide_every_figure_of_every_month(conn):
    result = tools.run(conn, "get_overview", {"by_month": True})
    hidden = json.dumps(amounts.Names().hide(result))
    for row in result["rows"]:
        for value in [row[k] for k in MONEY] + [spent for _, spent in row["categories"]]:
            if abs(value) >= 100:
                assert f"{value:g}" not in hidden and str(value) not in hidden


def test_the_months_left_out_are_counted_and_the_months_covered_said(conn):
    account = conn.execute("SELECT id FROM statements WHERE account_id IS NOT NULL LIMIT 1").fetchone()
    for n in range(30):
        conn.execute(
            "INSERT INTO transactions (id, statement_id, txn_date, raw_description, amount, debit_credit) "
            "VALUES (?, ?, ?, 'OLD', 10, 'debit')",
            (f"old{n}", account["id"], f"{2021 + n // 12}-{n % 12 + 1:02d}-05"))
    conn.commit()
    months = months_of(conn)
    result = tools.run(conn, "get_overview", {"by_month": True})
    assert result["more"] == len(months) - 24
    assert result["facts"]["months_covered"] == [months[-24], months[-1]]
    (block,) = shown.blocks([("get_overview", {"by_month": True}, result)], [])
    categories = {name for row in result["rows"] for name, _ in row["categories"]}
    assert block["more"] == max(0, len(categories) - 5)
    assert "months_covered" not in tools.run(conn, "get_overview", {})["facts"]
