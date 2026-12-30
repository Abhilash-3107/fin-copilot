"""Generate the fictional statements in finance_copilot/tests/fixtures/layouts/.

One PDF for each way Indian banks lay a statement out, with the same payments in
each, so one test can read them all and compare. The names say whose style the
headings follow; people, numbers and payments are made up, and the styles are
drawn from the headings those banks print, not copied from anyone's statement.

reportlab is only needed to regenerate the files, not by the app:

    uv run --with reportlab python scripts/make_layout_statements.py
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from reportlab import rl_config
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen.canvas import Canvas

rl_config.invariant = 1

OUT = Path(__file__).resolve().parent.parent / "finance_copilot" / "tests" / "fixtures" / "layouts"
WIDTH, HEIGHT = A4
SIZE = 7.5
LEADING = 9.5
OPENING = 25000.00

# (day of October 2026, text as the bank wraps it, money out, money in)
PAYMENTS: list[tuple[int, list[str], float | None, float | None]] = [
    (1, ["UPI/SWIGGY/ORDER/400112233/UPI"], 412.00, None),
    (1, ["UPI/BMRCL METRO/RECHARGE/", "400112234/EXAMPLE BANK"], 200.00, None),
    (3, ["NEFT/ACME LABS PVT LTD/", "SALARY OCT/N276543210/", "EXAMPLE BANK"], None, 85000.00),
    (4, ["UPI/ZEPTO/ORDER/400112235/UPI"], 643.50, None),
    (5, ["ACH/SIP/EXAMPLE MUTUAL FUND"], 5000.00, None),
    (6, ["UPI/RAHUL MEHTA/400112236/", "DINNER SHARE"], None, 750.00),
    (7, ["POS/EXAMPLE BOOKSTORE BANGALORE"], 899.00, None),
    (9, ["UPI/ELECTRICITY BOARD/BILL/", "400112237/OCTOBER/", "EXAMPLE BANK"], 1840.25, None),
    (12, ["RENT/OCTOBER"], 122000.00, None),  # the account goes overdrawn
    (15, ["NEFT/ORBIT CONSULTING LLP/", "FEES OCT"], None, 42000.00),
    (21, ["UPI/HELIX TRADERS/800112234/", "INVOICE"], None, 7000.00),
    (30, ["INT.PD:01-07-2026 TO 30-09-2026"], None, 187.00),
]


def money(value: float) -> str:
    """Indian grouping: 1,22,000.00."""
    whole, cents = f"{abs(value):.2f}".split(".")
    head, tail = whole[:-3], whole[-3:]
    groups = []
    while head:
        groups.insert(0, head[-2:])
        head = head[:-2]
    return ("-" if value < 0 else "") + ",".join([*groups, tail]) + "." + cents


@dataclass
class Column:
    heading: list[str]
    x: float  # left edge, or right edge when right-aligned
    role: str
    align: str = "left"
    heading_x: float | None = None  # where the heading starts, when not over its cells


@dataclass
class Style:
    name: str
    bank: str
    ifsc: str
    account: str
    columns: list[Column]
    date: str = "%d/%m/%Y"
    cover: list[str] | None = None  # an advertisement before the statement
    text_place: str = "top"  # or "centred": the wrapped text runs above and below the date
    repeat_heading: bool = True
    opening_line: str | None = None
    watermark: str | None = None
    newest_first: bool = False
    date_once_a_day: bool = False
    drcr_balance: bool = False
    payments: int = len(PAYMENTS)
    per_page: int = 5


ICICI_COLUMNS = [
    Column(["DATE"], 40, "date"),
    Column(["MODE**"], 95, "mode"),
    Column(["PARTICULARS"], 160, "text"),
    Column(["DEPOSITS"], 400, "in", "right"),
    Column(["WITHDRAWALS"], 480, "out", "right"),
    Column(["BALANCE"], 555, "balance", "right"),
]
HDFC_COLUMNS = [
    Column(["Date"], 32, "date", heading_x=38),
    Column(["Narration"], 72, "text", heading_x=140),
    Column(["Chq./Ref.No."], 262, "ref"),
    Column(["Value Dt"], 335, "value_date"),
    Column(["Withdrawal Amt."], 432, "out", "right"),
    Column(["Deposit Amt."], 500, "in", "right"),
    Column(["Closing Balance"], 565, "balance", "right"),
]

STYLES = [
    Style("icici_monthly", "ICICI Bank", "ICIC0001234", "000401112788", ICICI_COLUMNS, date="%d-%m-%Y",
          cover=["Pre-approved offers for you", "Compare with HDFC Bank and save on your home loan",
                 "Offer date 01/01/2025 - 31/12/2025. See details online. Your balance matters.",
                 "Pay any credit card bill and earn a reward amount"],
          text_place="centred", repeat_heading=False, opening_line="B/F"),
    Style("icici_netbanking", "ICICI Bank", "ICIC0001234", "000401112788", [
        Column(["S No."], 34, "number"),
        Column(["Value Date"], 62, "value_date"),
        Column(["Transaction", "Date"], 118, "date"),
        Column(["Cheque", "Number"], 175, "ref"),
        Column(["Transaction Remarks"], 222, "text"),
        Column(["Withdrawal", "Amount (INR)"], 440, "out", "right"),
        Column(["Deposit", "Amount (INR)"], 505, "in", "right"),
        Column(["Balance", "(INR)"], 565, "balance", "right")],
        cover=["Banking made simple"], text_place="centred"),
    Style("hdfc", "HDFC BANK LIMITED", "HDFC0000123", "50100012345678", HDFC_COLUMNS, date="%d/%m/%y"),
    Style("sbi", "State Bank of India", "SBIN0001234", "00000030123455566", [
        Column(["Txn Date"], 32, "date"),
        Column(["Value", "Date"], 85, "value_date"),
        Column(["Description"], 138, "text"),
        Column(["Ref No./Cheque", "No."], 300, "ref"),
        Column(["Debit"], 430, "out", "right"),
        Column(["Credit"], 497, "in", "right"),
        Column(["Balance"], 565, "balance", "right")], date="%d %b %Y", watermark="STATE BANK"),
    Style("axis", "Axis Bank", "UTIB0001234", "917010012341234", [
        Column(["Tran Date"], 32, "date"),
        Column(["Chq No"], 88, "ref"),
        Column(["Particulars"], 135, "text"),
        Column(["Debit"], 385, "out", "right"),
        Column(["Credit"], 455, "in", "right"),
        Column(["Balance"], 525, "balance", "right"),
        Column(["Init.", "Br"], 540, "branch")], date="%d-%m-%Y", opening_line="OPENING BALANCE"),
    Style("pnb", "Punjab National Bank", "PUNB0123400", "0123000100456789", [
        Column(["Txn No."], 32, "ref"),
        Column(["Txn Date"], 100, "date"),
        Column(["Description"], 155, "text"),
        Column(["Branch Name"], 320, "branch"),
        Column(["Dr Amount"], 420, "out", "right"),
        Column(["Cr Amount"], 485, "in", "right"),
        Column(["Balance"], 565, "balance", "right")], newest_first=True, drcr_balance=True, watermark="PNB ONE"),
    Style("indusind", "IndusInd Bank", "INDB0000123", "100012345678", [
        Column(["Date"], 32, "date"),
        Column(["Type"], 95, "drcr"),
        Column(["Description"], 150, "text"),
        Column(["Amount"], 470, "amount", "right"),
        Column(["Balance"], 560, "balance", "right")], date="%d %b %Y", date_once_a_day=True),
    Style("canara", "Canara Bank", "CNRB0001234", "110012345678", [
        Column(["Txn Date"], 32, "date"),
        Column(["Value Date"], 110, "value_date"),
        Column(["Description"], 175, "text"),
        Column(["Withdrawals"], 420, "out", "right"),
        Column(["Deposits"], 490, "in", "right"),
        Column(["Balance"], 565, "balance", "right")], date="%d-%m-%Y %H:%M:%S", opening_line="Opening Balance"),
    Style("bob_marked_amount", "Bank of Baroda", "BARB0EXAMPL", "09870100012345", [
        Column(["DATE"], 32, "date"),
        Column(["NARRATION"], 95, "text"),
        Column(["AMOUNT"], 460, "marked", "right"),
        Column(["BALANCE"], 560, "balance", "right")], date="%d-%m-%y", drcr_balance=True),
    Style("quiet_month", "ICICI Bank", "ICIC0001234", "000401112788", ICICI_COLUMNS, date="%d-%m-%Y",
          opening_line="B/F", payments=1),
]


def cell(style: Style, role: str, day: int, out: float | None, into: float | None, balance: float) -> str:
    from datetime import datetime

    when = datetime(2026, 10, day, 11, 30, 55)
    if role in ("date", "value_date"):
        return when.strftime(style.date if role == "date" else style.date.split(" %H")[0])
    if role == "balance":
        if not style.drcr_balance:
            return money(balance)
        return f"{money(abs(balance))} {'Cr' if balance >= 0 else 'Dr'}"
    if role == "out":
        return money(out) if out else ""
    if role == "in":
        return money(into) if into else ""
    if role == "amount":
        return money(out or into or 0)
    if role == "marked":
        return f"{money(out or into or 0)}({'Dr' if out else 'Cr'})"
    if role == "drcr":
        return "Debit" if out else "Credit"
    return {"ref": f"0000{day:02d}42", "branch": "0421", "mode": "UPI" if day % 2 else "", "number": str(day)}[role]


def draw(style: Style) -> None:
    c = Canvas(str(OUT / f"{style.name}.pdf"), pagesize=A4)

    def put(column: Column, y: float, text: str) -> None:
        if column.align == "right":
            c.drawRightString(column.x, y, text)
        else:
            c.drawString(column.x, y, text)

    def heading(y: float) -> float:
        c.setFont("Helvetica-Bold", SIZE)
        for column in style.columns:
            for i, text in enumerate(column.heading):
                if column.heading_x is not None:
                    c.drawString(column.heading_x, y - i * LEADING, text)
                else:
                    put(column, y - i * LEADING, text)
        c.setFont("Helvetica", SIZE)
        return y - LEADING * max(len(col.heading) for col in style.columns) - 8

    def page_marks(number: int) -> None:
        if style.watermark:
            c.saveState()
            c.setFillGray(0.85)
            c.setFont("Helvetica", 48)
            c.translate(160, 380)
            c.rotate(45)
            c.drawString(0, 0, style.watermark)
            c.restoreState()
        c.setFont("Helvetica", 6)
        c.drawString(40, 24, "This is a computer generated statement and needs no signature. Contents are "
                             "taken as correct unless reported within 21 days of receipt.")
        c.drawRightString(560, 14, f"Page {number}")
        c.setFont("Helvetica", SIZE)

    page = 1
    if style.cover is not None:
        c.setFillGray(0.9)
        c.rect(0, 300, WIDTH, HEIGHT - 300, stroke=0, fill=1)
        c.setFillGray(0)
        c.setFont("Helvetica-Bold", 14)
        for i, text in enumerate(style.cover):
            c.drawString(50, 700 - 40 * i, text)
        c.showPage()
        page += 1

    c.setFont("Helvetica-Bold", 11)
    c.drawString(40, HEIGHT - 50, style.bank)
    c.setFont("Helvetica", SIZE)
    for i, text in enumerate(["ASHA EXAMPLE", f"Account Number: {style.account}", f"IFSC Code: {style.ifsc}",
                              "Statement of transactions for the period 01/10/2026 to 31/10/2026"]):
        c.drawString(40, HEIGHT - 70 - LEADING * i, text)

    rows = []
    balance = OPENING
    for day, text, out, into in PAYMENTS[:style.payments]:
        balance = round(balance - (out or 0) + (into or 0), 2)
        rows.append((day, text, out, into, balance))
    if style.newest_first:
        rows.reverse()

    y = heading(HEIGHT - 140)
    by_role = {column.role: column for column in style.columns}
    if style.opening_line:
        put(by_role["text"], y, style.opening_line)
        put(by_role["balance"], y, money(OPENING))
        y -= LEADING + 7
    last_day = None
    for i, (day, text, out, into, after) in enumerate(rows):
        if i and i % style.per_page == 0:
            page_marks(page)
            c.showPage()
            c.setFont("Helvetica", SIZE)
            page += 1
            y = heading(HEIGHT - 60) if style.repeat_heading else HEIGHT - 60
        drop = LEADING * (len(text) - 1) / 2 if style.text_place == "centred" else 0
        for column in style.columns:
            if column.role == "text":
                for j, part in enumerate(text):
                    put(column, y - j * LEADING, part)
            elif column.role == "date" and " " in style.date and "%H" in style.date:
                shown = cell(style, "date", day, out, into, after).split(" ")
                put(column, y, shown[0])
                put(column, y - LEADING, shown[1])
            elif not (column.role == "date" and style.date_once_a_day and day == last_day):
                put(column, y - drop, cell(style, column.role, day, out, into, after))
        last_day = day
        height = max(len(text), 2 if "%H" in style.date else 1)
        y -= LEADING * height + 5
    out_total = sum(r[2] or 0 for r in rows)
    in_total = sum(r[3] or 0 for r in rows)
    put(by_role["text"], y - 4, "Total:")
    for role, total in (("out", out_total), ("in", in_total)):
        if role in by_role:
            put(by_role[role], y - 4, money(total))
    page_marks(page)
    c.showPage()
    c.save()


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for each in STYLES:
        draw(each)
        print(OUT / f"{each.name}.pdf")
