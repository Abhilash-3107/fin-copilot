"""What changed in a month: commitments since the last close, payments that look paid twice and the
bank's fees. Plain rules over the ledger; nothing is written and no sentences are made. Where a
rule cannot tell, it says nothing. A closed month answers with what was kept at its close.

A commitment is insights' (recurring_charges: monthly and still active as of a month's end), a
payee payee.payee_groups', Spent insights.cash_verdict's. All accounts together. A bank fee line
(is_bank_fee) is no commitment and is never paid twice. "Charged" is a payment to the same payee;
amounts within 1% are the same. `since` is the last closed month before this one, else the month
before.

price: a commitment of `since` whose amount was not charged in the month, when
  - the payee has exactly one charge in the month that is not another commitment's amount (two,
    as when a rent paid around a month's end lands twice in one, say nothing);
  - in the last three months the payee was paid in up to `since` (or as many as there are), the
    old amount was charged in each, to the same cent every time, and the new one in none (an
    amount that follows an exchange rate has no price);
  - a new amount charged before those months was once charged in three paid months running
    (a price coming back, as after a discount);
  - the charge is within 7 days of the usual day, counted round the month's end;
  - the statements of the old amount's account cover the usual day of the month.
  Its date is the first charge at the new amount after `since`.

new: a commitment of the month that was none in `since` and is no price change, when
  - its first charge is 36 days or more into an unbroken stretch of its account's statements;
  - it was not already charged in three months up to `since` (two for Subscriptions and
    Investments), as after a skipped or late payment;
  - every charge of the payee that counts against it has its amount charged again in this month
    by another payment, not one of its own (a second plan). Those looked at are the ones before
    its first charge, in the calendar month before or the 45 days before. One counts when it is
    at least half the new amount, or its amount was charged in two months or more.

not_paid: a commitment of `since` with no charge from the payee in the month, when its last three
charges were each within 7 days of its usual day, the statements of the account the payee was
last paid from (any amount) cover every day from that payment to the last covered day of the
month, that day is more than 35 days after it, and `since` did not yet reach so far.

paid twice: the same amount to the same payee twice or more on one day of the month, when
  - fewer of them came back: a credit of that amount within 60 days that reverses one's UPI
    reference, is from the payee or is linked to one (a credit takes back one);
  - no earlier month has such a day for this payee and amount that never came back;
  - the payee is not otherwise paid this amount more than 1.5 times a month (a habit);
  - the amount is at least a thousandth of the month's Spent.

fees: the month's bank fee lines, less those given back within 60 days in the same account.
Lines in languages other than English are not recognised, and a line where NEFT, IMPS, RTGS or
UPI is followed by a reference and then the charge word is a payment's own note.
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
    COMMITMENT_CATEGORIES,
    HABIT_PER_MONTH,
    cash_verdict,
    payee_charges,
    recurring_units,
)
from finance_copilot.db.queries.months import month_bounds
from finance_copilot.db.queries.payee import PayeeGroups, payee_groups
from finance_copilot.parsers.description import parse_description

NOT_PAID_AFTER_DAYS = 35  # more than this since the last payment, on covered days
NEW_AFTER_DAYS = 36  # a commitment seen sooner after its statements (re)start may be old
STEADY_MONTHS = 3  # paid months that say what a price has been, and charges what a usual day is
PRIOR_DAYS = 45  # payments this long before a new commitment's first charge are looked at
NEAR_USUAL_DAYS = 7  # this close to the usual day is on time, for a new price or a missing one
CAME_BACK_WITHIN_DAYS = 60  # a repeat or a fee given back later than this is not looked for
SMALL_SHARE_OF_SPENT = 1000  # a repeated amount under 1/this of the month's Spent says nothing


# --- bank fee lines ------------------------------------------------------------------------

# A bank's fee line is made of these words alone, once dates, numbers and masked account
# numbers are gone: any other word (a merchant, a flat, a city, a biller) says it is not one.
_CHARGE_PHRASES = ("AMC", "CHARGE", "CHARGES", "CHG", "CHGS", "CHRG", "CHRGS", "FEE", "FEES", "PENALTY", "LOCKER RENT")
# At least one of these says which service of the bank the charge is for.
_SERVICE_PHRASES = tuple((
    "SMS|ALERT|ALERTS|INSTAALERT|EMAIL STATEMENT|STATEMENT|FOLIO|BAL|BALANCE|AMB|MAB|AQB|NMMAB|"
    "FALL BELOW|SHORTFALL|CARD|DC|ATM|CASH DEPOSIT|CASH HANDLING|CASH TXN|CASH ADVANCE|CHEQUE|CHQ|"
    "DD|DEMAND DRAFT|RETURNED DD|RETURNED ITEM|UNPAID|BOUNCE|DISHONOUR|DISHONOR|MANDATE|ECS|NACH|"
    "ACH|SI FAILURE|STANDING INSTRUCTION|EMI BOUNCE|EMI RETURN|NEFT|IMPS|RTGS|UPI|DECLINE|WIRE|"
    "STOP PAYMENT|INTERAC|ACCOUNT|ACCT|BANK|CONSOLIDATED|MONTHLY SERVICE|PENAL|LATE PAYMENT|"
    "OVERDRAFT|OVERLIMIT|OD|NSF|INSUFFICIENT FUNDS|INSUFFICIENT FUND|FOREIGN|FOREX|FCY|FX|DCC|"
    "MARKUP|INTERNATIONAL|INTL|CROSS BORDER|CROSS CURRENCY|NON STERLING|NON GBP|DEMAT|DP|CDSL|"
    "LOCKER RENT|GST ON|GST FOR|CGST ON|SGST ON|IGST ON|TAX ON"
).split("|"))
# Words that may stand beside them and say nothing on their own.
_FILLER_WORDS = """
    A ADJUSTMENT AND ANNUAL ARRANGED AT AVERAGE AVG BANKING BEYOND BOOK BY CA CASH CASHIERS
    CGST CHARGEBACK CHECK CHECKING CLOSURE CONTINUOUS CONVERSION CREDIT CURRENCY D DAILY
    DATE DEBIT DEC DEPOSIT DIRECT DOMESTIC DR DUPLICATE E ECOM ENDED ENDING EXCESS EXCHANGE
    EXTENDED FAILED FAILURE FOR FREE FROM FUND FY GBP GST IGST INC INCL INCLUDING INCOMING
    INQ INSUFFICIENT INWARD ISSUANCE ISSUE ITEM JOINING KEEPING LATE LEAVES LEDGER LESS
    LIMIT LOW MAINT MAINTAINANCE MAINTENANCE MIN MINIMUM MISC MONTH MONTHLY NETWORK NFS NON
    OF ON OPERATOR ORDER OTHER OUT OUTGOING OUTWARD P PACK PAPER PAYMENT PERIODICAL PLUS POS
    PROTECTION PURCHASE Q QTR QTRLY QUARTER QUARTERLY RATE REGISTRATION REISSUANCE REISSUE
    RENEWAL REPLACEMENT RETURN RETURNED RTN SB SERVICE SGST STOP SVC TAX THAN THE TO TRANS
    TRANSACTION TRANSFER TXN TXNS UNARRANGED USAGE VALUE WDL WITH WITHDRAWAL
