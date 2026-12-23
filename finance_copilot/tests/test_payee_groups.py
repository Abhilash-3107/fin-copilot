"""One key per payee for reading (db/queries/payee.payee_groups): repeating charges, top payees,
Check and the Transactions drill group the same way, whatever way of paying a bank prints.
All lines here are invented."""
from __future__ import annotations

import pytest
import ulid
from fastapi.testclient import TestClient
from test_insights_accounts import add_account, make_conn
from test_month_state import statement

from finance_copilot.api.deps import get_db
from finance_copilot.db.queries.habits import habits
from finance_copilot.db.queries.insights import summarize_insights
from finance_copilot.db.queries.payee import payee_groups
from finance_copilot.db.queries.transactions import list_transactions, summarize_transactions
from finance_copilot.main import app
from finance_copilot.parsers.description import parse_description
from finance_copilot.pipeline.counterparty import normalize_identity

MONTHS = (7, 8, 9, 10, 11)


@pytest.fixture(autouse=True)
def pinned_today(monkeypatch):
    monkeypatch.setenv("FC_TODAY", "2026-12-05")


@pytest.fixture
def conn():
    conn = make_conn()
    conn.execute("DELETE FROM statements")
    account_id = add_account(conn, "a")
    for m in MONTHS:
        statement(conn, account_id, f"m{m}", f"2026-{m:02d}-01", f"2026-{m:02d}-{30 if m in (9, 11) else 31}")
    yield conn
    conn.close()


@pytest.fixture
def client(conn):
    app.dependency_overrides[get_db] = lambda: conn
    yield TestClient(app)
    app.dependency_overrides.pop(get_db, None)


def add(conn, month, day, raw, amount, dc="debit", category=None, merchant=None, source="manual", confidence=1.0):
    """A transaction as ingest stores it: the key is the UPI one, and no other line has one."""
    txn_id = str(ulid.ULID())
    conn.execute(
        "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description, counterparty_key) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        (txn_id, f"m{month}", f"2026-{month:02d}-{day:02d}", amount, dc, raw, normalize_identity(raw)),
    )
    if category:
        conn.execute(
            "INSERT INTO annotations (id, transaction_id, category, merchant, confidence, source) VALUES (?, ?, ?, ?, ?, ?)",
            (str(ulid.ULID()), txn_id, category, merchant, confidence, source),
        )
    return txn_id


def keys_of(conn, ids):
    keys = payee_groups(conn).keys
    return [keys.get(i) for i in ids]


# Each line as one country prints it, month after month.
REPEATING = {
    "card": lambda m: f"CARD PAYMENT TO GYM ORBIT 4821 LONDON GB ON {3:02d}-{m:02d}-2026",
    "card, masked number": lambda m: f"VISA PURCHASE XXXX4417 STREAMBOX AMSTERDAM {5:02d} {'JUL AUG SEP OCT NOV'.split()[m - 7]}",
    "direct debit": lambda m: f"DIRECT DEBIT AQUA WATER REF 00{m}8812345",
    "standing order": lambda m: "STANDING ORDER M PETROV RENT",
    "ACH": lambda m: f"ACH DEBIT CITY POWER CO ID:99120{m}4 {m:02d}/04/26",
    "SEPA": lambda m: f"SEPA-LASTSCHRIFT STADTWERKE BONN DE8937040044053201{m:02d}00 MNDT{m}0092231",
    "hyphenated": lambda m: f"NEFT-N1234567{m:02d}89-SUNRISE SOCIETY MAINTENANCE",
}
ON_ITS_OWN = [
    "ATM WITHDRAWAL HIGH STREET 4411", "CASH WDL 000123", "NWD-512345XXXXXX1234-MUMBAI", "GELDAUTOMAT 44001 BONN",
    "RETRAIT DAB 12/11 PARIS", "CHEQUE 000123", "CHQ PAID-CTS 551122", "CHECK #1043", "TRANSFER 99887766",
    "ONLINE TRANSFER TO 12345678", "FASTER PAYMENT", "123456789012", "NEFT-N123456789", "CARD PAYMENT",
    "SEPA DIRECT DEBIT DE89370400440532013000", "DIRECT DEBIT 00981", "STANDING ORDER 12 NOV",
    "ONLINE BANKING TRANSFER REF 8812345 ON 12-11-2026",
]


