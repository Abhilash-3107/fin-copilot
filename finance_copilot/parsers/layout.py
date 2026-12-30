"""Read a payment table from where its words sit on the page.

Many banks draw no lines between rows, or none at all, so a table finder that
needs ruled cells sees nothing, or one tall row holding every payment. What every
such statement does have is a heading line and columns under it. This module finds
the heading, works out where one column ends and the next begins from the white
space the payments leave, and gives back the same rows of cells a ruled table
gives. It decides nothing about money: the caller maps the columns and checks the
running balance (parsers/generic.py), so a page read wrongly here is refused
there.

Works on plain words (text, x0, x1, top, bottom), so it is tested without PDFs.
"""
from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, field
from statistics import median

Row = list[str]


@dataclass
class Word:
    text: str
    x0: float
    x1: float
    top: float
    bottom: float

    @property
    def mid(self) -> float:
        return (self.x0 + self.x1) / 2


@dataclass
class Line:
    words: list[Word]

    @property
    def top(self) -> float:
        return min(w.top for w in self.words)

    @property
    def bottom(self) -> float:
        return max(w.bottom for w in self.words)

    @property
    def text(self) -> str:
        return " ".join(w.text for w in self.words)


@dataclass
class Header:
    """A table heading: its cells left to right, and the lines it was printed on."""

    cells: list[Word]
    first: int  # index of its first line on the page
    last: int

    def row(self) -> Row:
        return [c.text for c in self.cells]

    def same_place(self, other: Header) -> bool:
        return len(self.cells) == len(other.cells) and all(
            abs(a.x0 - b.x0) < 3 and abs(a.x1 - b.x1) < 3
            for a, b in zip(self.cells, other.cells, strict=True)
        )


@dataclass
class Columns:
    """Which column holds what, as the caller maps a heading row."""

    date: int
    description: int
    money: list[int]  # debit, credit and amount columns
    balance: int | None


@dataclass
class _Section:
    """Consecutive pages whose payments sit under the same heading."""

    header: Header
    columns: Columns
    pages: list[tuple[list[Line], bool]] = field(default_factory=list)  # (lines, heading above them)


# The most lines a heading is printed over ("Withdrawal / Amount / (INR)").
_MAX_HEADER_LINES = 3
# What the lower lines of a heading say when they are not needed to recognise it.
_HEADER_REST_RE = re.compile(
    r"^(?:[(\[]?(?:inr|rs\.?|₹|dr\.?|cr\.?|in|amount|amt\.?|date|code|no\.?|number|cheque|chq\.?|"
    r"ref\.?|id|balance|branch|details|time|/|-)[)\]]?[./]*\s*)+$",
    re.IGNORECASE,
)
# Lines of a table that are about the page or the totals, never part of a payment's text.
_NOT_A_PAYMENT_RE = re.compile(
    r"^\W*(?:(?:grand|page|sub)?\s*total\b|page\s*(?:no\.?\s*)?:?\s*\d|closing\s+balance|opening\s+balance|"
    r"(?:balance\s+)?(?:brought|carried)\s+forward|[bc]/f\b|statement\s+summary|"
    r"\*+\s*end\s+of|end\s+of\s+statement|this\s+is\s+a\s+(?:computer|system))",
    re.IGNORECASE,
)
_OPENING_RE = re.compile(
    r"^\W*(?:opening\s+balance|(?:balance\s+)?brought\s+forward|(?:balance\s+)?b/f)\b", re.IGNORECASE
)
_TIME_ONLY_RE = re.compile(r"^\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp][Mm])?$")


def page_words(page) -> list[Word]:
    """A pdfplumber page's words."""
    return [Word(w["text"], w["x0"], w["x1"], w["top"], w["bottom"]) for w in page.extract_words()]


