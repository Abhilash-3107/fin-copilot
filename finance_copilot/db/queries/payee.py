"""The name a payment goes by: one resolution for every API that shows one.

Resolution order, first that exists wins:

  1. the payment's own name         transactions.display_name (the user)
  2. the payee's name               payee_names, by counterparty_key (the user)
  3. the annotation's merchant      what sorting set on this payment
  4. the payee's merchant           the most common merchant among the payee's
                                    sorted payments, so a payment sorted by a
                                    rule (no merchant) reads like its siblings
  5. the payee as the bank printed  parsed out of the line, as printed
  6. the printed line itself        when nothing could be parsed, without the
                                    channel word the row already shows

A name is a label. Renaming never changes raw_description, counterparty_key,
categories, learned rules or matching, and insights group by key, so a rename
changes what a row is called and nothing else.

Levels 2, 4 and 5 are the payee's name, without any one payment's: payee_labels
is the one place they are worked out, for the Ledger (payee_all) and insights
alike, so the same payee is never called two things.

A payment's note resolves the same way, in two steps: the note the user wrote
on it (transactions.user_note), else the UPI note cleaned for display. It is a
label too: nothing in the pipeline reads user_note.

Rows are transactions as the query helpers return them (display_name,
user_note, counterparty_key, raw_description, upi_meta), with the annotation's merchant
when the query joined it; with_payee looks it up when it did not and adds the
display fields in place.
"""
from __future__ import annotations

import json
import re
import sqlite3
from collections import Counter
from dataclasses import dataclass
from functools import lru_cache

from finance_copilot.config import settings
from finance_copilot.parsers.description import (
    SHAPE_UNRECOGNIZED,
    channel_of,
    parse_description,
    without_channel,
)

# Long enough for any real name, short enough that a paste of a whole bank
# line is a mistake the form can refuse.
MAX_NAME_LENGTH = 80
# A note is a sentence or two, not a document.
MAX_NOTE_LENGTH = 500


def load_payee_names(conn: sqlite3.Connection) -> dict[str, str]:
    return {r[0]: r[1] for r in conn.execute("SELECT counterparty_key, name FROM payee_names")}


def _clean(value: str | None) -> str | None:
    return (value or "").strip() or None


def printed_payee(raw_description: str | None) -> str:
    """Levels 5 and 6: the payee parsed out of the line as the bank printed it
    (a UPI handle in lower case), else the line itself without its channel.

    Any UPI line uses its parsed payee, with or without a reference, because
    that is how its counterparty key is derived (identity_from_parsed): the
    label and the key must name the same payee."""
    raw = (raw_description or "").strip()
    parsed = parse_description(raw)
    if parsed.counterparty and (parsed.rail == "upi" or parsed.shape != SHAPE_UNRECOGNIZED):
        return parsed.counterparty.lower() if "@" in parsed.counterparty else parsed.counterparty
    return without_channel(raw) if channel_of(raw) else raw


def _chunks(items: list, size: int = 500):
    for start in range(0, len(items), size):
        yield items[start:start + size]


def payee_labels(conn: sqlite3.Connection, keys: list[str] | None = None) -> dict[str, str]:
    """What every payment to a payee is called, by counterparty_key: the name
    the user gave it, else its most common merchant (ties to the first in
    alphabetical order, so it never flips between loads), else the payee as
    the bank printed it on its latest payment. `keys` limits the work to the
    payees a page shows; None means all of them.
    """
    names = load_payee_names(conn)
    labels: dict[str, str] = {}
    for chunk in ([None] if keys is None else _chunks(sorted(set(keys)))):
        where = "" if chunk is None else f" AND t.counterparty_key IN ({','.join('?' * len(chunk))})"
        args = [] if chunk is None else chunk
        merchants: dict[str, Counter] = {}
        for r in conn.execute(
            "SELECT t.counterparty_key, a.merchant, COUNT(*) FROM transactions t "
            "JOIN annotations a ON a.transaction_id = t.id "
            f"WHERE t.counterparty_key IS NOT NULL AND TRIM(COALESCE(a.merchant, '')) != ''{where} "
            "GROUP BY t.counterparty_key, a.merchant", args,
        ):
            merchants.setdefault(r[0], Counter())[r[1].strip()] += r[2]
        for key, counts in merchants.items():
            labels[key] = min(counts.items(), key=lambda kv: (-kv[1], kv[0]))[0]
        for r in conn.execute(
            "SELECT counterparty_key, raw_description FROM ("
            "  SELECT t.counterparty_key, t.raw_description, ROW_NUMBER() OVER ("
            "    PARTITION BY t.counterparty_key ORDER BY t.txn_date DESC, t.id DESC) AS n "
            f"  FROM transactions t WHERE t.counterparty_key IS NOT NULL{where}"
            ") WHERE n = 1", args,
        ):
            if r[0] not in labels:
                labels[r[0]] = printed_payee(r[1])
    # The user's own name for the payee outranks everything computed.
    return {key: names.get(key, label) for key, label in labels.items()}


