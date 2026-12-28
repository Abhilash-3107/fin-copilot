"""The read actions: the registry, the shape of an answer, and agreement with the API.

Every figure an action states is compared with what the route a screen uses returns for
the same scope, over the sample ledger.
"""
from __future__ import annotations

import json
import sqlite3
from datetime import date

import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from finance_copilot.actions import ActionError, Result, action, actions, get_action, registry, run
from finance_copilot.db.connection import init_db
from finance_copilot.db.queries.months import close_month
from finance_copilot.demo_seed import seed

MONTHS = ["2026-08", "2026-09", "2026-10", "2026-11"]


@pytest.fixture(scope="module", autouse=True)
def _today():
    with pytest.MonkeyPatch.context() as mp:
        mp.setenv("FC_TODAY", "2026-11-15")
        yield


@pytest.fixture(scope="module")
def conn(_today):
    conn = sqlite3.connect(":memory:", check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    init_db(conn)
    seed(conn, date(2026, 11, 15))
    # Someone owes money: the sample's own group is settled.
    conn.execute("INSERT INTO transaction_groups (id, name) VALUES ('g_open', 'Dinner')")
    dinner = conn.execute(
        "SELECT id FROM transactions WHERE debit_credit = 'debit' AND txn_date LIKE '2026-11%' ORDER BY amount DESC"
    ).fetchall()
    conn.execute(
        "INSERT INTO transaction_group_members (group_id, transaction_id, txn_type, people) "
        "VALUES ('g_open', ?, 'split', '[\"demo_p03\", \"Old tag\"]')", (dinner[3]["id"],),
    )
    conn.execute(
        "INSERT INTO transaction_group_members (group_id, transaction_id, txn_type, people) "
        "VALUES ('g_open', ?, 'refund', '[\"demo_p02\"]')", (dinner[4]["id"],),
    )
    conn.execute("UPDATE transactions SET review_snoozed_at = '2026-11-15' WHERE id = 'demo_202611_044'")
    conn.executemany(
        "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
        "VALUES (?, 'demo_stmt_2026_11', ?, ?, 'debit', ?)",
        [("card_1", "2026-11-03", 310, "CARD PAYMENT CORNER GROCER LONDON 4821"),
         ("card_2", "2026-11-09", 275, "CARD PAYMENT CORNER GROCER LONDON 5177")],
    )
    conn.commit()
    close_month(conn, "2026-08")
    yield conn
    conn.close()


@pytest.fixture(scope="module")
def api(conn):
    from finance_copilot.api.deps import get_db
    from finance_copilot.main import app

    app.dependency_overrides[get_db] = lambda: conn
    client = TestClient(app)

    def get(path, **params):
        r = client.get(f"/api{path}", params=params)
        assert r.status_code == 200, r.text
        return r.json()

    yield get
    app.dependency_overrides.pop(get_db, None)


@pytest.fixture(scope="module")
def accounts(conn):
    return [r[0] for r in conn.execute("SELECT id FROM accounts ORDER BY name")]


def every_call(conn) -> list[tuple[str, dict]]:
    """Each action with arguments that answer."""
    payment = conn.execute("SELECT id FROM transactions LIMIT 1").fetchone()[0]
    inputs = {
        "summarise_payments": {"group_by": "category"}, "get_payment": {"id": payment},
        "get_person": {"id": "demo_p03"}, "get_group": {"id": "g_open"}, "get_month_status": {"month": "2026-10"},
        "show": {"view": "check"},
    }
    # These two need something to have happened first (test_agent_tools.py).
    later = {"get_change", "get_job"}
    # A question to the person, not a read of the ledger (test_chat_questions.py).
    later.add("ask_about_transactions")
    return [(a.name, inputs.get(a.name, {})) for a in actions() if a.effect == "read" and a.name not in later]


class TestRegistry:
    def test_names_and_arguments(self):
        """What a model or an external agent calls. A change here breaks them: make it on purpose."""
        surface = {a.name: (a.effect, sorted(a.input_schema.get("properties", {}))) for a in actions()}
        assert surface == {
            "add_note": ("write", ["note", "transaction_id"]),
            "ask_about_transactions": ("read", ["transaction_ids"]),
            "apply_to_similar": ("write", ["annotation_id", "transaction_ids"]),
            "confirm_guess": ("write", ["guesses_only", "items"]),
            "forget_payee": ("write", ["counterparty_key", "direction"]),
            "pair_movements": ("write", ["transaction_id", "with_transaction_id"]),
            "set_category": ("write", ["how", "source", "transaction_ids", "values"]),
            "set_tags": ("write", ["tags", "transaction_id"]),
            "skip_item": ("write", ["transaction_id"]),
            "unpair_movements": ("write", ["transaction_id"]),
            "unsnooze": ("write", []),
            "rename_transaction": ("write", ["name", "transaction_id"]),
            "add_person": ("write", ["name", "relationship", "upi"]),
            "add_to_group": ("write", ["group_id", "people", "role", "transaction_id", "txn_type"]),
            "apply_rule": ("write", ["rule_id", "skip_transaction_ids"]),
            "clear_statement_labels": ("write", ["statement_id"]),
            "close_month": ("write", ["month"]),
            "create_category": ("write", ["name"]),
            "create_group": ("write", ["labels", "name", "note"]),
            "create_policy": ("write", ["category", "kind", "max_amount", "subcategory"]),
            "create_rule": ("write", ["category", "merchant", "pattern", "subcategory"]),
            "create_subcategory": ("write", ["name", "parent_id"]),
            "delete_group": ("write", ["group_id"]),
            "delete_person": ("write", ["person_id"]),
            "delete_policy": ("write", ["policy_id"]),
            "delete_rule": ("write", ["rule_id"]),
            "delete_statement": ("write", ["statement_id"]),
            "dismiss_lookalike": ("write", ["keep_id", "merge_id"]),
            "map_orphan": ("write", ["category_id", "name", "target_id"]),
            "merge_subcategories": ("write", ["source_id", "target_id"]),
            "move_statement": ("write", ["account_id", "name", "new_account", "statement_id"]),
            "remove_from_group": ("write", ["group_id", "transaction_id"]),
            "rename_account": ("write", ["account_id", "name"]),
            "rename_payee": ("write", ["name", "transaction_id"]),
            "rename_subcategory": ("write", ["category_id", "name"]),
            "reopen_month": ("write", ["month"]),
            "update_group": ("write", ["group_id", "labels", "name", "note"]),
            "update_group_member": ("write", ["group_id", "labels", "people", "role", "transaction_id", "txn_type"]),
            "update_person": ("write", ["name", "person_id", "relationship", "upi"]),
            "update_policy": ("write", ["category", "enabled", "max_amount", "policy_id", "subcategory"]),
            "update_rule": ("write", ["category", "enabled", "merchant", "pattern", "rule_id", "subcategory"]),
            "add_statement": ("write", ["asked_as", "changed_ns", "device", "inode", "modified_ns", "path", "size"]),
            "clear_memory": ("write", []),
            "create_backup": ("write", []),
            "delete_all_data": ("write", []),
            "rebuild_memory": ("write", []),
            "restore_backup": ("write", ["id"]),
            "set_assistant_access": ("write", ["mode", "revoke"]),
            "set_model": ("write", ["embedding_provider", "llm_base_url", "llm_model", "llm_provider",
                                    "local_llm_model", "ollama_model", "ollama_url"]),
            "start_sorting": ("write", ["month", "statement_id"]),
            "update_settings": ("write", ["confidence_percent", "developer_mode"]),
            "get_change": ("read", ["id"]),
            "get_job": ("read", ["id"]),
            "get_settings": ("read", []),
            "list_permissions": ("read", []),
            "list_restore_points": ("read", []),
            "show": ("read", ["filter", "view"]),
            "get_group": ("read", ["id", "limit"]),
            "get_month_status": ("read", ["month"]),
            "get_overview": ("read", ["account", "by_month", "period"]),
            "get_payment": ("read", ["id"]),
            "get_person": ("read", ["id"]),
            "get_sort_queue": ("read", ["limit"]),
            "list_accounts": ("read", []),
            "list_categories": ("read", []),
            "list_groups": ("read", []),
            "list_people": ("read", []),
            "list_recurring": ("read", ["account", "month"]),
            "list_rules": ("read", []),
            "search_payments": ("read", ["filter", "limit", "sort"]),
            "summarise_payments": ("read", ["filter", "group_by", "limit", "sort"]),
        }
        wanted = get_action("search_payments").input_schema["$defs"]
        assert sorted(wanted["TransactionFilter"]["properties"]) == [
            "accounts", "amount", "categories", "direction", "payee", "period", "person", "state",
            "subcategories", "tags", "text",
        ]
        assert sorted(wanted["Period"]["properties"]) == ["financial_year", "from", "month", "to"]

    def test_schemas_are_tool_definitions(self):
        for a in actions():
            assert a.summary and len(a.summary) < 200
            schema = a.input_schema
            # Tool formats take an object at the top, never a union.
            assert schema["type"] == "object" and "anyOf" not in schema
            assert schema["additionalProperties"] is False
            if a.effect == "read" and not a.chat_only:
                assert {"facts", "rows", "more", "link", "ref"} <= set(a.output_schema["properties"])
            assert '"title": "' not in json.dumps([schema, a.output_schema])

    def test_an_action_must_be_whole(self, monkeypatch):
        monkeypatch.setattr(registry, "_registry", {})

        class Model(BaseModel):
            pass

        class Read:
            Input = Output = Model

            @staticmethod
            def run(conn, inp):
                return Model()

        action(name="a", effect="read", summary="A")(Read)
        with pytest.raises(ValueError, match="already"):
            action(name="a", effect="read", summary="A")(Read)
        with pytest.raises(TypeError, match="apply"):
            action(name="b", effect="write", summary="B")(Read)
        unrecorded = type("D", (), {"Input": Model, "Output": Model, "recorded": False,
                                    "apply": staticmethod(lambda *a: Model())})
        with pytest.raises(TypeError, match="undo"):
            action(name="d", effect="write", summary="D")(unrecorded)
        with pytest.raises(TypeError, match="Output"):
            action(name="c", effect="read", summary="C")(type("C", (), {"Input": Model}))

    def test_a_write_never_runs_as_a_read(self, conn, monkeypatch):
        monkeypatch.setattr(registry, "_registry", {})
        steps = {m: staticmethod(lambda *a: pytest.fail("ran")) for m in ("run", "apply")}
        action(name="w", effect="write", summary="W")(type("W", (), {"Input": BaseModel, "Output": BaseModel, **steps}))
        with pytest.raises(TypeError, match="cannot be run as a read"):
            run(conn, "w", {})

    @pytest.mark.parametrize("name, data, code, says", [
        ("nope", {}, "unknown_action", "nope"),
        ("search_payments", {"filter": {"peroid": {}}}, "invalid_input", "filter.peroid"),
        ("search_payments", {"limit": 101}, "invalid_input", "limit"),
        ("search_payments", {"filter": {"categories": ["Fod"]}}, "not_found", "Fod"),
        ("get_payment", {"id": "gone"}, "not_found", "gone"),
        ("get_person", {"id": "gone"}, "not_found", "list_people"),
        ("get_group", {"id": "gone"}, "not_found", "list_groups"),
        ("get_overview", {"account": "gone"}, "not_found", "gone"),
        ("list_recurring", {"account": "gone"}, "not_found", "gone"),
        ("get_month_status", {"month": "2026-13"}, "invalid_input", "month"),
    ])
    def test_errors_say_what_to_change(self, conn, name, data, code, says):
        with pytest.raises(ActionError) as e:
            run(conn, name, data)
        assert e.value.code == code and says in e.value.message
        assert not conn.in_transaction


class TestShape:
    def test_every_read_answers_in_the_one_shape_and_writes_nothing(self, conn):
        before = list(conn.iterdump())
        for name, data in every_call(conn):
            out = run(conn, name, data)
            assert isinstance(out, Result) and out.ref.startswith("r_")
            assert out.link.startswith("#/")
            sent = json.loads(out.model_dump_json(by_alias=True))
            assert set(sent) == {"facts", "rows", "more", "link", "link_omits", "ref"}
        assert list(conn.iterdump()) == before
        assert not conn.in_transaction

    def test_an_empty_ledger(self):
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        init_db(conn)
        for name, data in (("search_payments", {}), ("summarise_payments", {"group_by": "payee"}),
                           ("list_accounts", {}), ("list_people", {}), ("get_sort_queue", {}),
                           ("get_month_status", {"month": "2026-11"}),
                           ("get_overview", {"period": {"financial_year": 2026}})):
            assert run(conn, name, data).rows == []
        with pytest.raises(ActionError, match="no transactions yet"):
            run(conn, "get_overview")

    def test_the_totals_and_the_rows_are_of_one_moment(self, tmp_path):
        """A payment written while an action runs is in neither or in both."""
        from finance_copilot.db.connection import get_migrated_db

        path = str(tmp_path / "ledger.db")
        reader, writer = get_migrated_db(path), get_migrated_db(path)
        seed(writer, date(2026, 11, 15))
        handler = get_action("search_payments").handler
        real = handler.run

        def read_twice(conn, inp):
            first = real(conn, inp)
            writer.execute("DELETE FROM annotations")
            writer.commit()
            return first, real(conn, inp)

        with pytest.MonkeyPatch.context() as mp:
            mp.setattr(handler, "run", staticmethod(read_twice))
            first, second = run(reader, "search_payments", {"filter": {"state": "sorted"}})
        assert first.facts == second.facts and first.facts.count > 0
        assert run(reader, "search_payments", {"filter": {"state": "sorted"}}).facts.count == 0
        reader.close()
        writer.close()


class TestPayments:
    @pytest.mark.parametrize("wanted, params", [
        ({}, {}),
        ({"period": {"month": "2026-10"}}, {"month": "2026-10"}),
        ({"categories": ["Food & Dining"], "direction": "out"}, {"category": "Food & Dining", "direction": "out"}),
        ({"payee": "swiggy"}, {"payee_key": "SWIGGY"}),
        ({"person": "demo_p03"}, {"person": "neha.gupta@paytm"}),
        ({"text": "no such words"}, {"q": "no such words"}),
    ])
    def test_search_totals_everything_and_caps_the_rows(self, conn, api, wanted, params):
        totals = api("/transactions/summary", **params)
        for limit in (1, 5, 100):
            out = run(conn, "search_payments", {"filter": wanted, "limit": limit})
            assert (out.facts.count, out.facts.total_in, out.facts.total_out) == (
                totals["count"], totals["money_in"], totals["money_out"])
            listed = api("/transactions", limit=limit, include="annotation", **params)
            assert [r.id for r in out.rows] == [t["id"] for t in listed]
            assert out.more == totals["count"] - len(listed)
        for row, t in zip(out.rows, listed, strict=True):
            assert (row.date, row.payee, row.note, row.amount, row.account) == (
                t["txn_date"], t["payee"], t["note"], t["amount"], t["account_label"])

    def test_search_largest_first(self, conn):
        rows = run(conn, "search_payments", {"filter": {"direction": "out"}, "sort": "largest", "limit": 5}).rows
        top = conn.execute("SELECT amount FROM transactions WHERE debit_credit = 'debit' ORDER BY amount DESC LIMIT 5")
        assert [r.amount for r in rows] == [r[0] for r in top]

    @pytest.mark.parametrize("group_by", ["category", "payee", "month", "account"])
    @pytest.mark.parametrize("wanted", [{}, {"period": {"month": "2026-10"}}, {"direction": "out", "state": "sorted"}])
    def test_groups_add_up_to_the_whole(self, conn, group_by, wanted):
        out = run(conn, "summarise_payments", {"filter": wanted, "group_by": group_by, "limit": 100})
        assert out.more == 0 and out.facts.groups == len(out.rows)
        assert sum(r.count for r in out.rows) == out.facts.count
        assert sum(r.total_in for r in out.rows) == pytest.approx(out.facts.total_in)
        assert sum(r.total_out for r in out.rows) == pytest.approx(out.facts.total_out)
        few = run(conn, "summarise_payments", {"filter": wanted, "group_by": group_by, "limit": 1})
        assert few.facts == out.facts and few.more == len(out.rows) - 1 and few.rows == out.rows[:1]

    def test_each_group_is_what_its_filter_finds(self, conn, api, accounts):
        for group_by, param in (("category", "category"), ("month", "month"), ("account", "account_id")):
            for row in run(conn, "summarise_payments", {"group_by": group_by, "limit": 100}).rows:
                found = api("/transactions/summary", **{param: row.id or row.name})
                assert (row.count, row.total_in, row.total_out) == (found["count"], found["money_in"], found["money_out"])

    @pytest.mark.parametrize("month", MONTHS)
    def test_groups_agree_with_money_map(self, conn, api, month):
        insights = api("/insights", month=month)
        wanted = {"period": {"month": month}, "direction": "out"}
        by_category = {r.name: r for r in run(
            conn, "summarise_payments", {"filter": wanted, "group_by": "category", "limit": 100}).rows}
        spending = [c for c in insights["categories"] if c["count"]]
        assert spending
        for c in spending:
            assert (by_category[c["category"]].total_out, by_category[c["category"]].count) == (c["gross"], c["count"])
        payees = run(conn, "summarise_payments", {
            "filter": {**wanted, "categories": [c["category"] for c in spending]}, "group_by": "payee", "limit": 10,
        }).rows
        assert sorted((r.total_out, r.count, r.name) for r in payees if r.name != "No payee") == sorted(
            (m["total"], m["count"], m["name"]) for m in insights["merchants"])

    def test_people_agree_with_the_people_page(self, conn, api):
        rows = {r.id: r for r in run(conn, "summarise_payments", {"group_by": "person", "limit": 100}).rows}
        for p in api("/people"):
            if p["stats"]["matched"]:
                r = rows.pop(p["id"])
                assert (r.count, r.total_out, r.total_in) == (
                    p["stats"]["matched"], p["stats"]["sent"], p["stats"]["received"])
        assert list(rows) == [None]

    def test_one_payment(self, conn, api):
        paired = conn.execute("SELECT txn_a FROM transaction_links WHERE link_type = 'transfer'").fetchone()[0]
        guessed = run(conn, "search_payments", {"filter": {"state": "guessed"}}).rows[0].id
        unlabelled = conn.execute(
            "SELECT t.id FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id WHERE a.id IS NULL"
        ).fetchone()[0]
        for txn_id, state in ((paired, "sorted"), (guessed, "guessed"), (unlabelled, "unsorted"), ("demo_202609_044", "sorted")):
            t = api(f"/transactions/{txn_id}")
            out = run(conn, "get_payment", {"id": txn_id})
            [row] = out.rows
            assert (row.payee, row.amount, row.printed_line, row.tags, row.balance_after) == (
                t["payee"], t["amount"], t["raw_description"], t["tags"], t["running_balance"])
            assert row.state == state
            assert [g.id for g in row.groups] == [g["id"] for g in api(f"/groups/for-transaction/{txn_id}")]
            assert (row.paired_with.payment_id if row.paired_with else None) == (t["transfer"] or {}).get("transaction_id")
            assert [h.what for h in row.history] == (["added"] if state == "unsorted" else ["added", "sorted"])
            assert out.link == f"#/transactions?txn={txn_id}"
        assert row.groups


class TestOverview:
    @pytest.mark.parametrize("month", [None, *MONTHS])
    @pytest.mark.parametrize("which", [None, 0, 1])
    def test_a_month_is_the_months_insights(self, conn, api, accounts, month, which):
        account = accounts[which] if which is not None else None
        scope = {k: v for k, v in (("month", month), ("account_id", account)) if v}
        want = api("/insights", **scope)
        out = run(conn, "get_overview", {"period": {"month": month} if month else None, "account": account})
        f, v = out.facts, want["verdict"]
        assert f.month == want["month"] == (month or "2026-11")
        for name in ("money_in", "money_out", "invested", "kept", "earned", "kept_rate"):
            assert getattr(f, name) == v[name]
        assert (f.previous is None) == (v["prev"] is None)
        if v["prev"]:
            for name in ("money_in", "money_out", "invested", "kept"):
                assert getattr(f.previous, name) == v["prev"][name]
                assert getattr(f.change, name) == round(v[name] - v["prev"][name], 2)
        assert [(r.category, r.spent, r.before_refunds, r.count, r.previous, r.change) for r in out.rows] == [
            (c["category"], c["net"], c["gross"], c["count"], c["prev_net"], c["delta"]) for c in want["categories"]]
        assert sum(r.spent for r in out.rows) + sum(o.total for o in f.other_out) == pytest.approx(f.money_out)
        assert f.to_sort.unsorted_out == want["unexplained"]["total"]
        assert out.link_omits == (["account"] if account else [])

    def test_what_is_left_to_sort_is_the_checklists(self, conn, api):
        for month in MONTHS:
            steps = api(f"/months/{month}")["checklist"]
            left = run(conn, "get_overview", {"period": {"month": month}}).facts.to_sort
            assert (left.unsorted, left.guessed) == (steps["uncategorised"]["count"], steps["to_confirm"]["count"])

    def test_a_longer_period_is_the_sum_of_its_months(self, conn, api):
        for period, names in (
            ({"financial_year": 2026}, [f"2026-{m:02}" for m in range(4, 12)]),
            ({"from": "2026-08-01"}, MONTHS), ({"from": "2026-08-01", "to": "2026-11-30"}, MONTHS),
        ):
            months = [api("/insights", month=m) for m in names]
            out = run(conn, "get_overview", {"period": period})
            for name in ("money_in", "money_out", "invested", "kept", "earned"):
                assert getattr(out.facts, name) == pytest.approx(sum(m["verdict"][name] for m in months))
            for row in out.rows:
                nets = [c["net"] for m in months for c in m["categories"] if c["category"] == row.category]
                assert row.spent == pytest.approx(sum(nets))
            assert out.facts.previous is None and out.facts.month is None and out.link is None

    @pytest.mark.parametrize("name, data", [
        ("get_overview", {"period": {"month": "2020-01"}}), ("list_recurring", {"month": "2020-01"}),
    ])
    def test_a_month_without_payments_is_not_answered_with_another(self, conn, name, data):
        with pytest.raises(ActionError, match="from 2025-11 to 2026-11"):
            run(conn, name, data)

    def test_recurring(self, conn, api, accounts):
        for scope in ({}, {"month": "2026-10"}, {"account": accounts[0]}):
            params = {("account_id" if k == "account" else k): v for k, v in scope.items()}
            want = api("/insights", **params)
            out = run(conn, "list_recurring", scope)
            assert [(r.payee, r.amount, r.last_paid, r.paid_this_month, r.active) for r in out.rows] == [
                (i["name"], i["amount"], i["last_date"], i["paid_on"], i["active"]) for i in want["recurring"]]
            assert out.rows
            assert (out.facts.monthly_total, out.facts.monthly_count) == (
                want["recurring_summary"]["monthly_total"], want["recurring_summary"]["count"])


class TestPeople:
    def test_people(self, conn, api):
        want = api("/people")
        out = run(conn, "list_people")
        assert [(r.id, r.name, r.balance, r.sent, r.received) for r in out.rows] == [
            (p["id"], p["name"], p["balance"], p["stats"]["sent"], p["stats"]["received"]) for p in want]
        assert any(p["tag_only"] for p in want)
        assert out.facts.owed_to_you > 0 and out.facts.you_owe == 0
        assert out.facts.owed_to_you == pytest.approx(sum(p["balance"] for p in want if p["balance"] > 0))
        for p in want:
            one = run(conn, "get_person", {"id": p["id"]})
            assert one.facts.balance == p["balance"] == pytest.approx(sum(r.balance for r in one.rows))
            assert [r.group_id for r in one.rows] == [g["group_id"] for g in p["balance_by_group"]]
            assert one.link.startswith("#/transactions?" if p["upi"] else "#/people")

    def test_groups(self, conn, api):
        want = api("/groups")
        out = run(conn, "list_groups")
        assert out.facts.count == len(want) == 2
        for row, g in zip(out.rows, want, strict=True):
            s = g["summary"]
            assert (row.id, row.payments, row.spent, row.received, row.your_share, row.owed_to_you, row.you_owe) == (
                g["id"], s["member_count"], s["spend"], s["received"], s["your_share"],
                s["owed_to_you"]["total"], s["you_owe"]["total"])
            one = run(conn, "get_group", {"id": g["id"], "limit": 1})
            full = api(f"/groups/{g['id']}")
            assert one.facts.your_share == s["your_share"]
            assert [(o.person, o.balance) for o in one.facts.settle_up] == [(o["name"], o["net"]) for o in s["settle_up"]]
            assert one.rows[0].payment_id == full["members"][0]["id"]
            assert one.more == len(full["members"]) - 1
        people = run(conn, "get_group", {"id": "g_open"}).rows
        assert {name for r in people for name in r.people} == {"Neha Gupta", "Old tag", "Rahul Mehta"}


class TestLedger:
    def test_categories(self, conn, api):
        flat = api("/categories")
        rows = run(conn, "list_categories").rows
        assert [r.name for r in rows] == [c["name"] for c in flat if c["parent_id"] is None]
        assert sum(len(r.subcategories) for r in rows) == sum(c["parent_id"] is not None for c in flat)

    def test_accounts(self, conn, api):
        want, books = api("/accounts"), {a["id"]: a for a in api("/accounts/books")["accounts"]}
        rows = run(conn, "list_accounts").rows
        assert [(r.id, r.name, r.balance, r.statements) for r in rows] == [
            (a["id"], a["account_label"], a["balance"], a["statement_count"]) for a in want]
        for r in rows:
            assert r.balanced is True and r.covered
            assert bool(r.gaps) == any(c["gap"] for c in books[r.id]["cells"].values())

    def test_a_gap_and_a_balance_that_is_off(self, conn):
        conn.execute("SAVEPOINT gap")
        try:
            sbi = conn.execute("SELECT id FROM accounts WHERE name = 'SBI savings'").fetchone()[0]
            conn.execute(
                "INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id, printed_start, "
                "printed_end, balance_checked, balance_consistent) "
                "VALUES ('early', 'sbi', '1', '2025-08', ?, '2025-08-01', '2025-08-31', 4, 3)", (sbi,))
            row = next(r for r in run(conn, "list_accounts").rows if r.id == sbi)
            assert [(g.start, g.end) for g in row.gaps][0][0] == "2025-09-01"
            assert row.covered[0].end == "2025-08-31"
            assert row.balanced is False
        finally:
            conn.execute("ROLLBACK TO gap")
            conn.execute("RELEASE gap")
            conn.rollback()

    def test_rules(self, conn, api):
        mine, learned = api("/rules"), api("/annotations/learned-rules")
        out = run(conn, "list_rules")
        assert (out.facts.your_rules, out.facts.remembered_payees) == (len(mine), len(learned))
        assert mine and learned
        assert [(r.matches, r.category) for r in out.rows] == (
            [(r["pattern"], r["category"]) for r in mine] + [(r["payee"], r["category"]) for r in learned])

    def test_sort_queue(self, conn, api):
        items, counts = api("/annotations/review-queue"), api("/annotations/review-queue/counts")
        questions: dict[str, list[dict]] = {}
        for i in items:
            questions.setdefault(i["group_key"], []).append(i)
        out = run(conn, "get_sort_queue", {"limit": 100})
        assert out.facts.waiting == counts["unsorted"] + counts["guesses"] == len(items)
        assert (out.facts.unsorted, out.facts.guessed, out.facts.skipped) == (
            counts["unsorted"], counts["guesses"], counts["set_aside"])
        assert counts["set_aside"] == 1
        assert out.facts.questions == len(questions)
        for row, group in zip(out.rows, questions.values(), strict=True):
            assert row.payment_ids == [i["transaction_id"] for i in group][:20]
            assert row.total == pytest.approx(sum(i["amount"] for i in group))
            assert [(s.category, s.subcategory, s.reason) for s in row.suggestions] == [
                (s["category"], s["subcategory"], s["reason"]) for s in group[0]["suggestions"]]
        assert any(row.suggestions for row in out.rows)
        # One payee is one question however it was paid, as on Check: the tests above pass on
        # a queue where every payee has a UPI key, so this one has a card payee, twice.
        assert max(len(g) for g in questions.values() if not g[0]["counterparty_key"]) == 2
        few = run(conn, "get_sort_queue", {"limit": 2})
        assert few.facts == out.facts and few.more == len(questions) - 2

    def test_month_status(self, conn, api):
        for month, state in (("2026-08", "closed"), ("2026-10", "ready"), ("2026-11", "open"), ("2027-01", "open")):
            want = api(f"/months/{month}")
            f = (out := run(conn, "get_month_status", {"month": month})).facts
            steps = want["checklist"]
            assert want["state"] == state and f.can_close == (state == "ready")
            # A month with guesses to check may be closed, but it is not done.
            waits = state != "closed" and f.to_confirm > 0
            assert f.state == ("open" if waits else state)
            at = want["closed_at"]
            assert f.closed_at == (at and at.replace(" ", "T") + "Z")
            assert (f.unsorted, f.unsorted_total, f.to_confirm, f.days_left) == (
                steps["uncategorised"]["count"], steps["uncategorised"]["amount"],
                steps["to_confirm"]["count"], steps["month_over"]["days_left"])
            assert f.steps_left == ([] if state == "closed" else [n for n, step in steps.items() if not step["done"]])
            assert ("to_confirm" in f.steps_left) == waits
            assert [(r.id, r.statements) for r in out.rows] == [
                (a["account_id"], a["state"]) for a in steps["statements"]["accounts"]]
