"""Seed a self-contained demo ledger with realistic synthetic data.

All data is entirely fictional - no real bank accounts, people, or transactions.

The generator is anchored to today's date and produces twelve full months of
history plus the current partial month, so the demo always looks current:

- Recurring commitments (rent, EMI, SIPs, subscriptions) repeat monthly with
  stable amounts and UPI counterparties, so the Money Map recurring panel,
  learned rules, and the counterparty prior all light up.
- The nine months before the latest four give Money Map a year to read: eating
  out climbs, one month has a large one-off purchase, and the commitments repeat.
  The latest four hold the stories below.
- History months are fully annotated with a realistic mix of pipeline sources
  and confidences; the current month carries a small low-confidence review
  backlog plus a batch of unannotated transactions for a live auto-annotate.
- The latest complete month has something in each line of "since last month": a price
  change, a new repeating charge, a double payment and a bank fee. The current financial
  year holds a health insurance premium, a donation and a tax payment.
- A second account, an SBI savings account, holds a life insurance premium, a
  recurring deposit, one month of interest and the credit side of the monthly
  Rs 10,000 move from Kotak. Its credits are seeded unsorted: the real pairing
  (pipeline/pairing.py) pairs them with Kotak's debits when the ledger is seeded,
  so the sample shows a transfer between two named accounts.
- Story arcs exercise the insights netting machinery: a trip expense group
  whose friends paid their shares back (group split offsets), a linked
  merchant refund (transaction_links offset), an unlinked refund matched by
  counterparty, and a monthly self-transfer excluded from the cash verdict.

By default this seeds data/demo.db (never the real ledger). Serve it with:

    uv run python scripts/seed_demo_data.py
    DB_PATH=data/demo.db PORT=8080 uv run python -m finance_copilot

Other usage:

    uv run python scripts/seed_demo_data.py --wipe          # remove demo rows
    uv run python scripts/seed_demo_data.py --db path.db    # custom target
    uv run python scripts/seed_demo_data.py --today 2026-11-15  # pin the anchor date
"""
from __future__ import annotations

import argparse
import calendar
import hashlib
import json
import random
import sqlite3
from datetime import date
from pathlib import Path

from finance_copilot.changes.store import clear as clear_changes
from finance_copilot.clock import today as app_today
from finance_copilot.config import settings
from finance_copilot.db.connection import get_migrated_db
from finance_copilot.db.queries.accounts import (
    delete_empty_accounts,
    resolve_account,
    set_account_name,
)
from finance_copilot.db.queries.categories import resolve_category_ids
from finance_copilot.db.queries.common import dump_string_list, parse_string_list
from finance_copilot.db.queries.months import clear_month_state, closed_months
from finance_copilot.db.queries.transfers import release_transfers
from finance_copilot.parsers.upi import parse_upi_description
from finance_copilot.pipeline.counterparty import canonical_keys, normalize_identity
from finance_copilot.pipeline.pairing import pair_transfers_locked

DEFAULT_DB = str(Path(__file__).parent.parent / "data" / "demo.db")

OPENING_BALANCE = 152480.75
SBI_OPENING_BALANCE = 48200.0

# (id, name, upi, relationship)
PEOPLE = [
    ("demo_p01", "Priya Sharma", "priya.sharma92@okicici", "friend"),
    ("demo_p02", "Rahul Mehta", "rahul.mehta@ybl", "friend"),
    ("demo_p03", "Neha Gupta", "neha.gupta@paytm", "friend"),
    ("demo_p04", "Amit Kumar", "amit.landlord@oksbi", "landlord"),
]

# The two accounts of the sample ledger: (bank key, fictional masked number, the
# name the sample gives it, opening balance). Ids and statements follow from the key.
DEMO_ACCOUNTS = {
    "kotak": ("kotak", "XXXXXXXX8074", "Kotak savings", OPENING_BALANCE),
    "sbi": ("sbi", "XXXXXXXX3521", "SBI savings", SBI_OPENING_BALANCE),
}
DEMO_BANK = "kotak"

# (pattern, category, subcategory, merchant): matches the BMRCL metro top-up in
# the unannotated batch.
DEMO_RULE = ("bmrcl", "Transport", "Public Transport", "Namma Metro")


def _month_add(anchor: date, offset: int) -> tuple[int, int]:
    idx = anchor.year * 12 + (anchor.month - 1) + offset
    return idx // 12, idx % 12 + 1


def _clamp_date(year: int, month: int, day: int) -> str:
    last = calendar.monthrange(year, month)[1]
    return date(year, month, min(day, last)).isoformat()


class Ledger:
    """Accumulates transactions/annotations and assigns stable per-month ids."""

    def __init__(self, today: date):
        self.today = today
        self.txns: list[dict] = []       # raw rows, running balance filled later
        self.groups: list[dict] = []
        self.links: list[tuple[str, str, str, str]] = []  # (a, b, type, note)
        self._seq: dict[str, int] = {}

    def add(
        self,
        year: int,
        month: int,
        day: int,
        amount: float,
        dc: str,
        desc: str,
        note: str = "",
        ann: tuple | None = None,
        account: str = "kotak",
    ) -> str | None:
        """Add one transaction; returns its id, or None if the date is in the
        future (current-month items that have not happened yet are dropped)."""
        txn_date = _clamp_date(year, month, day)
        if txn_date > self.today.isoformat():
            return None
        ym = f"{year}-{month:02d}"
        # The Kotak ids and statements are what the sample has always had; the
        # SBI account's carry its name, with a sequence of their own.
        tag = "" if account == "kotak" else f"{account}_"
        seq_key = f"{tag}{ym}"
        self._seq[seq_key] = self._seq.get(seq_key, 0) + 1
        txn_id = f"demo_{tag}{year}{month:02d}_{self._seq[seq_key]:03d}"
        self.txns.append({
            "id": txn_id,
            "account": account,
            "statement_id": f"demo_stmt_{tag}{year}_{month:02d}",
            "month": ym,
            "date": txn_date,
            "amount": round(amount, 2),
            "dc": dc,
            "desc": _with_ref(desc, note, txn_id),
            # (merchant, category, subcategory, tags, source, confidence)
            "ann": ann,
        })
        return txn_id