_QUALIFIER = re.compile(r"^[A-Z0-9 .&@'-]+$")


def clean_note(note: str | None) -> str | None:
    """The part of a stored UPI note a person typed, for display.

    Notes arrive as "/"-separated segments, and banks and payment apps add
    their own: all-capitals or numeric qualifiers (AUTOPAY, a bank code, an
    order number) and fixed app texts (settings.upi_note_app_texts). Those
    segments are dropped; what is left is joined, or None when nothing is.
    The stored note, search and embeddings are not touched.
    """
    prefixes = tuple(p.lower() for p in settings.upi_note_app_texts)
    kept = [
        seg for seg in (s.strip() for s in (note or "").split("/"))
        if seg and not _QUALIFIER.match(seg) and not seg.lower().startswith(prefixes)
    ]
    return "/".join(kept) or None


def _note(upi_meta) -> str | None:
    if not upi_meta:
        return None
    try:
        meta = json.loads(upi_meta) if isinstance(upi_meta, str) else upi_meta
    except json.JSONDecodeError:
        return None
    return clean_note(meta.get("note")) if isinstance(meta, dict) else None


def _id_of(row: dict) -> str:
    return row["id"] if "id" in row else row["transaction_id"]


def _merchants_of(conn: sqlite3.Connection, transaction_ids: list[str]) -> dict[str, str | None]:
    """Annotation merchants for rows that were listed without their annotation."""
    merchants: dict[str, str | None] = {}
    for start in range(0, len(transaction_ids), 500):
        chunk = transaction_ids[start:start + 500]
        for r in conn.execute(
            f"SELECT transaction_id, merchant FROM annotations WHERE transaction_id IN ({','.join('?' * len(chunk))})",
            chunk,
        ):
            merchants[r[0]] = r[1]
    return merchants


# Words a bank prints about the way of paying. A line, or a merchant, made of nothing else
# names nobody, so it groups nothing.
_WAY_OF_PAYING = frozenset("""
    ACCOUNT AC ACH ATM AUTO AUTOPAY BACS BANK BANKING BILL BY CARD CASH CHECK CHECKING CHEQUE CHQ CLEARING
    CONTACTLESS CR CREDIT CURRENT DD DEBIT DEPOSIT DIRECT DR ECOM ECS FASTER FROM IB IMPS INSTANT INTERNAL
    INWARD MANDATE MASTERCARD MERCHANT MOBILE NA NACH NEFT NETBANKING NONE NULL OF ON ONLINE ORDER OUTWARD OWN
    PAID PAY PAYMENT PERSON POS PURCHASE RECEIVED RECURRING REF REFERENCE RTGS SALE SAVINGS SELF SENT SEPA
    STANDING THE TO TRANSACTION TRANSFER TRF TFR TXN UNKNOWN UPI VIA VISA WIRE WITHDRAWAL XFER
    INDIVIDUAL N/A
""".split())
# Cash and cheques have no payee to group by, wherever the machine or the branch is.
_CASH_OR_CHEQUE = re.compile(
    r"(?<![A-Z])(ATM|ATW|NWD|CASHPOINT|CASH[ -]?(WITHDRAWAL|WDL|WD|DEPOSIT)|GELDAUTOMAT|BARGELD[A-Z]*|"
    r"RETRAIT|CAJERO|CHEQUE|CHQ|CHECK\s*#?\s*\d+)(?![A-Z])", re.IGNORECASE)