""".split()
_GIVE_BACK_WORDS = frozenset("REBATE REFUND REFUNDED REV REVERSAL REVERSED REVSL RVSL WAIVED WAIVER".split())
_FEE_WORDS = frozenset(_FILLER_WORDS).union(*(p.split() for p in _CHARGE_PHRASES + _SERVICE_PHRASES))
_CHARGE = re.compile(rf"\b(?:{'|'.join(_CHARGE_PHRASES)})\b")
_SERVICE = re.compile(rf"\b(?:{'|'.join(_SERVICE_PHRASES)})\b")
_MONTH_NAMES = frozenset(n.upper() for n in (*calendar.month_abbr, *calendar.month_name, "Sept") if n)
# Spellings a bank runs together or abbreviates with a slash. "AC" alone stays as it is.
_SPELLED = tuple((re.compile(pattern), words) for pattern, words in (
    (r"\bA/C\b", "ACCOUNT"), (r"\bI/W\b", "INWARD"), (r"\bO/W\b", "OUTWARD"),
    (r"\bOVERDRAFT PAID\b", "OVERDRAFT"), (r"\bSMS(?=CH)", "SMS "), (r"\bDCARDFEE", "DC CARD FEE "),
    (r"\bNON[ -](?:[A-Z]+ ){1,2}(?=ATM\b)", ""),  # "NON-<bank> ATM"
    (r"\b[A-Z]{0,4}\d{6,}\b", " "),  # a reference
))
_AND_ITS_CHARGE = re.compile(rf"\+ *{_CHARGE.pattern}")  # "ATM CASH 5000 + CHARGES" is a withdrawal
# A transfer's reference and then a charge word is the note written on a payment, not the bank's.
_A_PAYMENTS_NOTE = re.compile(rf"\b(?:NEFT|IMPS|RTGS|UPI)\b.*?\d{{6,}}.*?{_CHARGE.pattern}")


def _fee_words(line: str) -> list[str]:
    """The line's words; none for a UPI line, which names a payee."""
    if parse_description(line).rail != "other":
        return []
    text = line.upper()
    for pattern, words in _SPELLED:
        text = pattern.sub(words, text)
    return [w for w in re.findall(r"[^\W\d_]+", text) if w not in _MONTH_NAMES and w.strip("X")]


