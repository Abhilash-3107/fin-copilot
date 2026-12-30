"""Generic bank statement parser: header-driven column mapping + balance-chain verification.

Works on any text-native PDF whose transactions are laid out as a table with a
recognizable header row (date / description / debit / credit / balance in any
order, or a single amount column with Dr/Cr markers). The table is read twice,
from its ruled lines and from where its words sit (parsers/layout.py), and the
reading the balances agree with most is kept. Correctness is enforced
arithmetically: each row must satisfy balance[i] == balance[i-1] ± amount, so
detect() only claims a PDF when the extracted rows are mathematically verified.

All parsing logic operates on plain row lists so it can be unit-tested without
PDFs; pdfplumber is only used in read_statement.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Literal

import pdfplumber

from finance_copilot.config import settings
from finance_copilot.models.transaction import Transaction
from finance_copilot.parsers.bank_identity import identify_bank, most_named_bank
from finance_copilot.parsers.base import StatementParser, head_text, upright
from finance_copilot.parsers.layout import Columns, Word, page_words, read_rows
from finance_copilot.parsers.upi import parse_upi_description

logger = logging.getLogger(__name__)

# Header keywords per role, checked in priority order so that e.g.
# "Withdrawal Amt." claims the debit role before the generic amount role.
_ROLE_KEYWORDS: list[tuple[str, list[str]]] = [
    ("debit", ["withdrawal", "debit", "dr amount", "paid out"]),
    ("credit", ["deposit", "credit", "cr amount", "paid in"]),
    ("balance", ["balance"]),
    ("date", ["date"]),
    ("drcr", ["dr/cr", "cr/dr", "dr / cr", "type"]),
    ("description", ["description", "particulars", "narration", "remarks", "transaction details", "details"]),
    ("amount", ["amount", "amt"]),
]

# A header row must resolve at least these roles to be trusted.
_REQUIRED_ROLES = {"date", "description"}
# Headings too short to look for inside a longer one: they must be the whole cell.
_WHOLE_CELL_ROLES = {"dr": "debit", "cr": "credit", "withdrawals": "debit", "deposits": "credit", "bal": "balance"}

_DATE_FORMATS = [
    "%d/%m/%Y", "%d/%m/%y", "%d-%m-%Y", "%d-%m-%y", "%d.%m.%Y",
    "%d %b %Y", "%d %b, %Y", "%d-%b-%Y", "%d-%b-%y", "%d %B %Y",
    "%Y-%m-%d", "%b %d, %Y",
]

# Minus in front, or in brackets, or behind the figure ("100.00-"), and the
# Unicode minus a spreadsheet may write.
_NEGATIVE_RE = re.compile(r"^\s*(?:[-\u2212]|\(\s*\d)")
_TRAILING_MINUS_RE = re.compile(r"\d\s*[-\u2212]\s*$")
_AMOUNT_RE = re.compile(r"-?\d[\d,]*(?:\.\d+)?")
# Dr/Cr in words or letters, glued to the figure or apart ("100.00DR", "100.00 Cr.").
_DRCR_RE = re.compile(r"(?<![A-Za-z])(credit|debit|cr|dr)(?![A-Za-z])\.?", re.IGNORECASE)
_CURRENCY_RE = re.compile(r"(?:₹|inr|rs\.?)", re.IGNORECASE)
# A decimal comma: a comma and exactly two digits at the end, and no dot anywhere
# ("100,00"). Indian grouping always ends in a group of three ("1,00,000"), so a
# comma two digits from the end is never grouping.
_DECIMAL_COMMA_RE = re.compile(r"\d,\d{2}$")
# A time of day after a date ("01/10/2026 10:15:00", "2026-10-01T10:15", "... 10:15 PM").
_TIME_RE = re.compile(r"[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:[AaPp][Mm])?$")

_OPENING_RE = re.compile(
    r"^\W*(?:opening\s+balance|(?:balance\s+)?brought\s+forward|(?:balance\s+)?b/f)(?!\w)", re.IGNORECASE
)

_VERIFY_TOLERANCE = 0.011  # rupee rounding slack on balance arithmetic
_MIN_VERIFIED_FRACTION = 0.8
_MIN_TRANSACTIONS = 3


@dataclass
class ColumnMap:
    date: int
    description: int
    debit: int | None = None
    credit: int | None = None
    amount: int | None = None
    drcr: int | None = None
    balance: int | None = None
    width: int = 0
    # One amount column whose sign says the direction (a spreadsheet's "-412.00"
    # is money out). Set only where the column has a negative number: a column of
    # plain numbers says nothing about direction, so it is not read as "all in".
    signed: bool = False

    def usable(self) -> bool:
        has_amount = (self.debit is not None or self.credit is not None or self.amount is not None)
        return has_amount


Direction = Literal["debit", "credit"]


@dataclass
class _Entry:
    txn_date: date
    description: str
    amount: float
    debit_credit: Direction | None  # None = direction unknown, inferred later
    balance: float | None
    row: int | None = None  # 1-based row of the source table, for messages about it


@dataclass
class ChainBreak:
    """A row whose balance is not the previous balance plus or minus its amount."""

    row: int | None
    txn_date: date
    amount: float
    expected: float
    printed: float


@dataclass
class ParseResult:
    transactions: list[Transaction] = field(default_factory=list)
    verified_fraction: float = 0.0
    checks: int = 0
    has_balances: bool = False
    # What the statement says the account opened with, when it prints a line for it.
    opening_balance: float | None = None
    # Rows that had an amount and no way to tell money in from money out.
    skipped_unknown_direction: int = 0
    # Consecutive balances that do not agree with the amount between them, in the
    # order the rows were resolved to.
    breaks: list[ChainBreak] = field(default_factory=list)
    # (row, text) of rows that carry an amount and a date cell that does not read
    # as a date: a column of dates in an order we do not read, not a footer.
    bad_dates: list[tuple[int, str]] = field(default_factory=list)
    # (row, text) of a dated row whose amount or balance cell has digits and does not
    # read as money: refused, never read as something else or dropped.
    bad_amounts: list[tuple[int, str]] = field(default_factory=list)
    # (row, text, style the column had before) of the first row whose money cell is
    # written with a decimal comma in a column of decimal points, or the other way round.
    mixed_decimals: tuple[int, str, str] | None = None

    @property
    def is_confident(self) -> bool:
        """True when there are enough rows and the balance arithmetic checks out. A
        quiet month of one or two payments is enough when the printed opening balance
        leads to every balance after it."""
        if len(self.transactions) < _MIN_TRANSACTIONS and not (
            self.transactions and self.opening_balance is not None and self.verified_fraction == 1.0
        ):
            return False
        if not self.has_balances or self.checks == 0:
            return False
        return self.verified_fraction >= _MIN_VERIFIED_FRACTION


def _norm_header(cell: str) -> str:
    return re.sub(r"[^a-z/ ]", "", cell.lower().replace("\n", " ")).strip()


def header_roles(row: list[str]) -> dict[str, int]:
    """The role each header cell names, by the same keywords for every source: {role: column}.
    A role is claimed by the first column that names it. The row may name too few
    roles to be a header (_map_header decides that)."""
    roles: dict[str, int] = {}
    for idx, raw in enumerate(row):
        cell = _norm_header(raw or "")
        if not cell:
            continue
        whole = _WHOLE_CELL_ROLES.get(cell)
        if whole is not None:
            roles.setdefault(whole, idx)
            continue
        for role, keywords in _ROLE_KEYWORDS:
            if role in roles:
                continue
            if any(kw in cell for kw in keywords):
                # Prefer the transaction date over a "value date" column
                if role == "date" and "value" in cell:
                    continue
                roles[role] = idx
                break
    return roles


def _map_header(row: list[str]) -> ColumnMap | None:
    """Try to interpret a row as the table header. Returns None if it isn't one."""
    roles = header_roles(row)

    if not _REQUIRED_ROLES.issubset(roles):
        return None

    cmap = ColumnMap(
        date=roles["date"],
        description=roles["description"],
        debit=roles.get("debit"),
        credit=roles.get("credit"),
        amount=roles.get("amount"),
        drcr=roles.get("drcr"),
        balance=roles.get("balance"),
        width=len(row),
    )
    return cmap if cmap.usable() else None