def group_lines(words: list[Word]) -> list[Line]:
    """Words on one printed line, top to bottom, each line left to right."""
    lines: list[Line] = []
    for word in sorted(words, key=lambda w: ((w.top + w.bottom) / 2, w.x0)):
        middle = (word.top + word.bottom) / 2
        if lines:
            last = lines[-1].words[0]
            tolerance = 0.35 * min(word.bottom - word.top, last.bottom - last.top)
            if abs(middle - (last.top + last.bottom) / 2) <= max(1.0, tolerance):
                lines[-1].words.append(word)
                continue
        lines.append(Line([word]))
    for line in lines:
        line.words.sort(key=lambda w: w.x0)
    return lines


def _phrases(line: Line) -> list[Word]:
    """Words a space apart are one heading cell; words further apart are two."""
    cells: list[Word] = []
    for w in line.words:
        if cells and w.x0 - cells[-1].x1 <= 0.55 * (w.bottom - w.top):
            last = cells[-1]
            cells[-1] = Word(f"{last.text} {w.text}", last.x0, w.x1, min(last.top, w.top), max(last.bottom, w.bottom))
        else:
            cells.append(Word(w.text, w.x0, w.x1, w.top, w.bottom))
    return cells


def _stack(lines: list[Line]) -> list[Word]:
    """The heading cells of one or more lines: a phrase under another is the same cell."""
    cells: list[Word] = []
    for line in lines:
        for p in _phrases(line):
            over = [c for c in cells if min(c.x1, p.x1) - max(c.x0, p.x0) > 0]
            if len(over) == 1:
                c = over[0]
                cells[cells.index(c)] = Word(
                    f"{c.text} {p.text}", min(c.x0, p.x0), max(c.x1, p.x1), c.top, p.bottom
                )
            else:
                cells.append(p)
    return sorted(cells, key=lambda c: c.x0)


def find_header(
    lines: list[Line], read_header: Callable[[Row], Columns | None]
) -> tuple[Header, Columns] | None:
    """The first heading on the page that names a date, a description, money and a
    balance. A sentence that happens to hold those words is one phrase, so it is
    not one."""
    for start in range(len(lines)):
        best: tuple[int, Header, Columns] | None = None
        for size in range(1, _MAX_HEADER_LINES + 1):
            block = lines[start:start + size]
            # A heading holds no figures; a line that does is already a payment.
            if len(block) < size or any(ch.isdigit() for ch in block[-1].text):
                break
            if any(b.top - a.bottom > 1.5 * (a.bottom - a.top) for a, b in zip(block, block[1:], strict=False)):
                break
            cells = _stack(block)
            columns = read_header([c.text for c in cells])
            if columns is None or columns.balance is None:
                continue
            found = len(columns.money)
            if best is None or found > best[0]:
                best = (found, Header(cells, start, start + size - 1), columns)
        if best is None:
            continue
        header, columns = best[1], best[2]
        while header.last + 1 < len(lines) and header.last - start + 1 < _MAX_HEADER_LINES + 1:
            below = lines[header.last + 1]
            if not all(_HEADER_REST_RE.match(p.text) for p in _phrases(below)):
                break
            cells = _stack([*lines[start:header.last + 1], below])
            wider = read_header([c.text for c in cells])
            if wider is None or len(cells) != len(header.cells):
                header.last += 1  # part of the heading, though not of a cell we know
                continue
            header, columns = Header(cells, start, header.last + 1), wider
        return header, columns
    return None


def _date_run(line: Line, cell: Word, is_date: Callable[[str], bool]) -> bool:
    """Whether a date is printed on this line under the date heading."""
    for i, first in enumerate(line.words):
        if first.x0 > cell.x1:
            break
        for size in range(1, 4):
            run = line.words[i:i + size]
            if len(run) < size:
                break
            if run[-1].x1 >= cell.x0 and is_date(" ".join(w.text for w in run)):
                return True
    return False


