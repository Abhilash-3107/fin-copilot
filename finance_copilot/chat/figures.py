"""The figures in an answer, and whether the turn's tool results hold them.

One reader serves both this and the model check. It reads every number that is not part of
a date and says what it is: a percentage, money (a currency, lakh, crore, k, paise, rupees),
possibly money (grouped digits, or a bare number after a word for money, after "label:" or
alone in a table cell), or plain (a count, a year). Money must be an amount in a result; a
possible amount may also be a count there; plain numbers are not checked. Signs are not
compared: "down ₹500" says -500 in words.
"""
from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass

_CURRENCY = r"(?:\u20b9|\b(?:Rs|INR)(?![A-Za-z])\.?)"
_NUMBER = re.compile(
    rf"(?:(?P<cur>{_CURRENCY})\s?[-+\u2212]?\s?|(?<![A-Za-z0-9_])(?<!\d[.,]))"
    r"(?P<n>\d{1,3}(?:,\d{2})*,\d{3}(?:\.\d+)?|(?(cur)\d{1,3}(?: \d{3})+|(?!))|\d+(?:\.\d+)?)(?![.,]?\d)"
    r"(?:\s?(?P<scale>thousand|lakhs?|lacs?|crores?|million|mn|cr|k|l)(?![A-Za-z0-9]))?"
    r"(?P<after>\s?(?:%|percent\b|per cent\b|rupees?\b|INR\b|Rs\b\.?|/-))?",
    re.IGNORECASE)
_SCALE = {
    "k": 1e3, "thousand": 1e3, "lakh": 1e5, "lakhs": 1e5, "lac": 1e5, "lacs": 1e5, "l": 1e5,
    "crore": 1e7, "crores": 1e7, "cr": 1e7, "million": 1e6, "mn": 1e6,
}

_HEDGED = re.compile(r"(?:\b(?:about|around|roughly|approximately|approx\.?|nearly|almost|close to)|~|\u2248)$",
                     re.IGNORECASE)
_AT_LEAST = re.compile(r"\b(?:over|above|more than|at least|upwards of)$", re.IGNORECASE)
_AT_MOST = re.compile(r"\b(?:under|below|less than|at most|up to)$", re.IGNORECASE)
_BOUND = 0.1  # how far past "over 8,000" the figure meant may lie

# "32 payments", "1,234 uncategorised transactions", "12 UPI payments": how many, not how much.
_COUNTED = re.compile(
    r"\s*(?:(?!(?:on|in|for|at|to|of|from|across|over)\b)[A-Za-z-]+\s+){0,2}"
    r"(?:payments?|transactions?|times|days?|months?|weeks?|years?|rides?|orders?|items?|entries|"
    r"rows?|accounts?|people|groups?|rules?|payees?|visits?|purchases?|debits?|credits?|transfers?)\b",
    re.IGNORECASE)
_MONEY_WORD = re.compile(
    r"\b(?:spent|spend|paid|received|totals?|totall?ed|totall?ing|amounts?|amounted|balance|costs?|comes|came|worth)"
    r"(?:\s+(?:is|was|of|at|to|about|around|roughly|a total of))*\s*[:=|]?\s*$", re.IGNORECASE)
# What a "label:" or a column heading says it holds.
_HOLDS_MONEY = re.compile(r"\u20b9|\b(?:amount|balance|spent|spend|cost|paid|inr|rs)\b", re.IGNORECASE)
_HOLDS_COUNTS = re.compile(
    r"#|\b(?:payments?|transactions?|count|times|rides?|orders?|visits?|purchases?|number|no|qty|entries|items|"
    r"rows?|days?|months?|weeks?|year|date|rank|accounts|payees|rules|debits|credits|transfers|people|groups)\b",
    re.IGNORECASE)

_MONTH = (r"(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|"
          r"Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b\.?")
