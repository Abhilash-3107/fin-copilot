"""The figures in an answer, and whether the turn's tool results hold them.

An amount is a number written as money (a currency, lakh, crore, k, grouped digits, paise,
or a word such as "spent" before it), a percentage one written with % or "percent". Dates,
years and counts are not amounts. Signs are not compared: "down ₹500" says -500 in words.
"""
from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass

_NUMBER = r"\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?"
_START = r"(?<![A-Za-z0-9_])(?<!\d[.,])"
_END = r"(?![A-Za-z0-9_])(?![.,]\d)"
_SIGN = r"[-+\u2212]?\s?"
_CURRENCY = r"(?:\u20b9|\b(?:Rs|INR)(?![A-Za-z])\.?)"
_SCALE = {
    "k": 1e3, "thousand": 1e3, "lakh": 1e5, "lakhs": 1e5, "lac": 1e5, "lacs": 1e5, "l": 1e5,
    "crore": 1e7, "crores": 1e7, "cr": 1e7, "million": 1e6, "mn": 1e6,
}
_WORD_SCALE = r"thousand|lakhs?|lacs?|crores?|million|mn"
_COUNTED = (
    r"(?!\s*(?:payments?|transactions?|times|days?|months?|weeks?|years?|rides?|orders?|items?|entries|"
    r"rows?|accounts?|people|groups?|rules?|payees?|visits?|purchases?|debits?|credits?|transfers?)\b)"
)

# Tried in this order; a number already taken is not read again. Group "n" is the number
# and "scale" the word that multiplies it.
_MONEY = [
    re.compile(
        rf"{_CURRENCY}\s?{_SIGN}(?P<n>{_NUMBER})(?:\s?(?P<scale>(?:{_WORD_SCALE}|k|cr|L)(?![A-Za-z0-9])))?"
        r"(?:\s?/-)?", re.IGNORECASE),
    re.compile(
        rf"{_START}(?P<n>{_NUMBER})(?:\s?(?P<scale>(?:{_WORD_SCALE}|k)(?![A-Za-z])))?"
        r"\s?(?:rupees?\b|INR\b|Rs\b\.?|/-)", re.IGNORECASE),
    re.compile(rf"{_START}(?P<n>{_NUMBER})(?:\s?(?P<scale>{_WORD_SCALE})|(?P<k>k))(?![A-Za-z0-9])", re.IGNORECASE),
    re.compile(rf"{_START}(?P<n>\d{{1,3}}(?:,\d{{2,3}})+(?:\.\d+)?){_END}(?!\s?%){_COUNTED}"),
    re.compile(rf"{_START}(?P<n>\d+\.\d{{2}}){_END}(?!\s?(?:%|percent|per cent|km|kg|GB|MB)){_COUNTED}"),
]
# A bare number right after a word for money. Small numbers and years are left alone.
_AFTER_A_WORD = re.compile(
    r"\b(?:spent|spend|paid|received|totals?|totall?ed|totall?ing|amounts?|amounted|balance|costs?|comes|came|worth)"
    r"(?:\s+(?:is|was|of|at|to|about|around|roughly|a total of))*\s*[:=]?\s*"
    rf"(?P<n>\d+(?:\.\d+)?){_END}(?!\s?%){_COUNTED}", re.IGNORECASE)
_PERCENT = re.compile(rf"{_START}(?P<n>{_NUMBER})\s?(?:%|percent\b|per cent\b)", re.IGNORECASE)
_ANY = re.compile(rf"{_START}(?P<n>{_NUMBER})(?:\s?(?P<scale>(?:{_WORD_SCALE}|k)(?![A-Za-z0-9])))?", re.IGNORECASE)
_ABOUT = re.compile(r"(?:\b(?:about|around|roughly|approximately|approx\.?|nearly|almost|close to)|~|\u2248)\s*$",
                    re.IGNORECASE)

_MONTH = (r"(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|"
          r"Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b\.?")