# The same shapes with the month first, for a file that prints them that way.
_MONTH_FIRST = {
    "%d/%m/%Y": "%m/%d/%Y", "%d/%m/%y": "%m/%d/%y", "%d-%m-%Y": "%m-%d-%Y",
    "%d-%m-%y": "%m-%d-%y", "%d.%m.%Y": "%m.%d.%Y",
}


def _parse_date(raw: str, order: str = "dmy") -> date | None:
    """A date in any of the shapes banks print. `order` says how a numeric date
    like 01/10/2026 reads: "dmy" (the day first, the Indian convention) or "mdy".
    A time of day after the date is ignored."""
    cleaned = _TIME_RE.sub("", (raw or "").replace("\n", " ").strip()).strip()
    if not cleaned:
        return None
    for fmt in _DATE_FORMATS:
        if order == "mdy":
            fmt = _MONTH_FIRST.get(fmt, fmt)
        try:
            return datetime.strptime(cleaned, fmt).date()
        except ValueError:
            continue
    return None


def parse_date_either_way(raw: str) -> date | None:
    """A date in either order, the day first when both read: whether a cell is a
    date at all, not which date."""
    return _parse_date(raw, "dmy") or _parse_date(raw, "mdy")


def _parse_amount(raw: str) -> tuple[float, Direction | None] | None:
    """Parse a money cell. Returns (abs_value, 'debit'|'credit'|None) or None if not numeric."""
    cleaned = _CURRENCY_RE.sub("", (raw or "").replace("\n", " ")).strip()
    if not cleaned:
        return None

    marker: Direction | None = None
    m = _DRCR_RE.search(cleaned)
    if m:
        marker = "credit" if m.group(1).lower().startswith("cr") else "debit"
        # "100.00(Dr)" leaves its brackets behind.
        cleaned = _DRCR_RE.sub("", cleaned).replace("()", "")

    cleaned = cleaned.strip().replace("\u2212", "-")
    # Brackets and a minus behind the figure are signs: the sign is read by
    # is_negative, so only the number is kept here.
    if cleaned.startswith("(") and cleaned.endswith(")"):
        cleaned = cleaned[1:-1].strip()
    if cleaned.endswith("-"):
        cleaned = cleaned[:-1].strip()
    cleaned = cleaned.lstrip("+")
    if has_decimal_comma(cleaned):
        # "100,00" or "1,234,56": the last comma is the decimal one.
        whole, _, cents = cleaned.rpartition(",")
        figure = whole.replace(",", "") + "." + cents
        return (abs(float(figure)), marker) if _AMOUNT_RE.fullmatch(figure) else None
    num = _AMOUNT_RE.fullmatch(cleaned)
    if num is None:
        return None
    return abs(float(num.group(0).replace(",", ""))), marker