def _with_ref(desc: str, note: str, txn_id: str) -> str:
    """Write a demo UPI line the way the bank prints one: UPI/<payee>/<ref>/<note>.
    Other rails are used as given."""
    parts = desc.split("/")
    if parts[0] != "UPI":
        return desc
    ref = str(500000000000 + int(hashlib.sha1(txn_id.encode()).hexdigest()[:8], 16) % 99999999999)
    note_parts = [p for p in [*parts[2:], note] if p]
    return "/".join([parts[0], parts[1], ref, *note_parts]) if note_parts else f"UPI/{parts[1]}/{ref}/UPI"


def _fixed_monthly(
    led: Ledger, year: int, month: int, rng: random.Random, first_month: bool, netflix: int = 649,
) -> None:
    """Commitments that repeat every month with stable amounts and dates. `netflix` is its
    price that month."""
    # Salary and rent land on the 1st; salary is inserted first so the balance
    # never dips at the top of the month.
    led.add(year, month, 1, 125000, "credit",
            "NEFT/SAL CREDIT/TECHWAVE SOLUTIONS PVT LTD",
            f"Salary {calendar.month_name[month]}",
            ("TechWave Solutions", "Income", "Salary", "salary,monthly", "manual" if first_month else "learned_rule", 1.0 if first_month else 0.97))
    led.add(year, month, 1, 22000, "debit", "UPI/AMIT.LANDLORD@OKSBI",
            f"{calendar.month_name[month]} rent",
            ("Amit Kumar", "Housing", "Rent", "rent,monthly", "manual", 1.0))
    led.add(year, month, 2, 3500, "debit", "NEFT/PRESTIGE PALM OWNERS ASSN", "",
            ("Prestige Palm Society", "Housing", "Maintenance & Society Charges", "maintenance", "manual" if first_month else "learned_rule", 1.0 if first_month else 0.96))

    # SIPs on the 3rd so even an early-month demo shows Invested > 0.
    led.add(year, month, 3, 5000, "debit", "UPI/GROWW/SIP/NIPPON INDIA SMALL CAP", "Monthly SIP",
            ("Groww", "Investments", "Mutual Fund SIP", "sip,investment", "rule", 0.95))
    led.add(year, month, 3, 5000, "debit", "UPI/ZERODHA COIN/SIP/PPFAS FLEXI CAP", "Monthly SIP",
            ("Zerodha Coin", "Investments", "Mutual Fund SIP", "sip,investment", "rule", 0.95))

    # Subscriptions and the home loan EMI on the 5th.
    led.add(year, month, 5, 349, "debit", "UPI/JIO/AUTOPAY", "Jio monthly plan",
            ("Jio", "Bills & Utilities", "Mobile Recharge", "mobile,recharge", "rule", 0.95))
    led.add(year, month, 5, netflix, "debit", "UPI/NETFLIX/AUTOPAY", "",
            ("Netflix", "Entertainment", "Movies & OTT", "subscription,ott", "rule", 0.95))
    led.add(year, month, 5, 119, "debit", "UPI/SPOTIFY/AUTOPAY", "",
            ("Spotify", "Entertainment", "Movies & OTT", "subscription,music", "rule", 0.95))
    led.add(year, month, 5, 15000, "debit", "NEFT/EMI/HDFC HOME LOAN ACCOUNT", "Home loan EMI",
            ("HDFC Home Loan", "Finances", "Loan EMI", "emi,home-loan", "rule", 0.95))
    led.add(year, month, 7, 1249, "debit", "UPI/ACT FIBERNET/BROADBAND", "",
            ("ACT Fibernet", "Bills & Utilities", "Internet & Broadband", "internet,bill", "learned_rule", 0.94))

    # Electricity varies month to month (it is a bill, not a fixed commitment).
    led.add(year, month, 10, rng.choice([1420, 1730, 1980, 2260]), "debit",
            "UPI/BESCOM/BBPS BILL PAYMENT", "Electricity bill",
            ("BESCOM", "Bills & Utilities", "Electricity", "electricity,bill", "rag_direct", round(rng.uniform(0.88, 0.93), 2)))

    led.add(year, month, 12, 1500, "debit", "UPI/CULT.FIT/MEMBERSHIP", "Cult.fit monthly",
            ("Cult.fit", "Personal Care", "Gym & Fitness", "fitness,membership", "learned_rule", 0.95))

    # Cashback trickle, credit card bill, and the monthly self-transfer.
    led.add(year, month, 20, rng.choice([104, 151, 187]), "credit", "CASHBACK/CRED REWARD", "",
            ("CRED", "Income", "Cashback", "cashback", "rag_prompted", round(rng.uniform(0.80, 0.88), 2)))
    led.add(year, month, 25, rng.choice([13260, 15840, 17410]), "debit", "NEFT/HDFC CREDIT CARD PAYMENT", "",
            ("HDFC Credit Card", "Finances", "Credit Card Payment", "credit-card", "learned_rule", 0.96))
    led.add(year, month, 28, 10000, "debit", "IMPS/P2P/TRANSFER/TO OWN SBI SAVINGS", "",
            (None, "Self Transfers", "Self Transfer", "savings", "manual", 1.0))