_MONTH = (r"(?:JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUNE?|JULY?|AUG(?:UST)?|SEP(?:T(?:EMBER)?)?|"
          r"OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?)")
_DATES = re.compile(
    r"\b\d{1,4}[./-]\d{1,2}[./-]\d{1,4}\b|\b\d{1,2}/\d{1,2}\b|\b\d{1,2}:\d{2}(?::\d{2})?\b|"
    rf"\b\d{{1,2}}[ -]?{_MONTH}(?:[ -]?\d{{2,4}})?\b|\b{_MONTH}[ -]?\d{{1,4}}\b", re.IGNORECASE)
_BETWEEN_WORDS = re.compile(r"[\s/|\\,;:#*_()\[\]-]+")


def _names_someone(words: list[str]) -> bool:
    return any(
        len(word) > 1 and any(c.isalpha() for c in word) and word.upper().strip(".") not in _WAY_OF_PAYING
        for word in words
    )


@lru_cache(maxsize=100_000)
def _printed_line(raw_description: str | None) -> tuple[bool, str | None]:
    """(whether the line is cash or a cheque, the printed payee without what changes from
    one payment to the next: dates, and every word with three or more digits in it, which
    is a reference, a card, account or store number). No name left is None."""
    if _CASH_OR_CHEQUE.search(raw_description or ""):
        return True, None
    text = _DATES.sub(" ", printed_payee(raw_description))
    words = [
        w for w in _BETWEEN_WORDS.split(text)
        if sum(c.isdigit() for c in w) < 3 and w.strip(".Xx") and w.upper() not in ("REF", "REFERENCE", "ID")
    ]
    return False, " ".join(words) if _names_someone(words) else None


def _merchant_name(merchant: str | None) -> str | None:
    """A merchant that names somebody, spaces collapsed, else None."""
    words = (merchant or "").split()
    return " ".join(words) if _names_someone([p for w in words for p in _BETWEEN_WORDS.split(w)]) else None


def _most_common(names: Counter) -> str:
    """Ties to the first in alphabetical order, so it never flips between loads."""
    return min(names.items(), key=lambda kv: (-kv[1], kv[0].upper(), kv[0]))[0]


@dataclass(frozen=True)
class PayeeGroups:
    keys: dict[str, str]  # transaction id -> its payee's key; a row that stands alone has none
    labels: dict[str, str]  # key -> what the payee is called

    def ids(self, keys: list[str]) -> list[str]:
        wanted = {k.upper() for k in keys}
        return [txn for txn, key in self.keys.items() if key.upper() in wanted]


def payee_groups(conn: sqlite3.Connection) -> PayeeGroups:
    """Which transactions went to (or came from) one payee, for reading only: repeating
    charges, top payees, the Check queue and the Transactions drill. Nothing is stored, and
    rules, learning and labelling do not read it (they go by counterparty_key alone).

    A row's key is, in this order:
      1. its counterparty_key (UPI lines);
      2. the merchant set on any row printed the same way, the most common one, so a payee
         has one key whether or not each of its rows was given a merchant;
      3. the printed payee in capitals, without dates and reference numbers.
    Cash, cheques and lines or merchants naming only a way of paying have no key: such a
    row stands alone. Worked out over the whole ledger, so a key means the same rows on
    every screen whatever its filters."""
    rows = conn.execute(
        "SELECT t.id, t.counterparty_key, t.raw_description, a.merchant FROM transactions t "
        "LEFT JOIN annotations a ON a.transaction_id = t.id ORDER BY t.txn_date, t.id"
    ).fetchall()
    merchants: dict[str, Counter] = {}
    for row in rows:
        if row["counterparty_key"] is None:
            cash, line = _printed_line(row["raw_description"])
            if line and (name := _merchant_name(row["merchant"])):
                merchants.setdefault(line.upper(), Counter())[name] += 1
    keys: dict[str, str] = {}
    printed: dict[str, str] = {}  # the latest line's spelling
    named: dict[str, Counter] = {}
    for row in rows:
        key = row["counterparty_key"]  # stored in capitals
        if key is None:
            cash, line = _printed_line(row["raw_description"])
            if cash:
                continue
            counts = merchants.get(line.upper()) if line else None
            name = _most_common(counts) if counts else _merchant_name(row["merchant"])
            if name:
                key = name.upper()
                named.setdefault(key, Counter())[name] += 1
            elif line:
                key = line.upper()
                printed[key] = line
            else:
                continue
        keys[row["id"]] = key
    labels = {key: _most_common(counts) for key, counts in named.items()}
    labels = printed | labels
    # A UPI payee's name, the user's own included, also names what is grouped with it.
    labels |= payee_labels(conn, [r["counterparty_key"] for r in rows if r["counterparty_key"]])
    return PayeeGroups(keys, labels)