@pytest.mark.parametrize("line", REPEATING.values(), ids=REPEATING)
def test_a_payee_has_one_key_month_after_month(conn, line):
    ids = [add(conn, m, 3, line(m), 20) for m in MONTHS]
    keys = keys_of(conn, ids)
    assert keys[0] and len(set(keys)) == 1, keys
    assert all(parse_description(line(m)).rail != "upi" for m in MONTHS)


@pytest.mark.parametrize("raw", ON_ITS_OWN)
def test_a_line_with_no_name_in_it_has_no_key(conn, raw):
    ids = [add(conn, m, 3, raw, 20) for m in MONTHS]
    assert keys_of(conn, ids) == [None] * 5


def test_a_merchant_on_one_row_names_the_line_for_all_of_them(conn):
    named = add(conn, 7, 3, "CARD PAYMENT GYM ORBIT 110", 20, category="Health", merchant="Orbit Fitness", source="rule")
    by_hand = add(conn, 8, 3, "CARD PAYMENT GYM ORBIT 120", 20, category="Health")
    bare = add(conn, 9, 3, "CARD PAYMENT GYM ORBIT 130", 20)
    other_line = add(conn, 9, 4, "ORBIT APP STORE", 5, category="Health", merchant="orbit  fitness")
    assert keys_of(conn, [named, by_hand, bare, other_line]) == ["ORBIT FITNESS"] * 4
    assert payee_groups(conn).labels["ORBIT FITNESS"] == "Orbit Fitness"


@pytest.mark.parametrize("merchant", ["ATM", "Transfer", "Unknown", "N/A", "Cash withdrawal", "  "])
def test_a_merchant_that_names_nobody_groups_nothing(conn, merchant):
    a = add(conn, 7, 3, "TRANSFER 1", 20, category="Shopping", merchant=merchant)
    b = add(conn, 8, 3, "PAYMENT 2", 20, category="Shopping", merchant=merchant)
    assert keys_of(conn, [a, b]) == [None, None]


def test_a_cash_withdrawal_stays_on_its_own_whatever_merchant_it_was_given(conn):
    ids = [add(conn, m, 3, "ATM WITHDRAWAL HIGH STREET", 40, category="Shopping", merchant="Riverbank") for m in MONTHS]
    assert keys_of(conn, ids) == [None] * 5


def test_upi_payees_keep_their_key_and_reading_writes_nothing(conn):
    upi = add(conn, 7, 3, "UPI/Ravi Kumar/512345678901/Lunch", 90, category="Food & Dining", merchant="Ravi's Kitchen")
    card = add(conn, 8, 3, "STANDING ORDER M PETROV", 90)
    before = conn.total_changes
    assert keys_of(conn, [upi, card]) == ["RAVI KUMAR", "STANDING ORDER M PETROV"]
    assert conn.total_changes == before
    assert conn.execute("SELECT counterparty_key FROM transactions WHERE id = ?", (card,)).fetchone()[0] is None


def repeating_ledger(conn):
    for m in MONTHS:
        for i, line in enumerate(REPEATING.values()):
            add(conn, m, 3 + i, line(m), 100 + i * 10, category="Bills & Utilities" if i % 2 else None)
        add(conn, m, 20, f"ATM WITHDRAWAL HIGH STREET {m}", 500)
        add(conn, m, 21, f"CHEQUE 00{m}", 700)
        add(conn, m, 22, f"TRANSFER 8812{m}", 900)


def test_repeating_charges_list_every_way_of_paying(conn):
    repeating_ledger(conn)
    result = habits(conn, months=6)
    amounts = sorted(i["amount"] for i in result["recurring"])
    assert amounts == [100 + i * 10 for i in range(len(REPEATING))]
    names = {i["name"] for i in result["recurring"]}
    assert "STANDING ORDER M PETROV RENT" in names and "DIRECT DEBIT AQUA WATER" in names, names
    # The month page reads the same list, and its total is the sum of it.
    month = summarize_insights(conn, "2026-11")
    assert {(i["name"], i["amount"]) for i in month["recurring"]} == {(i["name"], i["amount"]) for i in result["recurring"]}
    assert month["recurring_summary"]["monthly_total"] == sum(amounts)
    assert next(f for f in result["findings"] if f["type"] == "recurring_total")["monthly"] == sum(amounts)