def _variable_monthly(
    led: Ledger, year: int, month: int, rng: random.Random,
    swiggy: tuple[int, int] = (5, 7), zomato: tuple[int, int] = (2, 4),
) -> None:
    """Discretionary spending with realistic jitter in counts and amounts. `swiggy` and
    `zomato` are the fewest and most orders of the month."""
    def scatter(count: int, lo_day: int, hi_day: int) -> list[int]:
        return sorted(rng.sample(range(lo_day, hi_day + 1), count))

    for day in scatter(rng.randint(*swiggy), 2, 28):
        led.add(year, month, day, rng.randint(180, 640), "debit",
                f"UPI/SWIGGY/ORDER/{rng.randint(9100000000, 9199999999)}",
                rng.choice(["Swiggy dinner", "Swiggy biryani", "Swiggy thali", "Swiggy breakfast dosa"]),
                ("Swiggy", "Food & Dining", "Food Delivery", "food,delivery", "rule", 0.95))
    for day in scatter(rng.randint(*zomato), 3, 27):
        led.add(year, month, day, rng.randint(220, 720), "debit", "UPI/ZOMATO/PAYMENT",
                rng.choice(["Zomato lunch order", "Pizza night", "Weekend momos"]),
                ("Zomato", "Food & Dining", "Food Delivery", "food,delivery", "rule", 0.95))

    for day in scatter(rng.randint(3, 4), 2, 27):
        led.add(year, month, day, rng.randint(1450, 2450), "debit", "UPI/BIGBASKET/GROCERIES",
                "Weekly groceries",
                ("BigBasket", "Food & Dining", "Groceries", "groceries", "rule", 0.95))
    for day in scatter(rng.randint(2, 3), 4, 26):
        led.add(year, month, day, rng.randint(240, 580), "debit", "UPI/ZEPTO MARKETPLA/ORDER",
                "Zepto milk eggs bread",
                ("Zepto", "Food & Dining", "Groceries", "groceries,quick", "learned_rule", 0.93))

    for day in scatter(rng.randint(4, 6), 2, 28):
        provider = rng.choice([
            ("UPI/UBER/RIDE/BANGALORE", "Uber", "rule", 0.95),
            ("UPI/OLA/CAB/BLR", "Ola", "rule", 0.95),
            ("UPI/RAPIDO/BIKE", "Rapido", "learned_rule", 0.92),
        ])
        led.add(year, month, day, rng.randint(90, 420), "debit", provider[0],
                rng.choice(["to HSR Layout", "to Indiranagar", "to office", "late night ride"]),
                (provider[1], "Transport", "Cab & Auto", "cab,commute", provider[2], provider[3]))

    for day in scatter(2, 3, 27):
        led.add(year, month, day, rng.randint(260, 440), "debit",
                "POS/THIRD WAVE COFFEE ROASTERS HSR", "",
                ("Third Wave Coffee", "Food & Dining", "Cafe & Snacks", "coffee", "rag_direct", round(rng.uniform(0.87, 0.93), 2)))
    for day in scatter(rng.randint(2, 3), 2, 28):
        led.add(year, month, day, rng.choice([20, 30, 40, 60]), "debit",
                "UPI/CHAI WALA CORNER/PAYTM QR", "chai and samosa",
                (None, "Food & Dining", "Cafe & Snacks", "chai", "rag_prompted", round(rng.uniform(0.72, 0.85), 2)))

    led.add(year, month, rng.randint(8, 24), rng.randint(320, 780), "debit",
            "UPI/PHARMEASY/MEDICINES", "Monthly medicines",
            ("PharmEasy", "Health", "Pharmacy", "medicine", "rag_direct", round(rng.uniform(0.88, 0.93), 2)))

    led.add(year, month, rng.randint(9, 22), rng.choice([2000, 3000, 5000]), "debit",
            f"ATM WITHDRAWAL {rng.choice(['SBI KORAMANGALA', 'HDFC INDIRANAGAR'])}", "",
            (None, "Transfers", "ATM Withdrawal", "atm,cash", "manual", 1.0))

    for day in scatter(rng.randint(1, 2), 6, 26):
        merchant = rng.choice([
            ("AMAZON PAYMENTS INDIA PVT LTD", "Amazon", "Online Shopping", "rule", 0.95),
            ("FLIPKART INTERNET PVT LTD", "Flipkart", "Online Shopping", "rule", 0.95),
            ("MYNTRA DESIGNS PVT LTD", "Myntra", "Clothing & Apparel", "rag_prompted", round(rng.uniform(0.78, 0.88), 2)),
        ])
        led.add(year, month, day, rng.randint(450, 2900), "debit", merchant[0], "",
                (merchant[1], "Shopping", merchant[2], "online,shopping", merchant[3], merchant[4]))


