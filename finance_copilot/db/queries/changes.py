"""What changed in a month: commitments since the last close, payments that look paid twice,
and the bank's fees. Plain rules over the ledger; nothing is written and no sentences are
made (the page words them).

What a commitment is comes from insights (recurring_charges: monthly and still active, as of
the end of a month), who was paid from payee.payee_groups, and the month's Spent from
insights.cash_verdict. All accounts together.

Commitment findings, comparing the month with `since` (the last closed month before it, else
the month before). "Charged" is a payment to the same payee; amounts within 1% are the same.

price, a commitment of `since` whose amount was not charged in the month, when all hold:
  - the payee has exactly one charge in the month that is not another commitment's amount;
  - in the last three months the payee was paid in up to `since` (fewer if there are not
    three), the old amount was charged in each and the new amount in none;
  - a new amount that was charged before those months was once charged in three paid months
    running (a price returning, as after a discount);
  - the charge is within 7 days of the usual day, counted round the month's end. A new price
    billed on a day further off is not said (accepted).

new, a commitment of the month that was none in `since` and is no price change, when all hold:
  - its first charge is after the first month its account has statements for;
  - no charge of the payee in the month before its first charge counts against it, or one of
    those amounts is also charged in the month (a second plan or SIP). Such an earlier charge
    counts when it is at least half the new amount, or its amount was charged in two months
    or more.

not_paid, a commitment of `since` with no charge from the payee in the month, when both hold:
  - the statements of the account it was last paid from cover every day from that charge to
    the last covered day of the month;
  - that day is more than 35 days after the charge.

A closed month answers with what was kept in its summary at the close.
"""
from __future__ import annotations

import calendar
import json
import re
import sqlite3
from collections import defaultdict
from datetime import date, timedelta

from finance_copilot.db.queries.common import ALL_ACCOUNTS
from finance_copilot.db.queries.coverage import covered_ranges, statement_spans
from finance_copilot.db.queries.insights import (
    HABIT_PER_MONTH,
    cash_verdict,
    payee_charges,
    recurring_units,
)
from finance_copilot.db.queries.months import month_bounds
from finance_copilot.db.queries.payee import PayeeGroups, payee_groups
from finance_copilot.parsers.description import parse_description

NOT_PAID_AFTER_DAYS = 35  # more than this since the last charge, on covered days
STEADY_MONTHS = 3  # months paid that must have the old amount before a new one is a new price
NEAR_USUAL_DAYS = 7  # a new price is charged this close to the day the old one usually was
CAME_BACK_WITHIN_DAYS = 60  # a repeat or a fee given back later than this is not looked for
SMALL_SHARE_OF_SPENT = 1000  # a repeated amount under 1/this of the month's Spent says nothing


def _cents(amount: float) -> int:
    return round(amount * 100)


def _day(value: str) -> date:
    return date.fromisoformat(value[:10])


def _about(charge: sqlite3.Row, amount: float) -> bool:
    """Within 1% of `amount`: recurring_charges' rule for "the same price"."""
    return abs(_cents(charge["charged"]) - _cents(amount)) * 100 <= abs(_cents(amount))


# --- commitments ---------------------------------------------------------------------------


def _days_from_usual(day: str, usual: int) -> int:
    """How far `day` is from the nearest `usual` day of a month, so the 2nd is near the 28th."""
    at = _day(day)
    index = at.year * 12 + at.month - 1
    return min(
        abs((at - date(year, month + 1, min(usual, calendar.monthrange(year, month + 1)[1]))).days)
        for year, month in (divmod(index + step, 12) for step in (-1, 0, 1))
    )


def _new_price(item: dict, history: list[sqlite3.Row], charge: sqlite3.Row, since: str) -> bool:
    """Whether `charge` is a new price of `item`, news since the month `since`, by the price
    rules of the module docstring. `history` is the payee's charges."""
    then = [c for c in history if c["month"] <= since]
    months = sorted({c["month"] for c in then})
    paid = months[-STEADY_MONTHS:]
    had = {c["month"] for c in then if _about(c, charge["charged"])}
    once_steady = any(had.issuperset(months[i:i + STEADY_MONTHS]) for i in range(len(months) - STEADY_MONTHS + 1))
    if had.intersection(paid) or (had and not once_steady):
        return False
    steady = {c["month"] for c in then if _about(c, item["amount"])}
    return steady.issuperset(paid) and _days_from_usual(charge["txn_date"], item["usual_day"]) <= NEAR_USUAL_DAYS


