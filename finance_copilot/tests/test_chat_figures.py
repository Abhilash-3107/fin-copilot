"""Every amount and percentage in an answer must be in a tool result of the turn."""
from __future__ import annotations

import pytest

from finance_copilot.chat.figures import unsupported_figures

RESULTS = [
    {
        "facts": {"currency": "INR", "count": 12, "total_in": 0.0, "total_out": 8450.0,
                  "period": {"from": "2026-03-01", "to": "2026-03-31"}},
        "rows": [
            {"payee": "Harbour Estates", "amount": 24000.0, "note": "rent, deposit Rs 1,500 held"},
            {"payee": "Acme", "amount": 123456.0},
            {"payee": "Tamarind Table", "amount": 1249.5},
            {"payee": "Big", "amount": 15000000.0},
        ],
        "more": 7,
    },
    {"facts": {"kept_rate": 0.375, "change": {"kept": -500.0}}},
]


@pytest.mark.parametrize("text", [
    "You spent ₹8,450 on food in March.",
    "You spent ₹ 8450 on food.",
    "You spent Rs 8450.",
    "You spent Rs. 8,450.00",
    "You spent INR 8,450",
    "That is 8,450 INR.",
    "That is 8450 rupees.",
    "That is ₹8,450/-",
    "Total: **₹8,450**",
    "You spent 8,450 on food.",
    "You spent a total of 8450.",
    "Your rent was ₹24,000.",
    "₹1,23,456 came in from Acme.",   # Indian grouping
    "₹123,456 came in from Acme.",    # western grouping
    "₹1.23 lakh came in.",
    "₹1.2 lakhs came in.",
    "1.2 lakh came in.",
    "₹1.5 crore",
    "₹1,50,00,000",
    "₹15 million",
    "₹24k on rent",
    "24k on rent",
    "₹8.5k on food",
    "₹1,250 at Tamarind Table",       # rounded to the rupee
    "₹1,249 at Tamarind Table",       # or cut to it
    "₹1,249.50",
    "about ₹8,500 on food",
    "roughly ₹24,000",
    "You are down ₹500.",
    "You are at -₹500.",
    "You are at ₹-500.",
    "Change: −500.00",
    "You kept 37.5% of it.",
    "You kept about 38 percent.",
    "You kept 38%.",
    "The note mentions Rs 1,500.",
    "Nothing came in: ₹0.",
])
def test_figures_that_are_in_the_results(text):
    assert unsupported_figures(text, RESULTS) == []


@pytest.mark.parametrize("text", [
    "There were 12 payments.",
    "You paid 3 times in 2026.",
    "On 3 March 2026 and 2026-03-31 and 12/03/2026 and 12.03.2026.",
    "March 2026, April 12, FY 2026-27, at 10:45.",
    "Account ending 0001, or XXXXXXXX0001.",
    "Transaction fx_202603_001 has 1,234 entries.",
    "You spent 12 days there.",
    "In total 3 accounts and 120 payments.",
    "The balance of 2 accounts.",
    "I found no flight payments.",
    "All of it, 100% of the payments.",
])
def test_dates_years_and_counts_are_not_amounts(text):
    assert unsupported_figures(text, []) == []


@pytest.mark.parametrize("text, found", [
    ("You spent ₹8,451.", "₹8,451"),
    ("You spent ₹8,400.", "₹8,400"),
    ("You spent Rs 9,100 on food.", "Rs 9,100"),
    ("You spent 9,100 on food.", "9,100"),
    ("You spent 9100 on food.", "9100"),
    ("Your total is 9100.", "9100"),
    ("That is 9100 rupees.", "9100 rupees"),
    ("₹12 in fees", "₹12"),                      # 12 is a count in the results
    ("₹7 more", "₹7"),
    ("₹2 lakh came in.", "₹2 lakh"),
    ("₹1 lakh came in.", "₹1 lakh"),             # too far from 1,23,456 to be a rounding
    ("₹20k on rent", "₹20k"),
    ("₹8,450.50", "₹8,450.50"),
    ("about ₹9,500", "₹9,500"),
    ("You kept 12%.", "12%"),                    # 12 is a count, not a share
    ("You kept 40 percent.", "40 percent"),
    ("You saved $500,000.", "500,000"),
    ("You spent ₹2,026.", "₹2,026"),
])
def test_figures_that_are_not(text, found):
    assert unsupported_figures(text, RESULTS) == [found]