def is_bank_fee(line: str) -> bool:
    """Whether a debit's printed line says it is a charge by the bank."""
    if _AND_ITS_CHARGE.search(line.upper()) or _A_PAYMENTS_NOTE.search(line.upper()):
        return False
    words = _fee_words(line)
    text = " ".join(words)
    return _FEE_WORDS.issuperset(words) and bool(_CHARGE.search(text) and _SERVICE.search(text))


def _gives_a_fee_back(line: str) -> bool:
    """Whether a credit's printed line could be a fee coming back."""
    words = set(_fee_words(line))
    return words <= _FEE_WORDS | _GIVE_BACK_WORDS and bool(words & _GIVE_BACK_WORDS or is_bank_fee(line))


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


def _covered(spans: list[dict], first: str, last: str) -> str | None:
    """The last day of `spans` from `first` to `last`, when they cover it without a hole."""
    ranges = covered_ranges(spans, first, last)
    return ranges[0][1] if len(ranges) == 1 else None


def _new_price(item: dict, history: list[sqlite3.Row], charge: sqlite3.Row, since: str) -> bool:
    """Whether `charge` reads as a new price of `item` (the module docstring's price rules).
    `history` is the payee's charges."""
    then = [c for c in history if c["month"] <= since]
    months = sorted({c["month"] for c in then})
    recent = months[-STEADY_MONTHS:]
    old = {c["month"] for c in then if _about(c, item["amount"])}
    new = {c["month"] for c in then if _about(c, charge["charged"])}
    cents = {_cents(c["charged"]) for c in then if c["month"] in recent and _about(c, item["amount"])}
    once_steady = any(new.issuperset(months[i:i + STEADY_MONTHS]) for i in range(len(months) - STEADY_MONTHS + 1))
    return (
        old.issuperset(recent) and len(cents) == 1 and not new.intersection(recent) and (not new or once_steady)
        and _days_from_usual(charge["txn_date"], item["usual_day"]) <= NEAR_USUAL_DAYS
    )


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


def _committed(conn: sqlite3.Connection, groups: PayeeGroups, month: str, fees: set[str]) -> tuple[list, dict]:
    """The commitments as of the end of `month`, as (item, charges), and every payee's charges
    up to then."""
    end = month_bounds(month)[1]
    newest = _newest_payment(conn, end)
    if newest is None:
        return [], {}
    payees = {
        key: [c for c in mine if c["id"] not in fees]
        for key, mine in payee_charges(conn, groups, through=end).items()
    }
    units = [
        (item, charges) for item, charges in recurring_units(payees, groups, newest)
        if item["active"] and item["cadence"] == "monthly"
    ]
    return units, payees


def _counts_against_new(prior: sqlite3.Row, amount: float, history: list[sqlite3.Row]) -> bool:
    """Whether an earlier charge says the payee was already being paid: at least
    half the new `amount`, or an amount charged in two months or more (so not a card check)."""
    return (
        2 * _cents(prior["charged"]) >= _cents(amount)
        or len({c["month"] for c in history if _about(c, prior["charged"])}) >= 2
    )