def _month_before(month: str) -> str:
    return (_day(f"{month}-01") - timedelta(days=1)).isoformat()[:7]


def _since(conn: sqlite3.Connection, month: str) -> dict | None:
    """The month to compare with: the last closed one before `month`, else the month before;
    None when the ledger has no payment up to its end."""
    closed = conn.execute("SELECT MAX(month) FROM month_closes WHERE month < ?", (month,)).fetchone()[0]
    previous = closed or _month_before(month)
    if _newest_payment(conn, month_bounds(previous)[1]) is None:
        return None
    return {"month": previous, "closed": closed is not None}


def _newest_payment(conn: sqlite3.Connection, through: str) -> str | None:
    return conn.execute(
        "SELECT MAX(date(txn_date)) FROM transactions WHERE date(txn_date) <= ?", (through,)
    ).fetchone()[0]


def _committed(conn: sqlite3.Connection, groups: PayeeGroups, month: str) -> tuple[list, dict]:
    """The commitments as of the end of `month`, as (item, charges), and every payee's charges
    up to then."""
    end = month_bounds(month)[1]
    newest = _newest_payment(conn, end)
    if newest is None:
        return [], {}
    payees = payee_charges(conn, groups, through=end)
    units = [
        (item, charges) for item, charges in recurring_units(payees, groups, newest)
        if item["active"] and item["cadence"] == "monthly"
    ]
    return units, payees


def _counts_against_new(prior: sqlite3.Row, amount: float, history: list[sqlite3.Row]) -> bool:
    """Whether a charge of the month before says the payee was already being paid: at least
    half the new `amount`, or an amount charged in two months or more (so not a card check)."""
    return (
        2 * _cents(prior["charged"]) >= _cents(amount)
        or len({c["month"] for c in history if _about(c, prior["charged"])}) >= 2
    )


def _commitments(conn: sqlite3.Connection, groups: PayeeGroups, month: str, since: str) -> list[dict]:
    before, _ = _committed(conn, groups, since)
    now, payees = _committed(conn, groups, month)
    in_month = {key: [c for c in mine if c["month"] == month] for key, mine in payees.items()}

    # price. Each charge is the new price of one commitment only, the nearest.
    claims = []
    for index, (item, _charges) in enumerate(before):
        key = item["keys"][0]
        mine = in_month.get(key, [])
        if any(_about(c, item["amount"]) for c in mine):
            continue
        others = [i["amount"] for n, (i, _) in enumerate(before) if n != index and i["keys"][0] == key]
        left = [c for c in mine if not any(_about(c, amount) for amount in others)]
        if len(left) == 1 and _new_price(item, payees[key], left[0], since):
            claims.append((abs(_cents(left[0]["charged"]) - _cents(item["amount"])), index, left[0]))
    found, repriced = [], set()
    for _gap, index, charge in sorted(claims, key=lambda c: c[:2]):
        if charge["id"] in repriced:
            continue
        repriced.add(charge["id"])
        item = before[index][0]
        found.append({
            "type": "price", "name": item["name"], "keys": item["keys"], "category": item["category"],
            "before": item["amount"], "after": charge["charged"],
            "difference": (_cents(charge["charged"]) - _cents(item["amount"])) / 100,
            "date": charge["txn_date"][:10],
        })

    # new
    spans = statement_spans(conn)
    account_of = dict(conn.execute("SELECT id, account_id FROM statements").fetchall())
    known = {c["id"] for _item, charges in before for c in charges} | repriced
    for item, charges in now:
        if any(c["id"] in known for c in charges):
            continue
        first = charges[0]
        history = spans.get(account_of.get(first["statement_id"]))
        if not history or first["month"] <= history[0]["start"][:7]:
            continue
        key = item["keys"][0]
        prior = [
            c for c in payees[key]
            if c["month"] == _month_before(first["month"]) and _counts_against_new(c, item["amount"], payees[key])
        ]
        if prior and not any(_about(c, p["charged"]) for p in prior for c in in_month.get(key, [])):
            continue
        found.append({
            "type": "new", "name": item["name"], "keys": item["keys"], "category": item["category"],
            "amount": item["amount"], "first_month": first["month"], "date": charges[-1]["txn_date"][:10],
        })

    # not_paid
    start, end = month_bounds(month)
    for item, charges in before:
        key = item["keys"][0]
        if in_month.get(key):
            continue
        ids = {c["id"] for c in charges}
        last = [c for c in payees[key] if c["id"] in ids or _about(c, item["amount"])][-1]
        paid_on = last["txn_date"][:10]
        covered = covered_ranges(spans.get(account_of.get(last["statement_id"]), []), paid_on, end)
        if len(covered) != 1 or covered[0][0] != paid_on or covered[0][1] < start:
            continue
        if (_day(covered[0][1]) - _day(paid_on)).days > NOT_PAID_AFTER_DAYS:
            found.append({
                "type": "not_paid", "name": item["name"], "keys": item["keys"], "category": item["category"],
                "amount": item["amount"], "last_date": paid_on,
            })

    order = {"price": 0, "new": 1, "not_paid": 2}
    found.sort(key=lambda c: (order[c["type"]], -c.get("amount", c.get("after")), c["name"].lower()))
    return found