def test_every_drill_link_opens_exactly_the_rows_it_adds_up(conn, client):
    repeating_ledger(conn)
    add(conn, 11, 9, "CARD PAYMENT TO GYM ORBIT 9 LONDON GB", 7, category="Health", merchant="Orbit")
    month = summarize_insights(conn, "2026-11")
    for item in habits(conn, months=6)["recurring"]:
        listed = list_transactions(conn, payee_keys=item["keys"])
        assert len(listed) == len(MONTHS) + (item["name"] == "Orbit"), item["name"]
        total = summarize_transactions(conn, payee_keys=item["keys"])
        assert total["count"] == len(listed) and total["money_out"] == sum(r["amount"] for r in listed)
        # The route the link opens, with the key in the address.
        served = client.get("/api/transactions", params={"payee_key": item["keys"]}).json()
        assert {r["id"] for r in served} == {r["id"] for r in listed}
    for payee in month["merchants"]:
        drill = summarize_transactions(conn, month="2026-11", payee_keys=payee["keys"])
        assert (drill["count"], drill["money_out"]) == (payee["count"], payee["total"]), payee["name"]
    assert month["merchants"], "top payees include lines with no UPI payee"


def test_a_payee_key_nobody_has_lists_nothing(conn):
    add(conn, 7, 3, "STANDING ORDER M PETROV", 90)
    assert list_transactions(conn, payee_keys=["NOBODY"]) == []


def queue(client):
    return client.get("/api/annotations/review-queue").json()


def test_check_asks_once_per_payee_and_one_undo_takes_the_answer_back(conn, client):
    repeating_ledger(conn)
    add(conn, 11, 25, "CARD PAYMENT TO GYM ORBIT 4821 LONDON GB", 20, dc="credit")
    items = queue(client)
    groups = {}
    for item in items:
        groups.setdefault(item["group_key"], []).append(item)
    # Money in and money out are never one question.
    assert all(len({i["debit_credit"] for i in g}) == 1 for g in groups.values())
    water = [g for g in groups.values() if "AQUA WATER" in g[0]["raw_description"]]
    assert [len(g) for g in water] == [5]
    assert water[0][0]["payee_all"] == "DIRECT DEBIT AQUA WATER"
    # Cash, cheques and plain transfers are each asked about by themselves.
    for word in ("ATM", "CHEQUE", "TRANSFER 8812"):
        sizes = [len(g) for g in groups.values() if g[0]["raw_description"].startswith(word)]
        assert sizes == [1] * 5, word
    before = queue(client)
    res = client.post("/api/annotations/bulk-label", json={
        "transaction_ids": [i["transaction_id"] for i in water[0]],
        "label": {"category": "Bills & Utilities", "subcategory": None, "tags": []},
    })
    assert res.status_code == 200, res.text
    assert not [i for i in queue(client) if "AQUA WATER" in i["raw_description"]]
    undo = client.post("/api/annotations/review-queue/undo", json={"token": res.json()["undo_token"]})
    assert undo.status_code == 200, undo.text
    assert [i["transaction_id"] for i in queue(client)] == [i["transaction_id"] for i in before]


@pytest.mark.parametrize("amounts, units", [
    ([14.50, 14.49, 14.50, 14.49, 14.50], [14.50]),  # one price that wobbles by a cent
    ([29.99, 30.01, 29.87, 30.05, 29.99], [29.99]),  # a foreign price billed at the day's rate
    ([499, 649, 499, 649, 499, 649], [499, 649]),    # two plans
    ([10, 10.4, 10, 10.4, 10, 10.4], [10, 10.4]),
    ([0.60, 1.40, 0.60, 1.40, 0.60, 1.40], [0.60, 1.40]),
])
def test_amounts_of_one_charge_are_within_a_hundredth_of_each_other(conn, amounts, units):
    for i, amount in enumerate(amounts):
        month = MONTHS[i] if len(amounts) == 5 else MONTHS[i // 2]
        add(conn, month, 5 + i % 2 * (len(amounts) == 6), "DIRECT DEBIT CLOUD BOX", amount, category="Subscriptions")
    assert sorted(r["amount"] for r in habits(conn)["recurring"]) == units