def _stories(led: Ledger, months: list[tuple[int, int]]) -> None:
    """Month-specific arcs that make the insights panels tell a story."""
    (y0, m0), (y1, m1), (y2, m2), (y3, m3) = months

    # Oldest month: one-off purchases, the kind of long tail every ledger has.
    led.add(y0, m0, 18, 3200, "debit", "UPI/LENSKART/ORDER", "New glasses power change",
            ("Lenskart", "Health", "Doctor & Hospital", "eyewear", "manual", 1.0))
    led.add(y0, m0, 21, 999, "debit", "UDEMY COURSE PURCHASE", "",
            ("Udemy", "Education", "Online Courses", "course,learning", "llm", 0.79))
    led.add(y0, m0, 9, 750, "debit", "UPI/RAHUL.MEHTA@YBL", "lunch split last week",
            ("Rahul Mehta", "Transfers", "Peer Transfer", "split,lunch", "rule", 0.95))
    led.add(y0, m0, 15, 750, "credit", "UPI/RAHUL.MEHTA@YBL", "settled up lunch",
            ("Rahul Mehta", "Transfers", "Peer Transfer", "settled", "rule", 0.95))
    led.add(y0, m0, 26, 1100, "debit", "UPI/KETTO/DONATION", "Medical fundraiser",
            ("Ketto", "Gifts & Donations", "Charity", "donation,charity", "llm", 0.74))

    # Trip month: a Goa weekend as an expense group. Friends pay their shares
    # back a few days later; the group credits net the Travel category down.
    flight = led.add(y1, m1, 16, 8412, "debit", "MAKEMYTRIP/INDIGO FLIGHT BLR-GOI", "Goa flights for 3",
                     ("MakeMyTrip", "Travel", "Flights", "flight,goa-trip", "rag_prompted", 0.86))
    shack = led.add(y1, m1, 17, 2380, "debit", "POS/CURLIES BEACH SHACK ANJUNA", "",
                    ("Curlies Beach Shack", "Food & Dining", "Restaurants", "goa-trip", "llm", 0.68))
    scooter = led.add(y1, m1, 17, 800, "debit", "UPI/GOA BIKE RENTALS/PAYTM QR", "scooty 2 days",
                      ("Goa Bike Rentals", "Transport", "Cab & Auto", "rental,goa-trip", "llm", 0.61))
    hotel = led.add(y1, m1, 19, 6008, "debit", "MAKEMYTRIP/HOTEL BOOKING GOA", "Beach resort 3 nights",
                    ("MakeMyTrip", "Travel", "Hotels", "hotel,goa-trip", "rag_direct", 0.90))
    share_r = led.add(y1, m1, 21, 5600, "credit", "UPI/RAHUL.MEHTA@YBL", "goa share",
                      ("Rahul Mehta", "Transfers", "Peer Transfer", "goa-trip,settled", "rule", 0.95))
    share_n = led.add(y1, m1, 22, 5600, "credit", "UPI/NEHA.GUPTA@PAYTM", "goa trip share",
                      ("Neha Gupta", "Transfers", "Peer Transfer", "goa-trip,settled", "rule", 0.95))
    # Flight + hotel + shack (16,800) split three ways is exactly the 5,600 each
    # friend sends back, so settle-up reads "Everyone's settled up". The
    # scooter was the user's own. Members tag people by id (demo_p02 = Rahul,
    # demo_p03 = Neha).
    friends = ["demo_p02", "demo_p03"]
    led.groups.append({
        "id": "demo_grp_goa",
        "name": "Goa trip with Rahul & Neha",
        "note": "Long weekend in Goa; you paid, both settled their shares.",
        "members": [
            (flight, "split", friends),
            (hotel, "split", friends),
            (shack, "split", friends),
            (scooter, "event", None),
            (share_r, "reimbursement", ["demo_p02"]),
            (share_n, "reimbursement", ["demo_p03"]),
        ],
    })
    led.add(y1, m1, 24, 900, "debit", "UPI/PRACTO/DOCTOR CONSULT", "Post-trip fever consult",
            ("Practo", "Health", "Doctor & Hospital", "doctor,consultation", "rag_prompted", 0.83))

    # Last full month: an electronics splurge, a linked refund, a birthday
    # gift the user recategorized by hand, and an unlinked Swiggy refund.
    led.add(y2, m2, 8, 5990, "debit", "POS/CROMA ELECTRONICS PHOENIX MALL", "Mechanical keyboard",
            ("Croma", "Shopping", "Electronics", "electronics", "llm", 0.71))
    bought = led.add(y2, m2, 12, 2199, "debit", "AMAZON PAYMENTS INDIA PVT LTD", "Desk lamp",
                     ("Amazon", "Shopping", "Online Shopping", "online,shopping", "rule", 0.95))
    refund = led.add(y2, m2, 20, 2199, "credit", "UPI/AMAZON/REFUND", "Desk lamp return",
                     ("Amazon", "Income", "Refund", "refund", "manual", 1.0))
    if bought and refund:
        a, b = sorted([bought, refund])
        led.links.append((a, b, "refund", "Desk lamp returned"))
    led.add(y2, m2, 14, 2500, "debit", "UPI/PRIYA.SHARMA92@OKICICI", "birthday gift",
            ("Priya Sharma", "Gifts & Donations", "Personal Gifts", "gift,birthday", "manual", 1.0))
    led.add(y2, m2, 13, 900, "debit", "UPI/NEHA.GUPTA@PAYTM", "movie tickets share",
            ("Neha Gupta", "Transfers", "Peer Transfer", "split,movies", "rule", 0.95))
    cancelled = led.add(y2, m2, 9, 412, "debit", "UPI/SWIGGY/ORDER/9182736450", "order cancelled later",
                        ("Swiggy", "Food & Dining", "Food Delivery", "food,delivery", "rule", 0.95))
    if cancelled:
        led.add(y2, m2, 10, 412, "credit", "UPI/SWIGGY/REFUND", "cancelled order refund",
                ("Swiggy", "Income", "Refund", "refund", "rag_prompted", 0.87))
    led.add(y2, m2, 27, 700, "debit", "UPI/NATURALS SALON/YBL", "Haircut and grooming",
            ("Naturals Salon", "Personal Care", "Salon & Spa", "salon,grooming", "rag_prompted", 0.81))

    # Current month: a peer dinner split sits in the review backlog (added
    # here; the low-confidence rewrite happens in _recent_activity_policy).
    led.add(y3, m3, 4, 1350, "debit", "UPI/RAHUL.MEHTA@YBL", "dinner split",
            ("Rahul Mehta", "Transfers", "Peer Transfer", "split,dinner", "rule", 0.95))
    led.add(y3, m3, 5, 2450, "debit", "IRCTC TICKET BOOKING", "Train BLR to Chennai next month",
            ("IRCTC", "Travel", "Train", "train,travel", "rag_direct", 0.89))


def _fresh_unannotated(led: Ledger, today: date) -> None:
    """Never-seen merchants over the last two days, left unannotated on
    purpose: guaranteed fodder for a live auto-annotate no matter what day of
    the month the demo runs on."""
    from datetime import timedelta
    yesterday = today - timedelta(days=1)
    fresh = [
        (yesterday, 312, "UPI/BLUE TOKAI COFFEE/ORDER", "pour over beans"),
        (yesterday, 843, "UPI/LICIOUS/ORDER", "chicken and prawns"),
        (yesterday, 145, "UPI/BMRCL METRO/RECHARGE", "metro card top up"),
        (today, 460, "POS/GLENS BAKEHOUSE KORAMANGALA", ""),
        (today, 385, "UPI/APOLLO PHARMACY/BILL", "vitamins"),
        (today, 1240, "UPI/DUNZO/DELIVERY", "forgot charger at office"),
    ]
    for d, amount, desc, note in fresh:
        led.add(d.year, d.month, d.day, amount, "debit", desc, note, None)