# --- possibly paid twice -------------------------------------------------------------------


def _upi_ref(row: sqlite3.Row) -> str | None:
    return json.loads(row["upi_meta"]).get("ref") if row["upi_meta"] else None


def _runs(payments: list[sqlite3.Row]) -> list[list[sqlite3.Row]]:
    """Payments, oldest first, cut where more than a day passes; only runs of two or more."""
    runs: list[list[sqlite3.Row]] = []
    for row in payments:
        if runs and (_day(row["day"]) - _day(runs[-1][-1]["day"])).days <= 1:
            runs[-1].append(row)
        else:
            runs.append([row])
    return [run for run in runs if len(run) > 1]


def _paid_twice(conn: sqlite3.Connection, groups: PayeeGroups, month: str) -> list[dict]:
    start, end = month_bounds(month)
    spent = cash_verdict(conn, [(ALL_ACCOUNTS, start, end)])["money_out"]
    rows = conn.execute(
        "SELECT t.id, t.amount, date(t.txn_date) AS day, t.upi_meta FROM transactions t "
        "LEFT JOIN annotations a ON a.transaction_id = t.id "
        "WHERE t.debit_credit = 'debit' AND date(t.txn_date) <= ? "
        "AND COALESCE(a.category, '') != 'Self Transfers' "
        "AND NOT EXISTS (SELECT 1 FROM transaction_links l WHERE l.link_type = 'transfer' "
        "AND (l.txn_a = t.id OR l.txn_b = t.id)) "
        "ORDER BY t.txn_date, t.id",
        (end,),
    ).fetchall()
    # {(payee, paise): payments}, one row per UPI reference (the same one twice is one payment
    # recorded twice).
    alike: dict[tuple[str, int], list[sqlite3.Row]] = defaultdict(list)
    refs: set[tuple[str, int, str]] = set()
    for row in rows:
        if not (key := groups.keys.get(row["id"])):
            continue
        same = (key, _cents(row["amount"]))
        if ref := _upi_ref(row):
            if (*same, ref) in refs:
                continue
            refs.add((*same, ref))
        alike[same].append(row)

    runs = []  # (payee, paise, run), earlier months' too: they take their credits first
    for (key, amount), payments in alike.items():
        months_paid = len({p["day"][:7] for p in payments})
        for run in _runs(payments):
            if (len(payments) - (len(run) - 1)) / months_paid <= HABIT_PER_MONTH:
                runs.append((key, amount, run))
    runs.sort(key=lambda r: (r[2][0]["day"], r[2][0]["id"]))
    returned = _came_back(conn, groups, runs)

    found = []
    for index, (key, amount, run) in enumerate(runs):
        extra = len(run) - 1 - returned[index]
        if run[-1]["day"] < start or extra <= 0 or amount * SMALL_SHARE_OF_SPENT < _cents(spent):
            continue
        found.append({
            "name": groups.labels[key], "keys": [key], "amount": run[0]["amount"], "extra": extra,
            "total": extra * amount / 100,
            "payments": [{"id": p["id"], "date": p["day"], "ref": _upi_ref(p)} for p in run],
        })
    found.sort(key=lambda f: (-f["total"], f["name"].lower(), f["payments"][0]["date"]))
    return found