def with_payee(conn: sqlite3.Connection, rows: list[dict]) -> list[dict]:
    """Add what a row needs to say who it was to, in place, and return the rows.

      payee       the resolved name
      payee_all   what every payment to this payee is called (no payment name);
                  None for a payment with no payee key, where "every payment" means nothing
      payee_name  the name the user gave the payee, if any
      note        the user's own note on the payment, else the UPI note they typed
      note_is_yours  True when `note` is the one the user wrote on this payment
      channel     UPI, NEFT, Card ...; None when the line does not say
    """
    names = load_payee_names(conn)
    labels = payee_labels(conn, [r["counterparty_key"] for r in rows if r.get("counterparty_key")])
    merchants = _merchants_of(conn, [_id_of(r) for r in rows if "merchant" not in r])
    for row in rows:
        key = row.get("counterparty_key")
        merchant = row["merchant"] if "merchant" in row else merchants.get(_id_of(row))
        row["payee"] = (
            _clean(row.get("display_name"))
            or names.get(key or "")
            or _clean(merchant)
            or labels.get(key or "")
            or printed_payee(row.get("raw_description"))
        )
        row["payee_all"] = labels.get(key) if key else None
        row["payee_name"] = names.get(key or "")
        own_note = _clean(row.get("user_note"))
        row["note"] = own_note or _note(row.get("upi_meta"))
        row["note_is_yours"] = own_note is not None
        row["channel"] = channel_of(row.get("raw_description"))
    return rows


def name_groups(conn: sqlite3.Connection, items: list[dict], payees: PayeeGroups) -> None:
    """Add what each grouped review-queue item calls its payee (with_payee), in place."""
    with_payee(conn, items)
    # A group with no UPI payee is still called one thing (what "the same for all" names).
    for item in items:
        if item["group_size"] > 1 and item["payee_all"] is None:
            item["payee_all"] = payees.labels[payees.keys[item["transaction_id"]]]


def set_payment_name(conn: sqlite3.Connection, transaction_id: str, name: str | None) -> bool:
    """Name one payment (None or blank clears it). False when it does not exist."""
    cur = conn.execute(
        "UPDATE transactions SET display_name = ? WHERE id = ?", (_clean(name), transaction_id)
    )
    return cur.rowcount > 0


def set_payment_note(conn: sqlite3.Connection, transaction_id: str, note: str | None) -> bool:
    """Write a note on one payment (None or blank clears it, and the UPI note
    shows again). A note that is exactly the UPI note changes nothing, so it is
    stored as no note of the user's. False when the payment does not exist."""
    row = conn.execute("SELECT upi_meta FROM transactions WHERE id = ?", (transaction_id,)).fetchone()
    if row is None:
        return False
    note = _clean(note)
    if note == _note(row[0]):
        note = None
    conn.execute("UPDATE transactions SET user_note = ? WHERE id = ?", (note, transaction_id))
    return True


def set_payee_name(conn: sqlite3.Connection, counterparty_key: str, name: str | None) -> None:
    """Name every payment to a payee, past and future (None or blank clears it)."""
    name = _clean(name)
    if name is None:
        conn.execute("DELETE FROM payee_names WHERE counterparty_key = ?", (counterparty_key,))
        return
    conn.execute(
        "INSERT INTO payee_names (counterparty_key, name) VALUES (?, ?) "
        "ON CONFLICT(counterparty_key) DO UPDATE SET name = excluded.name, updated_at = datetime('now')",
        (counterparty_key, name),
    )
