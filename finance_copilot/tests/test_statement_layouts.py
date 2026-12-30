"""Statements in the styles Indian banks print, read from real PDFs end to end.

Every file in fixtures/layouts holds the same payments (scripts/make_layout_statements.py),
so each must come out the same whatever is ruled, wrapped, centred or printed first."""
from __future__ import annotations

import importlib.util
from datetime import date
from pathlib import Path
from unittest.mock import patch

import pytest

from finance_copilot.parsers.base import Head
from finance_copilot.parsers.generic import (
    GenericStatementParser,
    extract_transactions,
    heading_columns,
    parse_date_either_way,
)
from finance_copilot.parsers.layout import Word, find_header, group_lines, read_rows
from finance_copilot.parsers.registry import detect_parser, why_unreadable

LAYOUTS = Path(__file__).parent / "fixtures" / "layouts"

# What the generator draws (it needs reportlab to import, which the app does not have).
PAYMENTS = [
    (1, "UPI/SWIGGY/ORDER/400112233/UPI", 412.00, "debit"),
    (1, "UPI/BMRCL METRO/RECHARGE/ 400112234/EXAMPLE BANK", 200.00, "debit"),
    (3, "NEFT/ACME LABS PVT LTD/ SALARY OCT/N276543210/ EXAMPLE BANK", 85000.00, "credit"),
    (4, "UPI/ZEPTO/ORDER/400112235/UPI", 643.50, "debit"),
    (5, "ACH/SIP/EXAMPLE MUTUAL FUND", 5000.00, "debit"),
    (6, "UPI/RAHUL MEHTA/400112236/ DINNER SHARE", 750.00, "credit"),
    (7, "POS/EXAMPLE BOOKSTORE BANGALORE", 899.00, "debit"),
    (9, "UPI/ELECTRICITY BOARD/BILL/ 400112237/OCTOBER/ EXAMPLE BANK", 1840.25, "debit"),
    (12, "RENT/OCTOBER", 122000.00, "debit"),
    (15, "NEFT/ORBIT CONSULTING LLP/ FEES OCT", 42000.00, "credit"),
    (21, "UPI/HELIX TRADERS/800112234/ INVOICE", 7000.00, "credit"),
    (30, "INT.PD:01-07-2026 TO 30-09-2026", 187.00, "credit"),
]

BANKS = {
    "icici_monthly": ("icici (auto)", "000401112788"),
    "icici_netbanking": ("icici (auto)", "000401112788"),
    "hdfc": ("hdfc (auto)", "50100012345678"),
    "sbi": ("sbi (auto)", "00000030123455566"),
    "axis": ("axis (auto)", "917010012341234"),
    "pnb": ("punjab national (auto)", "0123000100456789"),
    "indusind": ("indusind (auto)", "100012345678"),
    "canara": ("canara (auto)", "110012345678"),
    "bob_marked_amount": ("bank of baroda (auto)", "09870100012345"),
    "quiet_month": ("icici (auto)", "000401112788"),
}


def _read(name: str):
    path = str(LAYOUTS / f"{name}.pdf")
    parser = detect_parser(path)
    assert parser is not None, why_unreadable(path)
    return parser, path, parser.parse(path)


def test_every_layout_file_is_covered():
    assert {p.stem for p in LAYOUTS.glob("*.pdf")} == set(BANKS)


@pytest.mark.parametrize("name", BANKS)
def test_a_bank_style_gives_every_payment(name):
    parser, path, got = _read(name)
    want = PAYMENTS[:1] if name == "quiet_month" else PAYMENTS

    assert [(t.txn_date, t.raw_description, t.amount, t.debit_credit) for t in got] == [
        (date(2026, 10, day), text, amount, way) for day, text, amount, way in want
    ]
    assert (parser.bank_name, parser.extract_account_ref(path)) == BANKS[name]
    assert parser.extract_period(path) == (date(2026, 10, 1), date(2026, 10, 31))


def test_an_overdrawn_balance_is_below_zero():
    for name in ("icici_monthly", "pnb", "bob_marked_amount"):
        _, _, got = _read(name)
        assert got[8].running_balance == -20244.75