_DATES = [re.compile(p) for p in (
    r"\bFY\s?\d{2,4}(?:\s?[-/\u2013]\s?\d{2,4})?",
    r"(?<![\d,.])(?:19|20)\d\d-\d\d(?:-\d\d)?(?![\d,.])",
    r"(?<![\d,.])\d{1,2}[./-]\d{1,2}[./-]\d{2,4}(?![\d,])",
    r"(?<![\d,:])\d{1,2}(?::\d\d(?::\d\d)?|\.\d\d(?=\s?[ap]\.?m\b))",
    rf"(?<![\d,.\u20b9])(?<!Rs )(?<!INR )\d{{1,2}}(?:st|nd|rd|th)?[ -]{_MONTH}(?:,?[ -]?(?:19|20)\d\d(?![\d,]))?",
    rf"\b{_MONTH}[ -]?(?:19|20)\d\d(?![\d,]|\.\d)",
    rf"(?<![\d,.])(?:19|20)\d\d[ -]{_MONTH}(?![A-Za-z])",
    rf"\b{_MONTH} \d{{1,2}}(?:st|nd|rd|th)?(?!\d|[.,]\d)(?:,? (?:19|20)\d\d(?![\d,]))?",
)]

# The numbers in what the tools answer (and are asked) that are not money: counts, days of a
# month, a year, and a share (kept_rate). amounts.py reads the same list: a test holds every
# number the tools can answer to this one or to its list of money.
NOT_MONEY = frozenset({
    "count", "more", "groups", "statements", "transactions", "payments", "unsorted", "guessed", "skipped",
    "waiting", "questions", "payees", "to_confirm", "days_left", "usual_day", "times_sorted", "monthly_count",
    "your_rules", "remembered_payees", "small_payment_rules", "kept_rate",
    "limit", "financial_year",  # asked, never answered
})
_SHARES = frozenset({"kept_rate"})  # 0 to 1


@dataclass(frozen=True)
class Figure:
    text: str
    value: float  # without its sign, with lakh, crore and k worked in
    kind: str = "money"  # "percent", "money", "maybe" (money or a count) or "plain"
    decimals: int = 0
    scale: float = 1
    hedged: bool = False  # written after "about", "roughly"
    bound: int = 0  # 1 for "over X" and "X+", -1 for "under X"
    start: int = 0

    @property
    def percent(self) -> bool:
        return self.kind == "percent"

    def matches(self, amount: float) -> bool:
        amount = abs(amount)
        off = abs(amount - self.value)
        if self.bound:
            return -1 < (amount - self.value) * self.bound <= _BOUND * self.value
        if self.percent:
            return off <= (1 if self.hedged else 0.5 * 10 ** -self.decimals) + 1e-9
        if self.scale > 1:  # "1.2 lakh" is a rounding by nature, "1 lakh" only when near
            return off <= min(0.5 * 10 ** -self.decimals * self.scale, 0.05 * amount) + 1e-9
        if self.hedged and not self.decimals and self.value:
            whole = int(self.value)
            step = 10 ** (len(str(whole)) - len(str(whole).rstrip("0")))
            if off <= min(step / 2, 0.02 * amount) + 1e-9:
                return True
        if self.decimals:
            return off <= 0.5 * 10 ** -self.decimals + 1e-9
        return off < 1  # rounded or cut to the rupee


def _blank(text: str) -> str:
    """`text` with dates and times blanked out, every position kept."""
    text = text.replace("*", " ").replace("\u00a0", " ").replace("\u202f", " ")
    for pattern in _DATES:
        text = pattern.sub(lambda m: " " * len(m.group()), text)
    return text