def has_decimal_comma(cleaned: str) -> bool:
    """A money cell that ends in a comma and exactly two digits, with no dot in it."""
    return "." not in cleaned and _DECIMAL_COMMA_RE.search(cleaned.strip()) is not None


def decimal_style(raw: str) -> str | None:
    """'dot' for a figure written with a decimal point, 'comma' for one written with a
    decimal comma, None for a figure that says nothing about it ("100", "1,000")."""
    cleaned = _CURRENCY_RE.sub("", raw or "")
    cleaned = _DRCR_RE.sub("", cleaned).strip().strip("()+-\u2212 ")
    if re.search(r"\.\d", cleaned):
        return "dot"
    if has_decimal_comma(cleaned):
        return "comma"
    return None


def is_negative(raw: str) -> bool:
    """True for a money cell written with a minus sign (in front or behind) or in brackets."""
    text = _CURRENCY_RE.sub("", raw or "")
    return _NEGATIVE_RE.match(text) is not None or _TRAILING_MINUS_RE.search(
        _DRCR_RE.sub("", text)
    ) is not None


def _signed_balance(raw: str) -> float | None:
    """A balance cell's figure, below zero when the account is overdrawn: written
    with a minus, or as "Dr"."""
    parsed = _parse_amount(raw)
    if parsed is None:
        return None
    return -parsed[0] if is_negative(raw) or parsed[1] == "debit" else parsed[0]