def test_an_account_named_on_the_cover_comes_before_one_in_a_payment():
    head = Head("ASHA\nDate Description Amount Balance\n01/10/2026 TO A/C 99998888777 5.00 1.00",
                "Your savings account 000401112788")
    with patch("finance_copilot.parsers.base.head_text", return_value=head):
        assert GenericStatementParser().extract_account_ref("x.pdf") == "000401112788"


# --- the reader by position, on plain words ---------------------------------


def _words(lines: list[tuple[float, list[tuple[float, str]]]]) -> list[Word]:
    """Lines of (top, [(x, text)]) as words, four points a character."""
    words = []
    for top, cells in lines:
        for x, text in cells:
            for part in text.split(" "):
                words.append(Word(part, x, x + 4 * len(part), top, top + 8))
                x += 4 * len(part) + 3
    return words


HEAD = [(40, "Date"), (120, "Narration"), (300, "Debit"), (380, "Credit"), (460, "Balance")]


def _rows(*pages):
    tables = read_rows([_words(p) for p in pages], heading_columns, lambda t: parse_date_either_way(t) is not None)
    return extract_transactions([[list(r) for r in t] for t in tables])


def test_a_sentence_with_the_words_of_a_heading_is_not_one():
    lines = group_lines(_words([(10, [(40, "Offer date and details of the amount and balance of each account")])]))
    assert find_header(lines, heading_columns) is None


def test_the_first_payment_is_not_taken_into_the_heading():
    head = [(40, "Date"), (120, "Type"), (200, "Narration"), (380, "Amount"), (460, "Balance")]
    lines = group_lines(_words([(10, head), (22, [(40, "01/10/2026"), (120, "Debit"), (200, "TEA"),
                                                  (380, "10.00"), (460, "90.00")])]))
    found = find_header(lines, heading_columns)
    assert found is not None and (found[0].first, found[0].last) == (0, 0)


def test_page_footers_and_totals_stay_out_of_the_text():
    got = _rows([
        (10, HEAD),
        (30, [(40, "01/10/2026"), (120, "TEA"), (300, "10.00"), (460, "90.00")]),
        (50, [(40, "02/10/2026"), (120, "BUS"), (300, "20.00"), (460, "70.00")]),
        (70, [(40, "03/10/2026"), (120, "PAY"), (380, "50.00"), (460, "120.00")]),
        (82, [(120, "FROM ACME")]),
        (94, [(120, "Total"), (300, "30.00"), (380, "50.00")]),
        (106, [(120, "Page 1 of 1")]),
    ])
    assert [t.raw_description for t in got.transactions] == ["TEA", "BUS", "PAY FROM ACME"]
    assert got.is_confident


def test_a_reading_with_a_payment_missing_is_not_confirmed_by_its_balances():
    table = [
        ["Date", "Narration", "Debit", "Credit", "Balance"],
        ["01/10/2026", "A", "10.00", "", "90.00"],
        ["03/10/2026", "C", "5.00", "", "65.00"],  # 20.00 out on the 2nd is not here
        ["04/10/2026", "D", "5.00", "", "60.00"],
    ]
    assert not extract_transactions([table]).is_confident


def test_a_quiet_month_needs_its_opening_balance_to_be_trusted():
    row = ["05/10/2026", "INTEREST", "", "10.00", "110.00"]
    head = ["Date", "Narration", "Debit", "Credit", "Balance"]
    assert extract_transactions([[head, ["", "B/F", "", "", "100.00"], row]]).is_confident
    assert not extract_transactions([[head, ["", "B/F", "", "", "900.00"], row]]).is_confident
    assert not extract_transactions([[head, row]]).is_confident


# --- why a file is refused ---------------------------------------------------


@pytest.mark.skipif(importlib.util.find_spec("pypdfium2") is None, reason="needs pypdfium2 to make a blank PDF")
def test_a_pdf_with_no_text_is_called_a_scan(tmp_path):
    import pypdfium2

    path = tmp_path / "scan.pdf"
    pdf = pypdfium2.PdfDocument.new()
    pdf.new_page(595, 842)
    pdf.save(str(path))
    assert detect_parser(str(path)) is None
    assert "scan or a photo" in why_unreadable(str(path))


def test_a_file_that_is_no_pdf_says_so(tmp_path):
    path = tmp_path / "broken.pdf"
    path.write_bytes(b"%PDF-1.4 nothing")
    assert "could not be opened" in why_unreadable(str(path))
