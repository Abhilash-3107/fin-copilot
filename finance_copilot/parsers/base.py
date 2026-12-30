"""StatementParser ABC: parse PDF to transactions, optional detect() for registry selection."""
from __future__ import annotations

import re
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import date

from finance_copilot.models.transaction import Transaction
from finance_copilot.parsers.bank_identity import header_above_table
from finance_copilot.parsers.layout import find_header, group_lines, page_words
from finance_copilot.parsers.period import parse_printed_period

# "Account No. 1234567890", "A/c Number: XXXX-1234", "Account #: 9876543210" -
# tolerant of masked digits so partial numbers still distinguish accounts, but
# at least one real digit so a fully-redacted header yields None.
_ACCOUNT_REF_RE = re.compile(
    r"(?:account|a/c)\s*(?:no\.?|number|#)?\s*[:\-]?\s*(?=[0-9xX*\-]*[0-9])([0-9xX*][0-9xX*\-]{5,19})"
)


# How many pages a statement may open with before its payments.
_MAX_COVER_PAGES = 5


def account_ref_in_text(text: str) -> str | None:
    """The account number a header says, from its text; None when there is none.
    PDFs and spreadsheets read their header with this one rule."""
    match = _ACCOUNT_REF_RE.search(text.lower())
    return match.group(1).upper() if match else None


def upright(page):
    """The page without text printed at an angle: a watermark's letters otherwise
    land inside the cells they cross ("Debit" reads "E H TDebit N"). A page whose
    text is mostly turned is a page printed sideways, and is kept whole."""
    def turned(obj: dict) -> bool:
        matrix = obj.get("matrix")
        return obj.get("object_type") == "char" and matrix is not None and (
            abs(matrix[1]) > 0.01 * abs(matrix[0]) or matrix[0] <= 0
        )

    count = sum(1 for char in page.chars if turned(char))
    if not count or count * 2 > len(page.chars):
        return page
    return page.filter(lambda obj: not turned(obj))


@dataclass
class Head:
    """What a statement says about itself."""

    text: str  # the header of the page the payments start on, then those payments
    cover: str = ""  # the pages before it: an advertisement, a summary


def head_text(pdf_path: str, password: str | None) -> Head:
    """Read a statement's head from the page its payment table starts on, which is
    not always page one. The cover is kept apart because an advertisement may name
    other banks and other dates. Page one when no page has a payment table; empty
    when the file cannot be read."""
    # Here and not at the top: the generic parser is itself a StatementParser.
    from finance_copilot.parsers.generic import heading_columns

    try:
        import pdfplumber

        with pdfplumber.open(pdf_path, password=password) as pdf:
            texts: list[str] = []
            for original in pdf.pages[:_MAX_COVER_PAGES + 1]:
                page = upright(original)
                texts.append(page.extract_text() or "")
                lines = group_lines(page_words(page))
                found = find_header(lines, heading_columns)
                if found is None:
                    continue
                if len(texts) == 1 and header_above_table(texts[0]) is not None:
                    return Head(texts[0])
                # A heading printed over two lines, or on a later page: say where the
                # header ends in the words header_above_table looks for.
                above = "\n".join(line.text for line in lines[:found[0].first])
                below = "\n".join(line.text for line in lines[found[0].last + 1:])
                return Head(f"{above}\nDate Description Amount Balance\n{below}", "\n".join(texts[:-1]))
            return Head(texts[0])
    except Exception:
        return Head("")


class StatementParser(ABC):
    version: str = "0.0.0"
    bank_name: str = ""
    # What the person should know about the last file read, said with the upload.
    notices: tuple[str, ...] = ()

    @abstractmethod
    def parse(self, pdf_path: str, password: str | None = None) -> list[Transaction]:
        """Extract transactions from a bank statement PDF."""
        ...

    def detect(self, pdf_path: str, password: str | None = None) -> bool:
        """Return True if this parser can handle the given PDF."""
        return False

    def extract_account_ref(self, pdf_path: str, password: str | None = None) -> str | None:
        """Best-effort account number from the statement header; None when not found.

        Balance continuity is only meaningful within one account, so this is
        what lets two banks (or two accounts at one bank) coexist without
        cross-account warnings. Never raises: an unreadable header degrades to
        None, which the continuity check treats as "unknown account".
        """
        head = head_text(pdf_path, password)
        header = header_above_table(head.text)
        if header is None:
            return account_ref_in_text(head.text)
        # A payment's text can name somebody else's account ("TO A/C 12345678"), so
        # the payments are only looked at when neither the header nor a cover says.
        return next(
            (ref for text in (header, head.cover, head.text) if (ref := account_ref_in_text(text))), None
        )

    def extract_period(
        self, pdf_path: str, password: str | None = None
    ) -> tuple[date, date] | None:
        """The period the statement says it covers, from its header; None when
        it does not say or the header cannot be read. Never raises.

        The statement's own claim, not the dates of its first and last payment:
        a statement for 1 to 31 October can end with a payment on the 28th.
        """
        return parse_printed_period(head_text(pdf_path, password).text)