def _review_backlog(led: Ledger, today: date) -> None:
    """Genuinely ambiguous recent transactions with low-confidence machine
    guesses: the curated review-queue backlog. Added after the recent-activity
    policy so their confidences and sources stay exactly as written."""
    from datetime import timedelta

    def day(offset: int) -> date:
        return today - timedelta(days=offset)

    backlog = [
        (8, 1200, "UPI/9988776655@OKAXIS", "annual thing",
         (None, "Uncategorized", None, "", "llm", 0.18)),
        (7, 650, "NEFT/REF789012/CLEARVIEW SERVICES LTD", "",
         ("Clearview Services", "Bills & Utilities", None, "", "llm", 0.22)),
        (6, 2000, "UPI/DECATHLON BLR/HDFCBANK", "running shoes",
         ("Decathlon", "Shopping", "General Retail", "sports", "llm", 0.55)),
        (5, 1100, "UPI/URBAN COMPANY/SERVICE", "deep cleaning",
         ("Urban Company", "Housing", "Home Repairs", "cleaning", "rag_prompted", 0.48)),
        (4, 890, "UPI/LENSKART/ORDER", "contact lens solution",
         ("Lenskart", "Health", "Pharmacy", "eyewear", "rag_prompted", 0.63)),
        (3, 540, "POS/BOOKS KAFE CHURCH STREET", "",
         ("Books Kafe", "Food & Dining", "Cafe & Snacks", "books,coffee", "llm", 0.44)),
        (2, 780, "UPI/IXIGO/BUS BOOKING", "bus to Mysore",
         ("Ixigo", "Travel", "Bus", "bus,travel", "rag_prompted", 0.52)),
    ]
    for offset, amount, desc, note, ann in backlog:
        d = day(offset)
        led.add(d.year, d.month, d.day, amount, "debit", desc, note, ann)