def _commitments(conn: sqlite3.Connection, groups: PayeeGroups, month: str, since: str, fees: set[str]) -> list[dict]:
    before, _ = _committed(conn, groups, since, fees)
    now, payees = _committed(conn, groups, month, fees)
    in_month = {key: [c for c in mine if c["month"] == month] for key, mine in payees.items()}
    spans = statement_spans(conn)
    account_of = dict(conn.execute("SELECT id, account_id FROM statements").fetchall())
    start, end = month_bounds(month)
    found = []

    def say(kind: str, item: dict, **figures) -> None:
        named = {key: item[key] for key in ("name", "keys", "category")}
        found.append({"type": kind, **named, **figures})

    # price. Each charge is the new price of one commitment only, the nearest.
    claims = []
    for index, (item, charges) in enumerate(before):
        key = item["keys"][0]
        mine = in_month.get(key, [])
        others = [i["amount"] for n, (i, _) in enumerate(before) if n != index and i["keys"][0] == key]
        left = [c for c in mine if not any(_about(c, amount) for amount in others)]
        if len(left) != 1 or not _new_price(item, payees[key], left[0], since):
            continue
        year, number = int(month[:4]), int(month[5:7])
        usual = date(year, number, min(item["usual_day"], calendar.monthrange(year, number)[1])).isoformat()
        if _covered(spans.get(account_of.get(charges[-1]["statement_id"]), []), usual, usual):
            claims.append((abs(_cents(left[0]["charged"]) - _cents(item["amount"])), index, left[0]))
    repriced = set()
    for _gap, index, charge in sorted(claims, key=lambda c: c[:2]):
        if charge["id"] in repriced:
            continue
        repriced.add(charge["id"])
        item = before[index][0]
        first = next(c for c in payees[item["keys"][0]] if c["month"] > since and _about(c, charge["charged"]))
        difference = (_cents(charge["charged"]) - _cents(item["amount"])) / 100
        say("price", item, before=item["amount"], after=charge["charged"], difference=difference,
            date=first["txn_date"][:10])

    # new
    known = {c["id"] for _item, charges in before for c in charges} | repriced
    for item, charges in now:
        if any(c["id"] in known for c in charges):
            continue
        first = charges[0]
        paid_on = first["txn_date"][:10]
        stretch = covered_ranges(spans[account_of[first["statement_id"]]], "0001-01-01", paid_on)[-1]
        if (_day(paid_on) - _day(stretch[0])).days < NEW_AFTER_DAYS:
            continue
        enough = 2 if item["category"] in COMMITMENT_CATEGORIES else 3
        if len({c["month"] for c in charges if c["month"] <= since}) >= enough:
            continue
        key = item["keys"][0]
        prior = [
            c for c in payees[key]
            if c["txn_date"][:10] < paid_on
            and (c["month"] == _month_before(first["month"]) or (_day(paid_on) - _day(c["txn_date"])).days <= PRIOR_DAYS)
            and _counts_against_new(c, item["amount"], payees[key])
        ]
        others = [c for c in in_month.get(key, []) if c not in charges]
        if not all(any(_about(c, p["charged"]) for c in others) for p in prior):
            continue
        say("new", item, amount=item["amount"], first_month=first["month"], date=charges[-1]["txn_date"][:10])

    # not_paid
    for item, charges in before:
        key = item["keys"][0]
        if in_month.get(key):
            continue
        if any(_days_from_usual(c["txn_date"], item["usual_day"]) > NEAR_USUAL_DAYS for c in charges[-STEADY_MONTHS:]):
            continue
        last = payees[key][-1]
        paid_on = last["txn_date"][:10]
        reach = _covered(spans.get(account_of.get(last["statement_id"]), []), paid_on, end)
        if reach is None or reach < start:
            continue
        was = min(reach, month_bounds(since)[1])
        if (_day(was) - _day(paid_on)).days <= NOT_PAID_AFTER_DAYS < (_day(reach) - _day(paid_on)).days:
            say("not_paid", item, amount=item["amount"], last_date=paid_on)

    order = {"price": 0, "new": 1, "not_paid": 2}
    found.sort(key=lambda c: (order[c["type"]], -c.get("amount", c.get("after")), c["name"].lower()))
    return found


# --- possibly paid twice -------------------------------------------------------------------


def _upi_ref(row: sqlite3.Row) -> str | None:
    return json.loads(row["upi_meta"]).get("ref") if row["upi_meta"] else None