def _clean_text(raw: str) -> str:
    return re.sub(r"\s+", " ", (raw or "")).strip()


def _row_to_entry(row: list[str], cmap: ColumnMap, date_order: str = "dmy") -> _Entry | str | None:
    """Convert a table row to an entry.

    Returns an _Entry for a transaction row, a str (description fragment) for a
    continuation row, or None for rows to ignore (headers, summaries, blanks).
    """
    if len(row) < cmap.width:
        row = row + [""] * (cmap.width - len(row))

    txn_date = _parse_date(row[cmap.date], date_order)
    description = _clean_text(row[cmap.description])

    debit = _parse_amount(row[cmap.debit]) if cmap.debit is not None else None
    credit = _parse_amount(row[cmap.credit]) if cmap.credit is not None else None
    amount = _parse_amount(row[cmap.amount]) if cmap.amount is not None else None
    balance = _signed_balance(row[cmap.balance]) if cmap.balance is not None else None

    if txn_date is None:
        # Wrapped description lines carry text but no date and no amounts
        if description and debit is None and credit is None and amount is None:
            return description
        return None

    if debit is not None and debit[0] > 0:
        return _Entry(txn_date, description, debit[0], "debit", balance)
    if credit is not None and credit[0] > 0:
        return _Entry(txn_date, description, credit[0], "credit", balance)
    if amount is not None and amount[0] > 0:
        direction: Direction | None = amount[1]
        if direction is None and cmap.drcr is not None:
            cell = (row[cmap.drcr] or "").strip().lower()
            if cell.startswith("cr") or cell in ("c", "deposit"):
                direction = "credit"
            elif cell.startswith(("dr", "debit")) or cell in ("d", "withdrawal"):
                direction = "debit"
        if direction is None and cmap.signed:
            direction = "debit" if is_negative(row[cmap.amount]) else "credit"
        return _Entry(txn_date, description, amount[0], direction, balance)

    return None  # dated row with no amount (e.g. "Opening Balance" line)


def _chain_score(entries: list[_Entry], opening: float | None = None) -> tuple[float, int]:
    """Fraction of consecutive balance pairs consistent with the amounts between them,
    the printed opening balance and the first payment being one such pair."""
    checks = 0
    ok = 0
    prev_balance = opening
    for e in entries:
        if e.balance is None:
            prev_balance = None
            continue
        if prev_balance is not None and e.debit_credit is not None:
            expected = e.amount if e.debit_credit == "credit" else -e.amount
            checks += 1
            if abs((e.balance - prev_balance) - expected) <= _VERIFY_TOLERANCE:
                ok += 1
        prev_balance = e.balance
    return (ok / checks if checks else 0.0), checks


def _date_order_score(entries: list[_Entry]) -> float:
    """Fraction of consecutive date pairs in non-decreasing (chronological) order."""
    pairs = list(zip(entries, entries[1:], strict=False))  # offset by one by design
    if not pairs:
        return 1.0
    good = sum(1 for a, b in pairs if a.txn_date <= b.txn_date)
    return good / len(pairs)


def _infer_directions(entries: list[_Entry], opening: float | None = None) -> None:
    """Fill unknown debit/credit using the running-balance delta (in place)."""
    prev_balance = opening
    for e in entries:
        if e.debit_credit is None and e.balance is not None and prev_balance is not None:
            e.debit_credit = "credit" if e.balance >= prev_balance else "debit"
        prev_balance = e.balance if e.balance is not None else None


def _swap_directions(entries: list[_Entry]) -> list[_Entry]:
    flipped: dict[Direction, Direction] = {"debit": "credit", "credit": "debit"}
    return [
        _Entry(e.txn_date, e.description, e.amount,
               flipped.get(e.debit_credit) if e.debit_credit else None, e.balance, e.row)
        for e in entries
    ]


