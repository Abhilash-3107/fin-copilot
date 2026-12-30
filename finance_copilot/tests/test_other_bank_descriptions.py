"""UPI lines in the orders banks other than Kotak print them (made-up people and numbers)."""
from __future__ import annotations

import pytest

from finance_copilot.config import settings
from finance_copilot.parsers.description import is_known_shape, parse_description
from finance_copilot.pipeline.counterparty import normalize_identity

LINES = [
    # ICICI: the whole name, then the cut one, the VPA, note, bank, reference and an id.
    ("RAHUL KUMAR MEHTA UPI/RAHUL KUMA/rahul.m-9@okexample/dinner share/HDFC BANK/400112233445/ICI0a1b2c3d4e 5f",
     ("RAHUL KUMAR MEHTA", "rahul.m-9@okexample", "400112233445", "dinner share")),
    ("EXAMPLE FOODS LTD UPI/EXAMPLE FO/example@icici/UPI/AXIS BANK/400112233446/ICI99",
     ("EXAMPLE FOODS LTD", "example@icici", "400112233446", None)),
    # The words in front are not this payee's name, or there are none: the cut one is used.
    ("MOBILE BANKING UPI/ASHA EXAMP/asha@ybl/rent/oct/YES BANK L/400112233447/ICI1",
     ("ASHA EXAMP", "asha@ybl", "400112233447", "rent/oct")),
    ("UPI/ASHA EXAMP/asha@ybl/rent/YES BANK L/400112233447/ICI1", ("ASHA EXAMP", "asha@ybl", "400112233447", "rent")),
    # SBI and Axis: a flag and the reference come before the name.
    ("TO TRANSFER-UPI/DR/400112233448/EXAMPLE STORE/YESB/store@ybl/tea",
     ("EXAMPLE STORE", "store@ybl", "400112233448", "tea")),
    ("UPI/P2M/400112233449/EXAMPLE STORE/groceries/HDFC", ("EXAMPLE STORE", None, "400112233449", "groceries")),
    # HDFC: dashes.
    ("UPI-A-ONE STORES-paytm-12@ptybl-YESB0PTMUPI-400112233450-TEA",
     ("A-ONE STORES", "paytm-12@ptybl", "400112233450", "TEA")),
]


@pytest.mark.parametrize(("raw", "want"), LINES)
def test_every_order_gives_the_payee(raw, want):
    parsed = parse_description(raw, settings.upi_noise_keywords)
    assert (parsed.counterparty, parsed.vpa, parsed.ref, parsed.note) == want
    assert is_known_shape(parsed)
    assert normalize_identity(raw) == want[0].upper()


@pytest.mark.parametrize("raw", [
    "NEFT-HDFCN52026100112345678-ACME LABS PVT LTD-SALARY OCT",
    "ACH/SIP/EXAMPLE MUTUAL FUND",
    "INT.PD:01-07-2026 TO 30-09-2026",
])
def test_other_rails_stay_verbatim(raw):
    assert parse_description(raw).rail == "other"


def test_a_payee_called_dr_is_still_a_payee():
    assert parse_description("UPI/DR AGARWAL/400112233451/UPI").counterparty == "DR AGARWAL"