def _paid_twice(conn: sqlite3.Connection, groups: PayeeGroups, month: str, fees: set[str]) -> list[dict]:
    start, end = month_bounds(month)
    spent = cash_verdict(conn, [(ALL_ACCOUNTS, start, end)])["money_out"]
    rows = conn.execute(
        "SELECT t.id, t.amount, date(t.txn_date) AS day, t.upi_meta FROM transactions t "
        "LEFT JOIN annotations a ON a.transaction_id = t.id "
        "WHERE t.debit_credit = 'debit' AND date(t.txn_date) <= ? "
        "AND COALESCE(a.category, '') != 'Self Transfers' "
        "ORDER BY t.txn_date, t.id",
        (end,),
    ).fetchall()
    # One row per UPI reference: the same one twice is one payment recorded twice.
    paid: dict[tuple[str, int], list[sqlite3.Row]] = defaultdict(list)
    same_day: dict[tuple[str, str, int], list[sqlite3.Row]] = defaultdict(list)
    refs: set[tuple[str, int, str]] = set()
    for row in rows:
        if row["id"] in fees or not (key := groups.keys.get(row["id"])):
            continue
        cents = _cents(row["amount"])
        if ref := _upi_ref(row):
            if (key, cents, ref) in refs:
                continue
            refs.add((key, cents, ref))
        paid[(key, cents)].append(row)
        same_day[(row["day"], key, cents)].append(row)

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

    found, used, usual = [], set(), set()
    # Oldest first, so an earlier day takes its credits, and is remembered, before a later one.
    for (day, key, cents), run in sorted((k, v) for k, v in same_day.items() if len(v) > 1):
        ids = {p["id"] for p in run}
        sent = {ref for p in run if (ref := _upi_ref(p))}
        latest = (_day(day) + timedelta(days=CAME_BACK_WITHIN_DAYS)).isoformat()
        back = [
            c["id"] for c in credits.get(cents, [])
            if c["id"] not in used and day <= c["day"] <= latest and (
                groups.keys.get(c["id"]) == key
                or linked.get(c["id"], set()) & ids
                or (_upi_ref(c) in sent and parse_description(c["raw_description"]).rail == "upi_reversal")
            )
        ][:len(run) - 1]
        used.update(back)
        extra = len(run) - 1 - len(back)
        if extra == 0:
            continue
        if day < start:
            usual.add((key, cents))
            continue
        payments = paid[(key, cents)]
        a_month = (len(payments) - (len(run) - 1)) / len({p["day"][:7] for p in payments})
        if (key, cents) in usual or a_month > HABIT_PER_MONTH or cents * SMALL_SHARE_OF_SPENT < _cents(spent):
            continue
        found.append({
            "name": groups.labels[key], "keys": [key], "amount": run[0]["amount"], "extra": extra,
            "total": extra * cents / 100,
            "payments": [{"id": p["id"], "date": p["day"], "ref": _upi_ref(p)} for p in run],
        })
    found.sort(key=lambda f: (-f["total"], f["name"].lower(), f["payments"][0]["date"]))
    return found


# --- bank fees -----------------------------------------------------------------------------


def _fee_ids(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("SELECT id, raw_description FROM transactions WHERE debit_credit = 'debit'")
    return {r["id"] for r in rows if is_bank_fee(r["raw_description"])}


def _fees(conn: sqlite3.Connection, month: str, fees: set[str]) -> dict:
    """The month's fees that were not given back: a credit of the same amount in the same
    account within CAME_BACK_WITHIN_DAYS takes back the latest fee before it."""
    start, end = month_bounds(month)
    rows = conn.execute(
        "SELECT t.id, t.amount, t.debit_credit, date(t.txn_date) AS day, t.raw_description, s.account_id "
        "FROM transactions t JOIN statements s ON s.id = t.statement_id "
        "WHERE date(t.txn_date) >= ? ORDER BY t.txn_date, t.id",
        (start,),
    ).fetchall()
    charged: dict[tuple, list[sqlite3.Row]] = defaultdict(list)
    for row in rows:
        if row["id"] in fees:
            charged[(row["account_id"], _cents(row["amount"]))].append(row)
    for row in rows:
        if row["debit_credit"] != "credit" or not _gives_a_fee_back(row["raw_description"]):
            continue
        waiting = charged.get((row["account_id"], _cents(row["amount"])), [])
        for fee in reversed(waiting):
            if 0 <= (_day(row["day"]) - _day(fee["day"])).days <= CAME_BACK_WITHIN_DAYS:
                waiting.remove(fee)
                break
    kept = (fee for group in charged.values() for fee in group if fee["day"] <= end)
    items = sorted(kept, key=lambda f: (f["day"], f["id"]))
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
    fees = _fee_ids(conn)
    since = _since(conn, month)
    return {
        **_nothing(True),
        "since": since,
        "commitments": _commitments(conn, groups, month, since["month"], fees) if since else [],
        "paid_twice": _paid_twice(conn, groups, month, fees),
        "fees": _fees(conn, month, fees),
    }