def column_edges(cells: list[Word], evidence: list[Word]) -> list[float]:
    """Where each column ends: between two headings, the place the fewest words
    cross, and of those the middle of the widest gap. Headings are centred over
    some columns and not over others, so their own edges do not say."""
    edges: list[float] = []
    for left, right in zip(cells, cells[1:], strict=False):
        low, high = left.mid, right.mid
        inside = [w for w in evidence if w.x1 > low and w.x0 < high]
        inside += [left, right]
        points = sorted({low, high, *(max(low, min(high, x)) for w in inside for x in (w.x0, w.x1))})
        spans: list[tuple[int, float, float]] = []
        for a, b in zip(points, points[1:], strict=False):
            middle = (a + b) / 2
            crossing = sum(1 for w in inside if w.x0 < middle < w.x1)
            if spans and spans[-1][0] == crossing and spans[-1][2] == a:
                spans[-1] = (crossing, spans[-1][1], b)
            else:
                spans.append((crossing, a, b))
        fewest = min((s[0] for s in spans), default=0)
        widest = max((s for s in spans if s[0] == fewest), key=lambda s: s[2] - s[1], default=(0, low, high))
        edges.append((widest[1] + widest[2]) / 2)
    return edges


def _cells(line: Line, edges: list[float]) -> Row:
    row: list[list[str]] = [[] for _ in range(len(edges) + 1)]
    for w in line.words:
        row[sum(1 for e in edges if w.mid > e)].append(w.text)
    return [" ".join(c) for c in row]


def _crosses(line: Line, edges: list[float]) -> bool:
    """Whether a word runs over a column's edge: a sentence, not a table's line."""
    return any(w.x0 < e - 3 and w.x1 > e + 3 for w in line.words for e in edges)


@dataclass
class _Payment:
    cells: Row
    top: float
    page: int
    above: list[str] = field(default_factory=list)
    below: list[str] = field(default_factory=list)


_Gap = tuple[_Payment | None, list[tuple[float, str]], _Payment | None]


def _row_break(before: _Payment, texts: list[tuple[float, str]], after: _Payment) -> int | None:
    """How many of the lines between two payments belong to the first, when one gap
    among them is plainly wider than the others; None when they are evenly spaced."""
    tops = [before.top, *(t for t, _ in texts), after.top]
    steps = [b - a for a, b in zip(tops, tops[1:], strict=False)]
    widest = max(steps)
    if widest > 1.25 * median(steps) and sum(1 for s in steps if s > 0.95 * widest) == 1:
        return steps.index(widest)
    return None


def _text_is_centred(gaps: list[_Gap], above_first: bool, description: int) -> bool:
    """Whether a payment's wrapped text runs above the line its date is on, as well
    as below it. Text between the heading and the first payment can only be that
    payment's, so it settles it. Otherwise: a date line with no text of its own next
    to lines of text, or the row spacing putting lines with the payment after them."""
    if above_first:
        return True
    wrapped = [g for g in gaps if g[0] and g[1] and g[2] and g[0].page == g[2].page]
    votes = sum(
        1 for before, texts, after in wrapped
        if before and after
        and (not after.cells[description].strip() or (_row_break(before, texts, after) or len(texts)) < len(texts)
             or _row_break(before, texts, after) == 0)
    )
    return votes > 0 and votes * 4 >= len(wrapped)