def _recent_activity_policy(led: Ledger, today: date, rng: random.Random) -> None:
    """Rewrite the last ten days of the ledger into a believable
    mid-pipeline state, and retire the older review backlog:

    - Commitments and exact-match merchants stay annotated everywhere (rules
      and learned rules fire instantly and deterministically for real).
    - Recent fuzzy transactions split into a low-confidence review backlog
      and a batch left unannotated for a live auto-annotate.
    - Older low-confidence items read as already reviewed: cold-LLM guesses
      became manual confirmations, RAG guesses settle above the threshold.
    """
    from datetime import timedelta
    window_start = (today - timedelta(days=9)).isoformat()
    recent = [t for t in led.txns
              if t["ann"] and t["ann"][4] not in _TRUSTED and t["date"] >= window_start]
    rng.shuffle(recent)
    review_count = max(3, len(recent) * 3 // 5)
    for t in recent[:review_count]:
        merchant, category, sub, tags, _source, _conf = t["ann"]
        t["ann"] = (merchant, category, sub, tags,
                    rng.choice(["llm", "rag_prompted"]), round(rng.uniform(0.35, 0.72), 2))
    for t in recent[review_count:]:
        t["ann"] = None

    _settle((t for t in led.txns if t["date"] < window_start), rng)


_TRUSTED = ("rule", "learned_rule", "manual")


def _settle(txns, rng: random.Random) -> None:
    """Low-confidence guesses of long ago read as already reviewed."""
    for t in txns:
        if not t["ann"]:
            continue
        merchant, category, sub, tags, source, conf = t["ann"]
        if source in _TRUSTED or conf >= 0.85:
            continue
        if source == "llm":
            t["ann"] = (merchant, category, sub, tags, "manual", 1.0)
        else:
            t["ann"] = (merchant, category, sub, tags, source, round(rng.uniform(0.86, 0.90), 2))


# The months before the latest four, counted back from the current one.
_EARLIER = range(-12, -3)
# The one with a large purchase in it.
_UNUSUAL = -7


def _earlier_history(led: Ledger, today: date) -> None:
    """The older part of the year, so Money Map has habits to show: fewer orders in than
    lately (they pick up over the year), and one month with a large one-off. Each month
    has its own seed and is settled here, so the latest four months are not disturbed."""
    before = len(led.txns)
    for offset in _EARLIER:
        year, month = _month_add(today, offset)
        rng = random.Random(2000 + offset)
        _fixed_monthly(led, year, month, rng, first_month=False)
        more = 1 if offset >= -7 else 0
        _variable_monthly(led, year, month, rng, swiggy=(1 + more, 2 + more), zomato=(1, 1 + more))
        if offset == _UNUSUAL:
            led.add(year, month, 19, 54990, "debit", "POS/CROMA ELECTRONICS PHOENIX MALL", "Fridge and washing machine",
                    ("Croma", "Shopping", "Electronics", "electronics,home", "manual", 1.0))
    _settle(led.txns[before:], random.Random(11))


def _savings_account(
    led: Ledger, months: list[tuple[int, int]], interest_in: int | None = 1,
) -> None:
    """The SBI savings account: a life insurance premium on the 10th, a recurring
    deposit on the 12th, interest in one month, and the credit side of Kotak's
    monthly move on the 28th. That credit is left unsorted on purpose: the pairing
    run at seeding time pairs it with Kotak's debit, which says "TO OWN SBI SAVINGS"."""
    for i, (year, month) in enumerate(months):
        led.add(year, month, 10, 3150, "debit", "NACH/SBI LIFE INSURANCE/PREMIUM", "",
                ("SBI Life", "Finances", "Insurance Premium", "insurance,premium", "rule", 0.95), account="sbi")
        led.add(year, month, 12, 5000, "debit", "NACH/SBI RECURRING DEPOSIT/INSTALMENT", "",
                ("SBI Recurring Deposit", "Investments", None, "recurring-deposit,savings", "rule", 0.95), account="sbi")
        if i == interest_in:
            led.add(year, month, 30, 412, "credit", "INT.PD/SAVINGS INTEREST", "",
                    ("SBI", "Income", "Interest & Dividends", "interest", "rule", 0.95), account="sbi")
        led.add(year, month, 28, 10000, "credit", "IMPS/P2P/TRANSFER/FROM KOTAK SAVINGS", "", None, account="sbi")


def build_ledger(today: date) -> Ledger:
    led = Ledger(today)
    months = [_month_add(today, off) for off in (-3, -2, -1, 0)]
    for i, (year, month) in enumerate(months):
        rng = random.Random(1000 + i)
        _fixed_monthly(led, year, month, rng, first_month=(i == 0), netflix=799 if i >= 2 else 649)
        _variable_monthly(led, year, month, rng)
    _stories(led, months)
    _recent_activity_policy(led, today, random.Random(7))
    # After the policy on purpose: these carry hand-tuned states.
    _review_backlog(led, today)
    _fresh_unannotated(led, today)
    _savings_account(led, months)
    _earlier_history(led, today)
    _savings_account(led, [_month_add(today, off) for off in _EARLIER], interest_in=None)
    # Last, and with no random draw, so every row above keeps its id, amount and date.
    _month_changes(led, months)
    _tax_papers(led, today)
    return led


def _month_changes(led: Ledger, months: list[tuple[int, int]]) -> None:
    """What "since last month" finds in the latest complete month, besides Netflix's new
    price: a charge that has now repeated three months, one payment made twice in a day and
    a bank fee with its GST. The month before has a double payment that was paid back, which
    is not reported."""
    for year, month in months:
        led.add(year, month, 8, 149, "debit", "UPI/YOUTUBE PREMIUM/AUTOPAY", "",
                ("YouTube Premium", "Entertainment", "Movies & OTT", "subscription", "rule", 0.95))

    (y2, m2), (y1, m1) = months[1], months[2]
    for _ in range(2):
        led.add(y2, m2, 14, 449, "debit", "UPI/NYKAA/ORDER", "",
                ("Nykaa", "Shopping", "Online Shopping", "shopping", "rule", 0.95))
    led.add(y2, m2, 16, 449, "credit", "UPI/NYKAA/REFUND", "charged twice",
            ("Nykaa", "Income", "Refund", "refund", "manual", 1.0))

    # Each gets its own UPI reference, from its own id.
    for _ in range(2):
        led.add(y1, m1, 12, 346.5, "debit", "UPI/BIGBASKET/GROCERIES", "Weekly groceries",
                ("BigBasket", "Food & Dining", "Groceries", "groceries", "rule", 0.95))
    for amount, line in ((199, "DEBIT CARD ANNUAL FEE"), (35.82, "GST ON DEBIT CARD ANNUAL FEE")):
        led.add(y1, m1, 18, amount, "debit", line, "",
                (None, "Finances", None, "bank-fee", "rule", 0.95))


def _tax_papers(led: Ledger, today: date) -> None:
    """A health insurance premium, a donation and a tax payment in the current financial year
    (April to March), for the year page. Early in the year they fall on 1 April."""
    start = date(today.year - (today.month < 4), 4, 1).isoformat()
    payments = (
        (-7, 20, 3150, "NEFT/STAR HEALTH INSURANCE/PREMIUM",
         ("Star Health", "Health", "Health Insurance Premium", "insurance", "manual", 1.0)),
        (-7, 22, 1100, "UPI/GOONJ/DONATION",
         ("Goonj", "Gifts & Donations", "Charity", "donation", "manual", 1.0)),
        (-7, 14, 2800, "NEFT/INCOME TAX/SELF ASSESSMENT",
         ("Income Tax", "Finances", "Tax Payment", "tax", "manual", 1.0)),
    )
    for offset, day, amount, line, ann in payments:
        paid_on = date.fromisoformat(max(start, _clamp_date(*_month_add(today, offset), day)))
        led.add(paid_on.year, paid_on.month, paid_on.day, amount, "debit", line, "", ann)


# Everything the seeder writes carries a "demo_" id, and every demo transaction
# belongs to a "demo_stmt" statement. GLOB, unlike LIKE, reads "_" literally.
DEMO_STATEMENTS = "SELECT id FROM statements WHERE id GLOB 'demo_stmt*'"
DEMO_TRANSACTIONS = f"SELECT id FROM transactions WHERE statement_id IN ({DEMO_STATEMENTS})"


DEMO_PEOPLE = "SELECT id FROM people WHERE id GLOB 'demo_p[0-9]*'"


def has_demo_data(conn) -> bool:
    """True while anything the seeder wrote is still there: statements, but also
    the people, groups and rule that outlive their statements when those are
    deleted one by one, so the way to remove them never disappears early."""
    return conn.execute(
        f"""SELECT EXISTS ({DEMO_STATEMENTS})
                OR EXISTS ({DEMO_PEOPLE})
                OR EXISTS (SELECT 1 FROM transaction_groups WHERE id GLOB 'demo_grp*')
                OR EXISTS (SELECT 1 FROM user_rules WHERE id GLOB 'demo_rule*')"""
    ).fetchone()[0] == 1


def wipe(conn) -> int:
    """Remove the demo ledger and what using it produced; returns how many
    transactions went. Rows the user added themselves, even on a ledger that
    mixes the two, are left alone."""
    removed = conn.execute(f"SELECT COUNT(*) FROM ({DEMO_TRANSACTIONS})").fetchone()[0]
    # Closed months lock their payments, so the month state goes first (same transaction).
    clear_month_state(conn)
    demo_people = {r[0] for r in conn.execute(DEMO_PEOPLE)}
    # User groups that hold sample transactions: any that end up empty go too.
    touched_groups = [r[0] for r in conn.execute(
        f"SELECT DISTINCT group_id FROM transaction_group_members "
        f"WHERE transaction_id IN ({DEMO_TRANSACTIONS}) AND group_id NOT GLOB 'demo_grp*'")]
    # A real payment paired with a sample one must not keep a pair label with nobody on
    # the other end: free it (and drop the recorded unpairings) before the links go.
    release_transfers(conn, [r[0] for r in conn.execute(DEMO_TRANSACTIONS)], drop_decisions=True)
    conn.execute(
        f"DELETE FROM transaction_links WHERE txn_a IN ({DEMO_TRANSACTIONS}) "
        f"OR txn_b IN ({DEMO_TRANSACTIONS})")
    conn.execute(
        f"DELETE FROM transfer_unpaired WHERE txn_a IN ({DEMO_TRANSACTIONS}) "
        f"OR txn_b IN ({DEMO_TRANSACTIONS})")
    conn.execute(
        f"DELETE FROM transaction_group_members WHERE transaction_id IN ({DEMO_TRANSACTIONS})")
    conn.execute("DELETE FROM transaction_group_members WHERE group_id GLOB 'demo_grp*'")
    conn.execute("DELETE FROM transaction_groups WHERE id GLOB 'demo_grp*'")
    for group_id in touched_groups:
        conn.execute(
            "DELETE FROM transaction_groups WHERE id = ? AND NOT EXISTS "
            "(SELECT 1 FROM transaction_group_members WHERE group_id = ?)", (group_id, group_id))
    _untag_people(conn, demo_people)
    conn.execute(f"DELETE FROM annotations WHERE transaction_id IN ({DEMO_TRANSACTIONS})")
    conn.execute(f"DELETE FROM embedding_meta WHERE transaction_id IN ({DEMO_TRANSACTIONS})")
    try:
        conn.execute(f"DELETE FROM vec_items WHERE transaction_id IN ({DEMO_TRANSACTIONS})")
    except sqlite3.OperationalError:
        pass  # the vector table only exists where sqlite-vec loaded
    conn.execute("DELETE FROM annotation_jobs WHERE statement_id GLOB 'demo_stmt*'")
    # Sample statements deleted one by one can no longer be put back either.
    conn.execute("DELETE FROM statement_bin WHERE statement_id GLOB 'demo_stmt*'")
    conn.execute(f"DELETE FROM transactions WHERE statement_id IN ({DEMO_STATEMENTS})")
    conn.execute("DELETE FROM statements WHERE id GLOB 'demo_stmt*'")
    # The account only the sample used goes with it; one a real statement
    # shares (a 0.1.2 ledger can hold both) stays.
    delete_empty_accounts(conn)
    conn.execute("DELETE FROM people WHERE id GLOB 'demo_p[0-9]*'")
    conn.execute("DELETE FROM user_rules WHERE id GLOB 'demo_rule*'")
    # Review feedback and dismissed learned rules are aggregated per category
    # and counterparty, so they cannot be split into sample and real. With no
    # real statement left they can only have come from the sample: clear them,
    # so accuracy and calibration don't keep figures from rows that are gone.
    # On a mixed ledger they stay, as they are.
    if not conn.execute("SELECT EXISTS (SELECT 1 FROM statements)").fetchone()[0]:
        conn.execute("DELETE FROM feedback_stats")
        conn.execute("DELETE FROM learned_rule_suppressions")
        clear_changes(conn)
    # A name the user gave a payee that only the sample paid is gone with it, on a
    # mixed ledger too; a payee with a payment left keeps its name.
    conn.execute(
        "DELETE FROM payee_names WHERE counterparty_key NOT IN "
        "(SELECT counterparty_key FROM transactions WHERE counterparty_key IS NOT NULL)")
    conn.commit()
    return removed


def _untag_people(conn, demo_people: set[str]) -> None:
    """Drop sample person ids from the people tags of rows that stay (a user's
    own group member that tagged a sample person), so none dangles."""
    if not demo_people:
        return
    rows = conn.execute(
        "SELECT group_id, transaction_id, people FROM transaction_group_members "
        "WHERE people GLOB '*demo_p[0-9]*'").fetchall()
    for group_id, txn_id, people in rows:
        kept = [p for p in parse_string_list(people) if p not in demo_people]
        conn.execute(
            "UPDATE transaction_group_members SET people = ? WHERE group_id = ? AND transaction_id = ?",
            (dump_string_list(kept) if kept else None, group_id, txn_id))


def _insert_statement(conn, today: date, stmt_id: str, stmt: dict, account_id: str) -> None:
    """One sample statement, as ingest records one: the bank and number, the first
    and last payment, the balances either side, and the period the header prints
    (the calendar month, or up to today for the current one)."""
    bank, ref, _name, _opening = DEMO_ACCOUNTS[stmt["account"]]
    year, month = int(stmt["month"][:4]), int(stmt["month"][5:])
    month_end = date(year, month, calendar.monthrange(year, month)[1])
    conn.execute(
        "INSERT OR IGNORE INTO statements (id, bank_name, parser_version, statement_month, period_start, "
        "period_end, opening_balance, closing_balance, account_ref, account_id, printed_start, printed_end) "
        "VALUES (?, ?, '1', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (stmt_id, bank, stmt["month"], stmt["first"], stmt["last"], round(stmt["opening"], 2),
         round(stmt["closing"], 2), ref, account_id, date(year, month, 1).isoformat(),
         min(month_end, today).isoformat()))