def _cells(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def _headings(lines: list[str]) -> list[list[str]]:
    """For each line, the column headings of the table it is in; none outside a table."""
    found: list[list[str]] = []
    header: list[str] | None = None
    for i, line in enumerate(lines):
        if not line.strip().startswith("|"):
            header = None
        elif header is None:
            below = lines[i + 1].strip() if i + 1 < len(lines) else ""
            titles = below.startswith("|") and (set(below) <= set("|-: ") or not re.search(r"\d", line))
            header = _cells(line) if titles else []
        found.append(header or [])
    return found


def _counting(label: str) -> bool:
    return bool(_HOLDS_COUNTS.search(label)) and not _HOLDS_MONEY.search(label)


def _possibly_money(line: str, start: int, end: int, headings: list[str]) -> bool:
    """Whether what stands around a bare number says it could be an amount."""
    before, after = line[:start], line[end:]
    if line.strip().startswith("|"):
        column = before.strip().count("|") - 1
        alone = before.rstrip().endswith("|") and after.lstrip()[:1] in ("|", "")
        if alone:
            return not (column < len(headings) and _counting(headings[column]))
    label = re.fullmatch(r"[^A-Za-z|]*([A-Za-z][^:|]{0,60}):\s*", before)
    if label and not after.strip(" .;,"):
        return not _counting(label.group(1))
    return bool(_MONEY_WORD.search(before))


def numbers(text: str) -> list[Figure]:
    """Every number in `text` that is not part of a date, in the order written."""
    lines = _blank(text).split("\n")
    found: list[Figure] = []
    offset = 0
    for line, headings in zip(lines, _headings(lines), strict=True):
        for match in _NUMBER.finditer(line):
            digits = match["n"].replace(",", "").replace(" ", "")
            value, decimals = float(digits), len(digits.partition(".")[2])
            scale, after = match["scale"], (match["after"] or "").strip().lower()
            if scale and not match["cur"] and scale.lower() in ("l", "cr"):
                # "1.98L" and "1.7 cr", but not litres, or the "Cr" of a bank line.
                if scale == "l" or "," in match["n"] or value >= 1000:
                    scale = None
            end = match.end()
            if not (match["cur"] or scale or after) and re.match(r"[A-Za-z_]", line[end:]):
                continue  # "10th", "2x"
            money_word = match["cur"] or scale or (after and after[0] not in "%p")
            year = not decimals and "," not in match["n"] and 1990 <= value <= 2100
            if after.startswith(("%", "per")):
                kind = "percent"
            elif money_word or (decimals == 2 and not re.match(r"\s?(?:km|kg|GB|MB)\b", line[end:])):
                kind = "money"
            elif year or (digits.startswith("0") and not decimals) or _COUNTED.match(line, end):
                kind = "plain"
            elif "," in match["n"] or _possibly_money(line, match.start(), end, headings):
                kind = "maybe"
            else:
                kind = "plain"
            before = line[:match.start()].rstrip(" -+\u2212")
            multiplier = _SCALE[scale.lower()] if scale else 1
            bound = 1 if _AT_LEAST.search(before) or line[end:end + 1] == "+" else -1 if _AT_MOST.search(before) else 0
            found.append(Figure(
                text=match.group().strip(), value=value * multiplier, kind=kind, decimals=decimals,
                scale=multiplier, hedged=bool(_HEDGED.search(before)), bound=bound, start=offset + match.start(),
            ))
        offset += len(line) + 1
    return found


def figures(text: str) -> list[Figure]:
    """The amounts and percentages in `text`: every number that is not plain."""
    # "100%" is "all of it", not a figure from anywhere.
    return [f for f in numbers(text) if f.kind != "plain" and not (f.percent and f.value == 100)]


def held(results: Iterable) -> tuple[set[float], set[float], set[float]]:
    """(amounts, percentages, counts) in tool results: their numbers, and the figures
    written in their text (a note, a reason)."""
    amounts: set[float] = set()
    percents: set[float] = set()
    counts: set[float] = set()

    def walk(value, key: str = "") -> None:
        if isinstance(value, dict):
            for name, inner in value.items():
                walk(inner, name)
        elif isinstance(value, list | tuple):
            for inner in value:
                walk(inner, key)
        elif isinstance(value, bool) or value is None:
            return
        elif isinstance(value, int | float):
            if key in _SHARES:
                percents.add(abs(value) * 100)
            else:
                (counts if key in NOT_MONEY else amounts).add(abs(float(value)))
        elif isinstance(value, str):
            for figure in figures(value):
                (percents if figure.percent else amounts).add(figure.value)

    for result in results:
        walk(result)
    return amounts, percents, counts


def unsupported(text: str, results: Iterable) -> list[Figure]:
    amounts, percents, counts = held(results)
    pool = {"percent": percents, "money": amounts, "maybe": amounts | counts}
    return [f for f in figures(text) if not any(f.matches(v) for v in pool[f.kind])]


def unsupported_figures(text: str, results: Iterable) -> list[str]:
    """Every amount and percentage in `text` that is in no tool result of the turn, as
    written."""
    return [f.text for f in unsupported(text, results)]