def _resolve(entries: list[_Entry], opening: float | None = None) -> tuple[list[_Entry], float, int]:
    """Pick the (order, debit/credit polarity) variant the balance chain agrees with most."""
    best: tuple[float, float, list[_Entry], int] | None = None
    for ordered in (entries, list(reversed(entries))):
        for candidate in (ordered, _swap_directions(ordered)):
            candidate = [
                _Entry(e.txn_date, e.description, e.amount, e.debit_credit, e.balance, e.row)
                for e in candidate
            ]
            _infer_directions(candidate, opening)
            frac, checks = _chain_score(candidate, opening)
            key = (frac, _date_order_score(candidate))
            if best is None or key > (best[0], best[1]):
                best = (frac, key[1], candidate, checks)
    assert best is not None
    return best[2], best[0], best[3]


def _chain_breaks(entries: list[_Entry]) -> list[ChainBreak]:
    """Every consecutive balance pair that disagrees with the amount between them
    (the rule _chain_score counts), with what the balance should have been."""
    found: list[ChainBreak] = []
    prev_balance: float | None = None
    for e in entries:
        if e.balance is None:
            prev_balance = None
            continue
        if prev_balance is not None and e.debit_credit is not None:
            expected = prev_balance + (e.amount if e.debit_credit == "credit" else -e.amount)
            if abs(e.balance - expected) > _VERIFY_TOLERANCE:
                found.append(ChainBreak(e.row, e.txn_date, e.amount, round(expected, 2), e.balance))
        prev_balance = e.balance
    return found


def _finish(entries: list[_Entry], opening: float | None = None) -> ParseResult:
    """Entries as read -> verified transactions: the order and direction polarity the
    balance chain agrees with most, then one Transaction each."""
    if not entries:
        return ParseResult()

    entries, verified_fraction, checks = _resolve(entries, opening)
    has_balances = any(e.balance is not None for e in entries)

    transactions = []
    skipped_unknown_direction = 0
    for e in entries:
        if e.debit_credit is None:
            skipped_unknown_direction += 1
            continue
        transactions.append(
            Transaction(
                txn_date=e.txn_date,
                amount=e.amount,
                debit_credit=e.debit_credit,
                raw_description=e.description,
                running_balance=e.balance,
                upi_meta=parse_upi_description(e.description, settings.upi_noise_keywords),
            )
        )
    if skipped_unknown_direction:
        logger.warning("generic parser | %d rows skipped: debit/credit direction undeterminable",
                       skipped_unknown_direction)

    return ParseResult(
        transactions=transactions,
        verified_fraction=verified_fraction,
        checks=checks,
        has_balances=has_balances,
        opening_balance=opening,
        skipped_unknown_direction=skipped_unknown_direction,
        breaks=_chain_breaks(entries),
    )


def _opening_balance(row: list[str], cmap: ColumnMap) -> float | None:
    """The balance of a line that says what the account opened with ("B/F"), which
    is no payment: it has a balance and no amount."""
    cells = row + [""] * (cmap.width - len(row))
    if cmap.balance is None or not _OPENING_RE.match(_clean_text(cells[cmap.description])):
        return None
    money = (cmap.debit, cmap.credit, cmap.amount)
    if any(c is not None and (_parse_amount(cells[c]) or (0.0,))[0] > 0 for c in money):
        return None
    return _signed_balance(cells[cmap.balance])


def extract_transactions(tables: list[list[list[str | None]]]) -> ParseResult:
    """Pure-logic core: tables (lists of rows) → verified transactions."""
    cmap: ColumnMap | None = None
    entries: list[_Entry] = []
    opening: float | None = None

    for table in tables:
        for raw_row in table:
            if raw_row is None:
                continue
            row = [(cell or "") for cell in raw_row]
            header = _map_header(row)
            if header is not None:
                cmap = header  # first header locks mapping; repeats on later pages are skipped
                continue
            if cmap is None:
                continue
            if (brought := _opening_balance(row, cmap)) is not None:
                # Only the first is the statement's; later ones open a page.
                opening = brought if opening is None and not entries else opening
                continue
            result = _row_to_entry(row, cmap)
            if isinstance(result, _Entry):
                entries.append(result)
            elif isinstance(result, str) and entries:
                entries[-1].description = f"{entries[-1].description} {result}".strip()

    return _finish(entries, opening)