def seed(conn, today: date) -> dict:
    """Seed the demo ledger into `conn`; idempotent. Returns a summary dict."""
    led = build_ledger(today)
    # A month the user closed since is not touched: its rows are already there, and the
    # lock would abort the whole run on the first write that reaches it.
    closed = closed_months(conn)
    month_of = {t["id"]: t["date"][:7] for t in led.txns}

    # Accounts first: each has the bank, the fictional masked number and the
    # name the sample gives it, as a user who named their accounts would.
    account_ids: dict[str, str] = {}
    for key, (bank, ref, name, _opening) in DEMO_ACCOUNTS.items():
        if not any(t["account"] == key for t in led.txns):
            continue
        account_id, created = resolve_account(conn, bank, ref)
        if created:
            set_account_name(conn, account_id, name)
        account_ids[key] = account_id

    # Transactions in chronological order, with a running balance per account
    # (each account's chain starts from its own opening balance; within a day,
    # insertion order holds, credits first on the 1st).
    balances = {key: DEMO_ACCOUNTS[key][3] for key in account_ids}
    canonical = canonical_keys({k for t in led.txns if (k := normalize_identity(t["desc"]))})
    txn_inserted = 0
    stmt_rows: dict[str, dict] = {}  # statement id -> what ingest would have recorded
    for t in sorted(led.txns, key=lambda t: (t["date"], t["id"])):
        before = balances[t["account"]]
        balances[t["account"]] += t["amount"] if t["dc"] == "credit" else -t["amount"]
        stmt = stmt_rows.setdefault(t["statement_id"], {
            "account": t["account"], "month": t["month"], "first": t["date"], "opening": before,
        })
        stmt["last"], stmt["closing"] = t["date"], round(balances[t["account"]], 2)
        if t["month"] in closed or conn.execute("SELECT 1 FROM transactions WHERE id = ?", (t["id"],)).fetchone():
            continue
        # The statement exists before its first payment does (foreign key).
        _insert_statement(conn, led.today, t["statement_id"], stmt, account_ids[t["account"]])
        conn.execute(
            """INSERT INTO transactions
               (id, statement_id, txn_date, amount, debit_credit, raw_description,
                running_balance, upi_meta, counterparty_key)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (t["id"], t["statement_id"], t["date"], t["amount"], t["dc"], t["desc"],
             round(balances[t["account"]], 2), parse_upi_description(t["desc"], settings.upi_noise_keywords),
             canonical[normalize_identity(t["desc"])] if normalize_identity(t["desc"]) else None))
        txn_inserted += 1
    # A statement's last payment, and the balance after it, are known only now.
    for stmt_id, stmt in stmt_rows.items():
        conn.execute(
            "UPDATE statements SET period_end = ?, closing_balance = ? WHERE id = ?",
            (stmt["last"], stmt["closing"], stmt_id))

    ann_inserted = 0
    for t in led.txns:
        if not t["ann"] or month_of[t["id"]] in closed:
            continue
        if conn.execute("SELECT 1 FROM annotations WHERE transaction_id = ?", (t["id"],)).fetchone():
            continue
        merchant, category, sub, tags, source, confidence = t["ann"]
        tags_json = json.dumps([tag for tag in tags.split(",") if tag]) if tags else "[]"
        # Names are for display, ids are what Settings > Categories checks, so
        # write both the way every other annotation writer does.
        category_id, subcategory_id = resolve_category_ids(conn, category, sub)
        conn.execute(
            """INSERT INTO annotations
               (id, transaction_id, merchant, category, category_id, subcategory,
                subcategory_id, tags, confidence, source)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (f"ann_{t['id']}", t["id"], merchant, category, category_id, sub, subcategory_id,
             tags_json, confidence, source))
        ann_inserted += 1

    for pid, name, upi, relationship in PEOPLE:
        conn.execute(
            "INSERT OR IGNORE INTO people (id, name, upi, relationship) VALUES (?, ?, ?, ?)",
            (pid, name, upi, relationship))

    # One user-authored rule, matching a merchant in the unannotated batch, so a
    # live auto-annotate shows the "Your rule" stage deciding before anything else.
    category_id, subcategory_id = resolve_category_ids(conn, *DEMO_RULE[1:3])
    conn.execute(
        "INSERT OR IGNORE INTO user_rules (id, pattern, category_id, subcategory_id, merchant) "
        "VALUES ('demo_rule_metro', ?, ?, ?, ?)",
        (DEMO_RULE[0], category_id, subcategory_id, DEMO_RULE[3]))

    for group in led.groups:
        conn.execute(
            "INSERT OR IGNORE INTO transaction_groups (id, name, note) VALUES (?, ?, ?)",
            (group["id"], group["name"], group["note"]))
        for txn_id, txn_type, people in group["members"]:
            if txn_id is None or month_of.get(txn_id) in closed:
                continue
            conn.execute(
                """INSERT OR IGNORE INTO transaction_group_members
                   (group_id, transaction_id, txn_type, people) VALUES (?, ?, ?, ?)""",
                (group["id"], txn_id, txn_type, dump_string_list(people) if people else None))

    for i, (a, b, link_type, note) in enumerate(led.links):
        if month_of.get(a) in closed or month_of.get(b) in closed:
            continue
        conn.execute(
            "INSERT OR IGNORE INTO transaction_links (id, txn_a, txn_b, link_type, note) VALUES (?, ?, ?, ?, ?)",
            (f"demo_link_{i:02d}", a, b, link_type, note))

    # The real pairing, over the ledger as it now stands: the SBI credits are
    # unsorted and Kotak's debits say "TO OWN SBI SAVINGS", so each month's move pairs.
    paired = pair_transfers_locked(conn)

    conn.commit()

    unannotated = conn.execute(
        """SELECT COUNT(*) FROM transactions t
           LEFT JOIN annotations a ON t.id = a.transaction_id
           WHERE t.statement_id LIKE 'demo_stmt%' AND a.id IS NULL""").fetchone()[0]
    low_conf = conn.execute(
        """SELECT COUNT(*) FROM annotations
           WHERE transaction_id LIKE 'demo_%' AND confidence < 0.85""").fetchone()[0]
    current_stmt = max(t["statement_id"] for t in led.txns if t["account"] == "kotak")

    return {
        "transactions": txn_inserted,
        "annotations": ann_inserted,
        "months": len({t["month"] for t in led.txns}),
        "people": len(PEOPLE),
        "groups": len(led.groups),
        "links": len(led.links),
        "transfers_paired": len(paired),
        "review_backlog": low_conf,
        "unannotated": unannotated,
        "current_statement_id": current_stmt,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed the demo ledger (default target: data/demo.db)")
    parser.add_argument("--db", default=DEFAULT_DB, help="target SQLite database path")
    parser.add_argument("--wipe", action="store_true", help="delete existing demo rows instead of seeding")
    parser.add_argument(
        "--today", type=date.fromisoformat, default=None, metavar="YYYY-MM-DD",
        help="anchor the data to this date instead of today (also: FC_TODAY)",
    )
    args = parser.parse_args()

    conn = get_migrated_db(args.db)
    print(f"Target database: {args.db}")
    if args.wipe:
        wipe(conn)
        print("Wiped existing demo data.")
        conn.close()
        return

    summary = seed(conn, args.today or app_today())
    conn.close()
    print(f"Seeded {summary['transactions']} transactions across {summary['months']} months")
    print(f"Seeded {summary['annotations']} annotations, {summary['people']} people, "
          f"{summary['groups']} expense group(s), {summary['links']} transaction link(s), "
          f"{summary['transfers_paired']} transfer(s) paired between the two accounts")
    print()
    print(f"  {summary['review_backlog']} annotations below the 0.85 threshold (review queue backlog)")
    print(f"  {summary['unannotated']} recent transactions unannotated (live auto-annotate fodder)")
    print()
    print("Serve the demo ledger:")
    print("  DB_PATH=data/demo.db PORT=8080 uv run python -m finance_copilot")
    print()
    print("Live auto-annotate during the demo (needs an AI provider configured):")
    print('  curl -X POST http://localhost:8080/api/annotations/auto-annotate \\')
    print(f'       -H "Content-Type: application/json" -d \'{{"statement_id": "{summary["current_statement_id"]}"}}\'')


if __name__ == "__main__":
    main()