def _came_back(conn: sqlite3.Connection, groups: PayeeGroups, runs: list) -> list[int]:
    """How many repeats of each run a credit of the same amount took back. A credit counts
    once: first as the reversal that carries a payment's reference, else as money from the
    same payee or linked to one of the payments."""
    credits = defaultdict(list)
    for row in conn.execute(
        "SELECT id, amount, date(txn_date) AS day, raw_description, upi_meta FROM transactions "
        "WHERE debit_credit = 'credit' ORDER BY txn_date, id"
    ):
        credits[_cents(row["amount"])].append(row)
    linked = defaultdict(set)
    for a, b in conn.execute("SELECT txn_a, txn_b FROM transaction_links"):
        linked[a].add(b)
        linked[b].add(a)

    def reverses(credit, key, ids, refs) -> bool:
        return _upi_ref(credit) in refs and parse_description(credit["raw_description"]).rail == "upi_reversal"

    def returns(credit, key, ids, refs) -> bool:
        return groups.keys.get(credit["id"]) == key or bool(linked.get(credit["id"], set()) & ids)

    taken, used = [0] * len(runs), set()
    for matches in (reverses, returns):
        for index, (key, amount, run) in enumerate(runs):
            ids = {p["id"] for p in run}
            refs = {ref for p in run if (ref := _upi_ref(p))}
            first = run[0]["day"]
            latest = (_day(run[-1]["day"]) + timedelta(days=CAME_BACK_WITHIN_DAYS)).isoformat()
            for credit in credits.get(amount, []):
                if taken[index] == len(run) - 1:
                    break
                if credit["id"] not in used and first <= credit["day"] <= latest and matches(credit, key, ids, refs):
                    used.add(credit["id"])
                    taken[index] += 1
    return taken


# --- bank fees -----------------------------------------------------------------------------

_CHARGE = r"(?:CHARGES?|CHRGS?|CHGS?|CHG|FEES?)"
# Words a bank may print before what the charge is for.
_LEAD = r"(?:(?:\d+|CHRG|CHARGES?|FEE|DR|DEBIT|BANK|SB|MONTHLY|QUARTERLY|QTRLY|ANNUAL|CONSOLIDATED) )*"

# The charges a bank takes for itself, matched from the start of the line (in capitals, with
# punctuation read as spaces), so that "ELECTRICITY CHARGES" or "CLUB ANNUAL FEE" is not one.
_BANK_FEES = tuple(re.compile(pattern) for pattern in (
    # minimum or average balance
    rf"{_LEAD}(?:NON MAINT\w* (?:OF )?)?(?:MIN(?:IMUM)?|AVG|AVERAGE|MONTHLY AVERAGE) BAL(?:ANCE)?\b.*{_CHARGE}",
    rf"{_LEAD}NON MAINT\w* (?:OF )?(?:MIN(?:IMUM)?|AVG|AVERAGE)\b",
    rf"{_LEAD}(?:AMB|MAB|AQB) (?:NON MAINT\w* )?{_CHARGE}",
    r"(?:\d+ )*FALL BELOW (?:SERVICE )?FEE",
    # SMS and alerts
    rf"{_LEAD}(?:SMS|INSTA ?ALERT)S? ?(?:ALERTS? )?{_CHARGE}",
    # the card's own fees
    rf"{_LEAD}(?:(?:DEBIT|CREDIT|ATM|DC)(?: CUM ATM)? )?CARD (?:ANNUAL |JOINING )?"
    rf"(?:(?:ISSUE|ISSUANCE|REPLACEMENT|REISSUE|RENEWAL|MEMBERSHIP) )?{_CHARGE}",
    r"(?:\d+ )*DC ?(?:ARD)? ?(?:ANNUAL )?FEE",
    rf"(?:\d+ )*ANNUAL (?:CARD )?FEE(?: (?:GST|{_CHARGE}|\w*\d\w*))*$",
    # the account's upkeep
    rf"{_LEAD}(?:ACCOUNT|ACCT|A C|AC) (?:MAINT\w*|KEEPING|SERVICE) {_CHARGE}",
    rf"(?:\d+ )*MONTHLY (?:SERVICE|MAINTENANCE) {_CHARGE}",
    # returned cheques and mandates
    rf"{_LEAD}(?:CHQ|CHEQUE|ECS|NACH|ACH|EMI|SI|MANDATE|ITEM)\b.*\b(?:RETURN(?:ED)?|RETRN|RTN|BOUNCE)\b.*{_CHARGE}",
    rf"(?:\d+ )*(?:RETURNED ITEM|RETURN|DISHONOU?R|NSF|INSUFFICIENT FUNDS) {_CHARGE}",
    # cash machines
    r"(?:\d+ )*(?:CHRG|CHARGES?|FEES?) (?:FOR )?ATM\b",
    rf"{_LEAD}(?:NON (?:\w+ )?)?ATM\b.*\b{_CHARGE}\b",
    # overdrafts and foreign use
    rf"{_LEAD}(?:(?:UN)?ARRANGED )?OVERDRAFT\b.*\b{_CHARGE}",
    rf"{_LEAD}(?:FOREIGN|INTERNATIONAL|INTL|NON STERLING|CROSS CURRENCY|FX) (?:CURRENCY )?"
    rf"(?:(?:TRANSACTION|TXN) )?(?:MARKUP )?{_CHARGE}",
    # late payment
    rf"{_LEAD}LATE PAYMENT {_CHARGE}",
    # tax on any of them
    rf"(?:\d+ )*(?:[CSI]?GST|TAX) (?:\d+ )?ON (?:BANK )?{_CHARGE}",
))
# A transfer or card line names who was paid, except one that is the bank's fee for making it
# ("IMPS CHRG", "NEFT CHARGES 12/11"): only dates, references and tax words may follow.
_RAIL_FEE = re.compile(
    rf"(?:NEFT|IMPS|RTGS|POS) (?:(?:TXN|TRANSACTION|SERVICE|DECLINE) )?(?:{_CHARGE}|COMMISSION)"
    rf"(?: (?:INCL?|INCLUDING|PLUS|GST|DT|REF|\w*\d\w*))*$"
)
_RAILS = ("NEFT", "IMPS", "RTGS", "POS", "UPI")
_REVERSAL = re.compile(r"\b(?:REVERSAL|REVERSED|RVSL|REV)\b")