def extract_with_map(
    rows: list[list[str]], cmap: ColumnMap, first_row: int = 1, date_order: str = "dmy"
) -> ParseResult:
    """The same rows-to-payments step for a table whose columns are already known
    (a spreadsheet's, read from its header or chosen by the person). `rows` start
    at table row `first_row`, which the entries keep for messages. A line with
    text and no date or amount is not part of the previous payment here, as a PDF's
    wrapped line is: a sheet does not wrap, and a footer must not join a payment.
    A dated row whose money cell cannot be read, and a money column that writes
    some figures with a decimal point and some with a decimal comma, are recorded
    (bad_amounts, mixed_decimals) for the caller to refuse: a figure that is
    dropped or read 100 times too large is worse than no statement."""
    entries: list[_Entry] = []
    bad_dates: list[tuple[int, str]] = []
    bad_amounts: list[tuple[int, str]] = []
    mixed: tuple[int, str, str] | None = None
    columns = [c for c in (cmap.debit, cmap.credit, cmap.amount, cmap.balance) if c is not None]
    style: dict[int, str] = {}
    for offset, raw in enumerate(rows):
        row = [(cell or "") for cell in raw]
        padded = row + [""] * (cmap.width - len(row))
        dated = _parse_date(padded[cmap.date], date_order) is not None
        if dated:
            unreadable = next(
                (
                    padded[c].strip() for c in columns
                    if any(ch.isdigit() for ch in padded[c]) and _parse_amount(padded[c]) is None
                ),
                None,
            )
            if unreadable is not None:
                bad_amounts.append((first_row + offset, unreadable))
            if mixed is None:
                for c in columns:
                    seen = decimal_style(padded[c])
                    if seen is None:
                        continue
                    before = style.setdefault(c, seen)
                    if seen != before:
                        mixed = (first_row + offset, padded[c].strip(), before)
                        break
        result = _row_to_entry(row, cmap, date_order)
        if isinstance(result, _Entry):
            result.row = first_row + offset
            entries.append(result)
            continue
        text = padded[cmap.date].strip()
        money = [c for c in (cmap.debit, cmap.credit, cmap.amount) if c is not None]
        if (
            text and any(ch.isdigit() for ch in text) and not dated
            and any(_parse_amount(padded[c]) for c in money)
        ):
            bad_dates.append((first_row + offset, text))
    parsed = _finish(entries)
    parsed.bad_dates = bad_dates
    parsed.bad_amounts = bad_amounts
    parsed.mixed_decimals = mixed
    return parsed


def heading_columns(row: list[str]) -> Columns | None:
    """A heading row's columns, for the reader that goes by position."""
    cmap = _map_header(row)
    if cmap is None:
        return None
    money = [c for c in (cmap.debit, cmap.credit, cmap.amount) if c is not None]
    return Columns(cmap.date, cmap.description, money, cmap.balance)


@dataclass
class StatementReading:
    """What a PDF's pages gave: the payments, and why there are none when there are none."""

    result: ParseResult
    has_text: bool
    has_heading: bool

    @property
    def refusal(self) -> str | None:
        """What to tell the person when the payments cannot be trusted; None when they can."""
        if self.result.is_confident:
            return None
        if not self.has_text:
            return (
                "This PDF is a scan or a photo, so there is no text in it to read. "
                "Download the statement from your bank's website or app, or add it as a CSV or Excel file."
            )
        if not self.has_heading:
            return (
                "This PDF has no table of transactions that Unomic can read. "
                "It looks for a heading with the date, description, amount and balance. "
                "If your bank offers the statement as a CSV or Excel file, add that instead."
            )
        count = len(self.result.transactions)
        if not count:
            return (
                "Unomic found the table in this PDF but could not read any transactions in it. "
                "If your bank offers the statement as a CSV or Excel file, add that instead."
            )
        rows = "1 transaction" if count == 1 else f"{count} transactions"
        return (
            f"Unomic read {rows} in this PDF, but the running balance does not confirm them, "
            "so nothing was added. "
            "If your bank offers the statement as a CSV or Excel file, add that instead."
        )