def _read_section(section: _Section, is_date: Callable[[str], bool]) -> list[Row]:
    cols, header = section.columns, section.header
    date_cell = header.cells[cols.date]
    dated = [ln for lines, _ in section.pages for ln in lines if _date_run(ln, date_cell, is_date)]
    if not dated:
        return []
    edges = column_edges(header.cells, [w for ln in dated for w in ln.words])
    height = median(w.bottom - w.top for ln in dated for w in ln.words)

    def money_in(cells: Row) -> bool:
        return any(any(ch.isdigit() for ch in cells[c]) for c in cols.money)

    def balance_in(cells: Row) -> bool:
        return cols.balance is not None and any(ch.isdigit() for ch in cells[cols.balance])

    payments: list[_Payment] = []
    opening: list[Row] = []
    # Text printed between two payments, waiting for the rule that says whose it is.
    gaps: list[_Gap] = []
    text_above_first: list[bool] = []

    for page, (lines, under_heading) in enumerate(section.pages):
        current: _Payment | None = None
        waiting: list[tuple[float, str]] = []
        broken = False  # something that is no payment's text came since the last payment
        last_bottom: float | None = section.header.cells[0].bottom if under_heading else None
        for line in lines:
            cells = _cells(line, edges)
            text = cells[cols.description].strip()
            is_payment = _date_run(line, date_cell, is_date) and is_date(cells[cols.date])
            if not is_payment and _NOT_A_PAYMENT_RE.match(text or line.text):
                if _OPENING_RE.match(text or line.text) and balance_in(cells) and not money_in(cells):
                    opening.append(cells)
                gaps.append((current, waiting, None))
                current, waiting, broken = None, [], True
                last_bottom = line.bottom
                continue
            if not is_payment and money_in(cells) and not _crosses(line, edges):
                if current is not None and not waiting and not (
                    money_in(current.cells) or balance_in(current.cells)
                ):
                    # The amounts sit a little lower than the date: the same payment.
                    current.cells = [
                        f"{a} {b}".strip() if not _TIME_ONLY_RE.match(b.strip()) else a
                        for a, b in zip(current.cells, cells, strict=True)
                    ]
                    last_bottom = line.bottom
                    continue
                if balance_in(cells) and payments and not cells[cols.date].strip():
                    # The date is printed once for a day's payments.
                    cells[cols.date] = payments[-1].cells[cols.date]
                    is_payment = True
            if is_payment:
                payment = _Payment(cells, line.top, page)
                if not payments or payments[-1].page != page:
                    text_above_first.append(bool(waiting) and under_heading and not broken)
                    if not waiting or broken:
                        gaps.append((None, waiting, payment))
                    else:
                        gaps.append((payments[-1] if payments else None, waiting, payment))
                else:
                    gaps.append((current, waiting, payment))
                payments.append(payment)
                current, waiting, broken = payment, [], False
                last_bottom = line.bottom
                continue
            far = last_bottom is not None and line.top - last_bottom > 2.5 * height
            if money_in(cells) or balance_in(cells) or _crosses(line, edges) or far:
                gaps.append((current, waiting, None))
                current, waiting, broken = None, [], True
                last_bottom = line.bottom
                if far and text and not (money_in(cells) or balance_in(cells) or _crosses(line, edges)):
                    waiting.append((line.top, text))
                continue
            if text:
                waiting.append((line.top, text))
            last_bottom = line.bottom
        gaps.append((current, waiting, None))

    centred = _text_is_centred(gaps, bool(text_above_first and text_above_first[0]), cols.description)
    for before, texts, after in gaps:
        if not texts:
            continue
        if not centred:
            split = len(texts)
        elif before is None or (after is not None and before.page != after.page):
            split = 0
        else:
            # Centred text has as many lines under the date as over it; where the
            # rows are spaced apart, the space itself says.
            split = len(before.above)
            if after is not None and (cut := _row_break(before, texts, after)) is not None:
                split = cut
        if before is not None:
            before.below += [t for _, t in texts[:split]]
        if after is not None:
            after.above += [t for _, t in texts[split:]]

    rows = [header.row(), *opening[:1]]
    for p in payments:
        cells = list(p.cells)
        cells[cols.description] = "\n".join(t for t in (*p.above, cells[cols.description], *p.below) if t)
        rows.append(cells)
    return rows


def read_rows(
    pages: list[list[Word]],
    read_header: Callable[[Row], Columns | None],
    is_date: Callable[[str], bool],
) -> list[list[Row]]:
    """The payment tables of a statement, a heading row first in each. Pages before
    the first heading (a cover, an advertisement, a summary) hold none; a page
    after it with no heading of its own goes on under the last one."""
    sections: list[_Section] = []
    for words in pages:
        lines = group_lines(words)
        found = find_header(lines, read_header)
        if found is None:
            if sections:
                sections[-1].pages.append((lines, False))
            continue
        header, columns = found
        if not sections or not sections[-1].header.same_place(header):
            sections.append(_Section(header, columns))
        sections[-1].header = header
        sections[-1].pages.append((lines[header.last + 1:], True))
    return [rows for s in sections if (rows := _read_section(s, is_date))]
