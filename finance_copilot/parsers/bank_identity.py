"""Work out which bank issued a statement from its first-page text.

The statement header's IFSC code is the most reliable signal: it names the
account's own branch, and every bank prints it. Bank names in free text are a
weaker signal, because transaction descriptions also name the *counterparty's*
bank ("UPI/ASHA EXAMPLE/HDFC/..." on a Kotak statement). So names are only
searched in the header, the text above the first transaction-table heading.
"""
from __future__ import annotations

import re

# IFSC bank prefix -> canonical bank key (the prefix is the first 4 letters).
_IFSC_PREFIXES: dict[str, str] = {
    "HDFC": "hdfc",
    "ICIC": "icici",
    "SBIN": "sbi",
    "UTIB": "axis",
    "KKBK": "kotak",
    "YESB": "yes bank",
    "IDFB": "idfc",
    "INDB": "indusind",
    "PUNB": "punjab national",
    "CNRB": "canara",
    "UBIN": "union bank",
    "BARB": "bank of baroda",
    "FDRL": "federal",
    "RATN": "rbl",
    "AUBL": "au small finance",
}

# Free-text names -> canonical bank key. Matched on word boundaries so "sbi"
# does not fire inside "SBIN" or a merchant name.
_BANK_NAMES: dict[str, str] = {
    "hdfc": "hdfc",
    "icici": "icici",
    "sbi": "sbi",
    "state bank": "sbi",
    "axis": "axis",
    "kotak": "kotak",
    "yes bank": "yes bank",
    "idfc": "idfc",
    "indusind": "indusind",
    "punjab national": "punjab national",
    "canara": "canara",
    "union bank": "union bank",
    "bank of baroda": "bank of baroda",
    "federal": "federal",
    "rbl": "rbl",
    "au small finance": "au small finance",
}
_NAME_RE = re.compile(
    r"\b(" + "|".join(re.escape(n) for n in sorted(_BANK_NAMES, key=len, reverse=True)) + r")\b",
    re.IGNORECASE,
)

# "IFSC Code KKBK0001234", "IFSC: HDFC0000123". The 5th character of an IFSC
# is always 0. Requiring the label keeps counterparty bank codes in UPI
# descriptions ("/KKBK/") from matching.
_IFSC_RE = re.compile(r"\bIFSC(?:\s*code)?\s*[:\-.]?\s*([A-Z]{4})0[A-Z0-9]{6}\b", re.IGNORECASE)

# The line where the transaction table starts; everything above is header.
_TABLE_HEADING_RE = re.compile(
    r"^.*\b(?:date)\b.*\b(?:description|particulars|narration|details)\b.*$",
    re.IGNORECASE | re.MULTILINE,
)


def header_above_table(page_text: str) -> str | None:
    """The text above the transaction table, or None when no table heading is found
    (then the header cannot be told from the payments)."""
    heading = _TABLE_HEADING_RE.search(page_text)
    return page_text[: heading.start()] if heading else None


def statement_header(page_text: str) -> str:
    """The text above the transaction table: who the account is, and for when.
    The whole text when no table heading is found."""
    header = header_above_table(page_text)
    return page_text if header is None else header


def identify_bank(page_text: str) -> str | None:
    """Return the canonical bank key ("kotak", "hdfc", ...) or None if unknown."""
    for match in _IFSC_RE.finditer(page_text):
        bank = _IFSC_PREFIXES.get(match.group(1).upper())
        if bank:
            return bank

    header = statement_header(page_text)
    match = _NAME_RE.search(header)
    return _BANK_NAMES[match.group(1).lower()] if match else None


def most_named_bank(text: str) -> str | None:
    """The bank a statement's cover names most often: a last resort, for a statement
    whose own header has the bank's name only as a picture. None when two tie."""
    counts: dict[str, int] = {}
    for match in _NAME_RE.finditer(text):
        bank = _BANK_NAMES[match.group(1).lower()]
        counts[bank] = counts.get(bank, 0) + 1
    ranked = sorted(counts.values(), reverse=True)
    if not ranked or (len(ranked) > 1 and ranked[0] == ranked[1]):
        return None
    return max(counts, key=lambda bank: counts[bank])


# Canonical bank key -> how the bank is written in the interface. Keys that are
# not here (a bank no parser knows, or text a user typed) are shown as they are,
# title-cased when they came in lower case.
_DISPLAY_NAMES: dict[str, str] = {
    "kotak": "Kotak",
    "hdfc": "HDFC",
    "icici": "ICICI",
    "sbi": "SBI",
    "axis": "Axis",
    "yes bank": "Yes Bank",
    "idfc": "IDFC FIRST",
    "indusind": "IndusInd",
    "punjab national": "Punjab National",
    "canara": "Canara",
    "union bank": "Union Bank",
    "bank of baroda": "Bank of Baroda",
    "federal": "Federal",
    "rbl": "RBL",
    "au small finance": "AU Small Finance",
    # The generic parser's name when it could not tell which bank it was.
    "generic": "Bank",
}


# Every bank key a parser can report (without the generic parser's " (auto)"
# marker). A stored bank_name outside this set is text somebody typed. Migration
# 041 holds the same list in SQL; a test keeps the two equal.
CANONICAL_BANKS: frozenset[str] = frozenset(_DISPLAY_NAMES)


def bank_display_name(bank_key: str) -> str:
    """The bank as the interface writes it ("Kotak", "HDFC"), from its key.
    An empty key reads "Bank"."""
    key = bank_key.strip()
    return _DISPLAY_NAMES.get(key.lower()) or key.title() or _DISPLAY_NAMES["generic"]