def test_every_unsupported_figure_is_listed_once_each():
    assert unsupported_figures("₹1 and ₹8,450 and ₹2 and 5%", RESULTS) == ["₹1", "₹2", "5%"]


def test_nothing_to_check_against():
    assert unsupported_figures("You spent ₹0.", []) == ["₹0"]


LEDGER = [{"facts": {"count": 32, "total_out": 3196.0, "kept_rate": 0.482},
           "rows": [{"amount": 177979.0}, {"amount": 15000000.0}, {"amount": 254.0}, {"amount": 8054.0}],
           "more": 0}]


@pytest.mark.parametrize("text", [
    "From 1 to 31 March 2026, and 1-31 March, and 1\u201331 March.",
    "01/03/2026 - 31/03/2026; 2026-03-01 to 2026-03-31; Mar 1 - Mar 31, 2026.",
    "32 payments, 4 rides, 1204 rows",
    "UPI ref 600000000031, paid on 3 April.", "UPI/UBER/600000000031/Trip", "Ref no. 6000-0000-0031",
    "You have 1,234 uncategorised transactions.", "1,234 UPI payments matched.",
    "Payments on 12,16,19 April.", "At 10.45 am.", "a 24/7 stall, open 365 days, 2x more",
    "| Payee | Payments | Total |\n| A | 32 | 3,196 |",
    "| Month | Payments |\n|---|---|\n| March | **14** |",
    "Payments: 14", "Account ending: 0001",
    "\u20b91.78 lakh", "1.78L", "\u20b91.8L", "\u20b9177,979", "\u20b90.0178 crore", "\u20b93 196", "Rs3196",
    "INR3,196", "3196 Rs.", "\u20b93,196/32", "-\u20b93,196, (\u20b93,196), \u20b9 -3,196",
    "just over \u20b93,000, over \u20b98,000, more than \u20b93,100", "under \u20b93,200", "\u20b98,000+",
    "You kept 48.2%, or 48%",
])
def test_nothing_to_report(text):
    assert unsupported_figures(text, LEDGER) == []


@pytest.mark.parametrize("text", ["There were 1,234 of them.", "Total: 121", "Total payments: 121"])
def test_a_count_in_a_result_may_be_written_as_one(text):
    number = 1234 if "1,234" in text else 121
    assert unsupported_figures(text, [{"facts": {"count": number}}]) == []


def test_what_the_person_wrote_is_not_the_models_figure():
    asked = {"asked": "Did I spend 5,000 rupees at Kite? Or 6k?"}
    assert unsupported_figures("You asked about 5,000 rupees and 6k.", [*LEDGER, asked]) == []


@pytest.mark.parametrize("text, found", [
    ("\u20b93,916", "\u20b93,916"), ("Total | 3916", "3916"), ("Amount: 300", "300"),
    ("| Date | Amount (\u20b9) |\n|---|---|\n| 3 Apr | 300 |", "300"),
    ("| Groceries | 5100 |", "5100"), ("Groceries: 5100", "5100"),
    ("1.98L", "1.98L"), ("1.7 cr", "1.7 cr"), ("2.5 lakh", "2.5 lakh"),
    ("You spent 45 on tea.", "45"), ("\u20b932", "\u20b932"), ("You spent 2026 rupees", "2026 rupees"),
    ("Your 3,500 went on food", "3,500"), ("about \u20b93,300", "\u20b93,300"), ("-\u20b9500", "\u20b9500"),
    ("\u20b9254 crore", "\u20b9254 crore"), ("over \u20b92,000", "\u20b92,000"), ("GST at 18%", "18%"),
])
def test_something_to_report(text, found):
    assert unsupported_figures(text, LEDGER) == [found]