def _words(line: str) -> str:
    return " ".join(re.sub(r"[^A-Z0-9]+", " ", line.upper()).split())


def is_bank_fee(line: str) -> bool:
    """Whether a debit's printed line says it is a charge by the bank."""
    if parse_description(line).rail != "other":
        return False
    words = _words(line)
    if words.split(" ", 1)[0] in _RAILS:
        return bool(_RAIL_FEE.match(words))
    return any(pattern.match(words) for pattern in _BANK_FEES)


def _fees(conn: sqlite3.Connection, month: str) -> dict:
    """The month's fees that were not given back: a credit of the same amount in the same
    account within CAME_BACK_WITHIN_DAYS, whose line is a fee's or says reversal, takes back
    the latest one before it."""
    start, end = month_bounds(month)
    since = (_day(start) - timedelta(days=CAME_BACK_WITHIN_DAYS)).isoformat()
    rows = conn.execute(
        "SELECT t.id, t.amount, t.debit_credit, date(t.txn_date) AS day, t.raw_description, s.account_id "
        "FROM transactions t JOIN statements s ON s.id = t.statement_id "
        "WHERE date(t.txn_date) >= ? ORDER BY t.txn_date, t.id",
        (since,),
    ).fetchall()
    charged: dict[tuple, list[sqlite3.Row]] = defaultdict(list)
    for row in rows:
        if row["debit_credit"] == "debit" and is_bank_fee(row["raw_description"]):
            charged[(row["account_id"], _cents(row["amount"]))].append(row)
    for row in rows:
        if row["debit_credit"] != "credit":
            continue
        line = row["raw_description"]
        if parse_description(line).rail != "other":
            continue
        if not (is_bank_fee(line) or _REVERSAL.search(_words(line))):
            continue
        waiting = charged.get((row["account_id"], _cents(row["amount"])), [])
        for fee in reversed(waiting):
            if 0 <= (_day(row["day"]) - _day(fee["day"])).days <= CAME_BACK_WITHIN_DAYS:
                waiting.remove(fee)
                break
    items = sorted(
        (fee for fees in charged.values() for fee in fees if start <= fee["day"] <= end),
        key=lambda f: (f["day"], f["id"]),
    )
    return {
        "total": sum(_cents(f["amount"]) for f in items) / 100,
        "items": [
            {"id": f["id"], "date": f["day"], "amount": f["amount"], "description": f["raw_description"]}
            for f in items
        ],
    }


# -------------------------------------------------------------------------------------------


def _nothing(available: bool) -> dict:
    return {
        "available": available, "since": None, "commitments": [], "paid_twice": [],
        "fees": {"total": 0.0, "items": []},
    }


def month_changes(conn: sqlite3.Connection, month: str) -> dict:
    """{available, since, commitments, paid_twice, fees} of `month`. A closed month reads as
    it was kept at the close; `available` is False, and the rest empty, when it closed before
    that was kept."""
    closed = conn.execute("SELECT summary FROM month_closes WHERE month = ?", (month,)).fetchone()
    if closed:
        return json.loads(closed["summary"]).get("changes") or _nothing(False)
    groups = payee_groups(conn)
    since = _since(conn, month)
    return {
        **_nothing(True),
        "since": since,
        "commitments": _commitments(conn, groups, month, since["month"]) if since else [],
        "paid_twice": _paid_twice(conn, groups, month),
        "fees": _fees(conn, month),
    }