_NOT_MONEY = [re.compile(p) for p in (
    r"\bFY\s?\d{2,4}(?:\s?[-/\u2013]\s?\d{2,4})?",
    r"(?<![\d,.])(?:19|20)\d\d-\d\d(?:-\d\d)?(?![\d,.])",
    r"(?<![\d,.])\d{1,2}[./-]\d{1,2}[./-]\d{2,4}(?![\d,])",
    r"(?<![\d,:])\d{1,2}:\d\d(?::\d\d)?",
    rf"(?<![\d,.\u20b9])(?<!Rs )(?<!INR )\d{{1,2}}(?:st|nd|rd|th)?[ -]{_MONTH}(?:,?[ -]?(?:19|20)\d\d(?![\d,]))?",
    rf"\b{_MONTH}[ -]?(?:19|20)\d\d(?![\d,]|\.\d)",
    rf"\b{_MONTH} \d{{1,2}}(?:st|nd|rd|th)?(?![\d,]|\.\d)(?:,? (?:19|20)\d\d(?![\d,]))?",
)]

# Numbers under these names in a result are how many, not how much.
_COUNTS = frozenset({
    "count", "more", "groups", "statements", "usual_day", "days_left", "unsorted", "guessed", "skipped", "waiting",
    "questions", "to_confirm", "times_sorted", "monthly_count", "payments", "your_rules", "remembered_payees",
    "number_ends", "financial_year", "limit",
})
_SHARES = frozenset({"kept_rate"})  # 0 to 1


@dataclass(frozen=True)
class Figure:
    text: str
    value: float  # without its sign, with lakh, crore and k worked in
    percent: bool = False
    decimals: int = 0
    scale: float = 1
    hedged: bool = False  # written after "about", "roughly"
    start: int = 0

    def matches(self, amount: float) -> bool:
        amount = abs(amount)
        off = abs(amount - self.value)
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
    for pattern in _NOT_MONEY:
        text = pattern.sub(lambda m: " " * len(m.group()), text)
    return text


def _figure(text: str, match: re.Match, *, percent: bool = False) -> Figure:
    groups = match.groupdict()
    scale = groups.get("scale") or groups.get("k")
    multiplier = _SCALE[scale.lower()] if scale else 1
    number = groups["n"].replace(",", "")
    start = match.start()
    shown = match.group().strip()
    return Figure(
        text=shown, value=float(number) * multiplier, percent=percent,
        decimals=len(number.partition(".")[2]), scale=multiplier,
        hedged=bool(_ABOUT.search(text[:start].rstrip(" -+\u2212"))), start=start,
    )


def figures(text: str) -> list[Figure]:
    """The amounts and percentages in `text`, in the order written."""
    text = _blank(text)
    found: list[Figure] = []
    taken: list[tuple[int, int]] = []

    def free(match: re.Match) -> bool:
        start, end = match.span("n")
        return all(end <= s or start >= e for s, e in taken)

    def take(match: re.Match, **kind) -> None:
        taken.append(match.span("n"))
        found.append(_figure(text, match, **kind))

    for match in _PERCENT.finditer(text):
        if match["n"] == "100":  # "all of it", not a figure from anywhere
            taken.append(match.span("n"))
        else:
            take(match, percent=True)
    for pattern in _MONEY:
        for match in pattern.finditer(text):
            if free(match):
                take(match)
    for match in _AFTER_A_WORD.finditer(text):
        value = float(match["n"])
        year = 1990 <= value <= 2100 and "." not in match["n"]
        if free(match) and value >= 100 and not year:
            taken.append(match.span("n"))
            found.append(Figure(text=match["n"], value=value, decimals=len(match["n"].partition(".")[2]),
                                start=match.start("n")))
    return sorted(found, key=lambda f: f.start)


def numbers(text: str) -> list[Figure]:
    """Every number in `text` that is not part of a date, however it is written."""
    text = _blank(text)
    return [_figure(text, match) for match in _ANY.finditer(text)]


def held(results: Iterable) -> tuple[set[float], set[float]]:
    """(amounts, percentages) in tool results: their numbers, and the figures written in
    their text (a note, a reason)."""
    amounts: set[float] = set()
    percents: set[float] = set()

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
            elif key not in _COUNTS:
                amounts.add(abs(float(value)))
        elif isinstance(value, str):
            for figure in figures(value):
                (percents if figure.percent else amounts).add(figure.value)

    for result in results:
        walk(result)
    return amounts, percents


def unsupported(text: str, results: Iterable) -> list[Figure]:
    amounts, percents = held(results)
    return [f for f in figures(text) if not any(f.matches(v) for v in (percents if f.percent else amounts))]


def unsupported_figures(text: str, results: Iterable) -> list[str]:
    """Every amount and percentage in `text` that is in no tool result of the turn, as
    written."""
    return [f.text for f in unsupported(text, results)]