def _confirmed(result: ParseResult) -> int:
    """How many balances agree with the payment before them."""
    return round(result.verified_fraction * result.checks)


def read_statement(pdf_path: str, password: str | None = None) -> StatementReading:
    """Read a PDF's payments both ways and keep the better reading: one that can be
    trusted before one that cannot, then the one with more balances confirmed. The
    ruled reading wins a tie, since cells a bank drew need no working out. Both are
    always read: a table ruled on some pages only would otherwise lose the others
    without a sign."""
    tables: list[list[list[str | None]]] = []
    pages: list[list[Word]] = []
    with pdfplumber.open(pdf_path, password=password) as pdf:
        for original in pdf.pages:
            page = upright(original)
            tables.extend(t for t in page.extract_tables() if t)
            pages.append(page_words(page))
            original.close()

    ruled = extract_transactions(tables)
    by_position = read_rows(pages, heading_columns, lambda text: parse_date_either_way(text) is not None)
    placed = extract_transactions([[list(row) for row in table] for table in by_position])
    better = (placed.is_confident, _confirmed(placed)) > (ruled.is_confident, _confirmed(ruled))
    result = placed if better else ruled
    logger.info(
        "generic parser | ruled: txns=%d verified=%.0f%% | by position: txns=%d verified=%.0f%% | kept %s",
        len(ruled.transactions), ruled.verified_fraction * 100,
        len(placed.transactions), placed.verified_fraction * 100, "position" if better else "ruled",
    )
    return StatementReading(
        result=result,
        has_text=any(pages),
        has_heading=bool(by_position)
        or any(_map_header([c or "" for c in row]) for table in tables for row in table if row),
    )


class GenericStatementParser(StatementParser):
    """Fallback parser for banks without a dedicated implementation.

    Only claims a PDF (detect → True) when the extracted rows pass the
    running-balance verification, so it cannot silently ingest wrong amounts.
    """

    version: str = "0.2.0"
    bank_name: str = "generic"

    def __init__(self) -> None:
        self._cache: dict[str, StatementReading] = {}

    def detect(self, pdf_path: str, password: str | None = None) -> bool:
        try:
            return self._read(pdf_path, password).result.is_confident
        except Exception as exc:
            logger.warning("generic parser | could not read the PDF: %s", type(exc).__name__)
            return False

    def parse(self, pdf_path: str, password: str | None = None) -> list[Transaction]:
        result = self._read(pdf_path, password).result
        if result.transactions and result.verified_fraction < 1.0:
            logger.warning(
                "generic parser | balance chain verified for %.0f%% of %d checks",
                result.verified_fraction * 100, result.checks,
            )
        return result.transactions

    def refusal(self, pdf_path: str, password: str | None = None) -> str | None:
        """Why detect() said no, in words for the person; None when it said yes or
        the file could not be opened at all."""
        try:
            return self._read(pdf_path, password).refusal
        except Exception:
            return None

    def _read(self, pdf_path: str, password: str | None) -> StatementReading:
        if pdf_path not in self._cache:
            reading = read_statement(pdf_path, password)
            if reading.result.transactions:
                head = head_text(pdf_path, password)
                bank = identify_bank(head.text) or most_named_bank(head.cover)
                self.bank_name = f"{bank} (auto)" if bank else "generic"
            skipped = reading.result.skipped_unknown_direction
            if skipped:
                what = "1 transaction was" if skipped == 1 else f"{skipped} transactions were"
                self.notices = (
                    f"{what} left out because the statement does not say if the money went in or out. "
                    "Check the first transactions against the PDF.",
                )
            self._cache[pdf_path] = reading
        return self._cache[pdf_path]
