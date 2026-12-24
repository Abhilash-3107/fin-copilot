"""Amounts kept from a model that is not on this computer.

Everything sent to it has each amount written as AMOUNT_1, AMOUNT_2 and so on, and what it
writes back has the real thing put in again before anyone sees it. `Hidden` is that
boundary: it wraps a provider, so the loop, the tools and what is stored only ever hold
real figures, and the whole history goes through it each time.

A name stands for a value (a number in a result, closed by default: every one whose key is
not in NOT_MONEY) or for a piece of text exactly as it was written (any number of two or
more digits in any text, unless it is a date, a time or an id). What the person typed is
sent as typed.
"""
from __future__ import annotations

import json
import logging
import re
from collections.abc import Callable, Iterator, Mapping
from dataclasses import replace

from finance_copilot.chat.figures import _COUNTED, _MONTH, NOT_MONEY
from finance_copilot.chat.loop import compact_json
from finance_copilot.chat.types import ChatProvider, Message, Reply, TextDelta, Tool, ToolCall

logger = logging.getLogger(__name__)

MONEY = frozenset({
    "amount", "balance", "balance_after", "before_refunds", "change", "earned", "invested", "kept", "max_amount",
    "money_in", "money_out", "monthly_total", "owed_to_you", "previous", "received", "sent", "spent", "total",
    "total_balance", "total_in", "total_out", "unsorted_out", "unsorted_total", "you_owe", "your_share",
})
# Words in a result that the app or a model wrote, not the person or a bank.
_APP_WORDS = frozenset({"summary", "message", "reason", "no_comparison_because", "link_omits"})
# The arguments that take words, where a name for a text becomes that text again.
_TEXT_ARGUMENTS = frozenset({
    "payee", "text", "note", "name", "category", "categories", "subcategory", "subcategories", "tags",
    "merchant", "pattern", "person", "people", "labels",
})

PROMPT = ("Amounts and other numbers are hidden from you: each is written as a name such as AMOUNT_1. Write that "
          "name, exactly, where the number belongs, and the app shows the person the real one.")
NOT_FOUND = "an amount I could not find"

_SPACE = r"[ \u00a0\u202f]"
_CURRENCY = r"(?:[\u20b9$\u20ac\u00a3\u20a8]|(?<![A-Za-z])(?:Rs|INR|USD|EUR|GBP)(?![A-Za-z])\.?|\u0930\u0941\.?)"
_SCALE = r"(?:thousand|lakhs?|lacs?|crores?|million|hundred|mn|cr|k|l|m)(?![A-Za-z0-9])"
_WORD = (r"(?:rupees?(?![A-Za-z])|rupaye?(?![A-Za-z])|(?:INR|Rs)(?![A-Za-z])\.?"
         r"|\u0930\u0941\u092a(?:\u092f\u0947|\u090f|\u092f\u093e)|/-)")
# A number as a person writes one, with its currency and scale. \d is a digit of any script.
_NUMBER = re.compile(
    rf"(?P<cur>{_CURRENCY}{_SPACE}?(?:[-+\u2212]{_SPACE}?)?)?"
    rf"(?P<n>(?<!\d)\d{{1,3}}(?:{_SPACE}\d{{2,3}})*{_SPACE}\d{{3}}(?!\d)|\d+(?:[.,'\u2019\u066b\u066c]\d+)*)"
    rf"(?P<scale>{_SPACE}?{_SCALE})?(?P<word>{_SPACE}?{_WORD})?", re.IGNORECASE)

# What is no amount: full dates, a month with its year, times and ids.
_Y, _M, _D = r"(?:19|20)\d\d", r"(?:0?[1-9]|1[0-2])", r"(?:0?[1-9]|[12]\d|3[01])"
_DTH = rf"{_D}(?:st|nd|rd|th)?"
_KEPT = re.compile("|".join((
    rf"(?<![\d.,]){_Y}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01])"
    r"(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?)?(?![\d]|[.,]\d)",
    rf"(?<![\d.,]){_D}([./-]){_M}\1(?:19|20)?\d\d(?![\d]|[.,]\d)",
    rf"(?<![\d.,]){_DTH}[ -]{_MONTH},?[ -]?{_Y}(?!\d)",
    rf"(?<![A-Za-z]){_MONTH} {_DTH},? {_Y}(?!\d)",
    rf"(?<![A-Za-z]){_MONTH}[ -]?{_Y}(?!\d|[.,]\d)",
    rf"(?<![\d.,]){_Y}[ -]{_MONTH}(?![A-Za-z])",
    r"(?<![\d.,:])(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?!\d)",
    # A ULID, a UUID or a 32 digit hex id, whose digits are no amount.
    r"(?<![0-9A-Za-z])(?:[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{32})"
    r"(?![0-9A-Za-z])",
)), re.IGNORECASE)
# Kept too in the app's and the model's own words: a day of a month, a financial year, a
# share, and (below) a number followed by what it counts.
_OWN_KEPT = re.compile(
    rf"(?<![\d.,\u20b9]){_DTH}(?: to {_DTH})?[ -]{_MONTH}(?![A-Za-z])|\bFY ?{_Y}(?:[-\u2013]\d\d)?(?!\d)"
    rf"|(?<![\d.,\u20b9])\d+(?:\.\d+)?(?= ?(?:%|percent\b|per cent\b))", re.IGNORECASE)

# A name as it was written somewhere: what numbering has to start after.
_WRITTEN = re.compile(r"(?<![A-Za-z])AMOUNT[_-](\d{1,6})", re.IGNORECASE)
# A name as a model writes it, and what may stand around it.
# Glued to letters only when written exactly: "AMTAMOUNT_1" is how "AMT1200" was sent.
_NAME = r"(?:AMOUNT\\?_|(?<![A-Za-z])AMOUNT[ \u00a0-]{0,2})(?P<n>\d{1,6})"
_MARKS = r"[*_`~]{0,3}"
_BEFORE = rf"(?:{_CURRENCY}|(?<![A-Za-z])rupees?)"
_FILL = re.compile(
    rf"(?P<sign>[-\u2212]?)(?:(?P<cur>{_BEFORE}){_SPACE}{{0,2}})?(?P<open>{_MARKS})(?:(?P<cur2>{_BEFORE}){_SPACE}?)?"
    rf"(?P<sign2>[-\u2212]?){_NAME}"
    rf"(?P<tail>(?P<close>{_MARKS}){_SPACE}?(?:(?P<scale>{_SCALE})|(?P<word>{_WORD})))?", re.IGNORECASE)
_HOLD = 48  # longer than any name with what may stand around it


def money(value: float) -> str:
    """As the app writes rupees: ₹1,23,456, with paise only when there are any."""
    whole, _, paise = f"{abs(value):.2f}".partition(".")
    head, tail = whole[:-3], whole[-3:]
    if head:
        head = re.sub(r"(?<=\d)(?=(?:\d\d)+$)", ",", head)
        tail = f"{head},{tail}"
    sign = "-" if value < 0 else ""
    return f"{sign}\u20b9{tail}" + ("" if paise == "00" else f".{paise}")


def _is_identifier(key: str) -> bool:
    return key in ("id", "currency") or key.endswith(("_id", "_ids"))


class Names:
    """One name for each value or piece of text in a conversation. `entries` is what is
    stored: {n: what AMOUNT_n stands for}."""

    def __init__(self, entries: Mapping = ()):
        self.entries: dict[int, float | str] = {int(n): v for n, v in dict(entries).items()}
        self._of = {v: n for n, v in self.entries.items()}
        self._after = 0

    def reserve(self, text: str) -> None:
        """New names start after any that `text` holds."""
        self._after = max([self._after, *(int(n) for n in _WRITTEN.findall(text))])

    def name(self, entry: float | str) -> str:
        if not isinstance(entry, str):
            entry = round(abs(float(entry)), 2)
        if entry not in self._of:
            n = max([self._after, *self.entries]) + 1
            self.entries[n] = entry
            self._of[entry] = n
        return f"AMOUNT_{self._of[entry]}"

    # --- what is sent ------------------------------------------------------------------

    def hide_text(self, text: str, *, own: bool = False) -> str:
        """`text` with each number in it written as a name. `own` is for words the app or
        the model wrote, where counts and shares stay."""
        self.reserve(text)
        kept = [m.span() for m in _KEPT.finditer(text)]
        if own:
            kept += [m.span() for m in _OWN_KEPT.finditer(text)]
        # A name the person or a bank wrote is text like any other: it must come back as
        # written, not as what that name stands for here.
        found = [] if own else [(m.start(), m.end()) for m in _WRITTEN.finditer(text)]
        kept += found or [m.span() for m in _WRITTEN.finditer(text)]
        for number in _NUMBER.finditer(text):
            start, end = number.span("n")
            marked = number["cur"] or number["scale"] or number["word"]
            if not marked and sum(c.isdigit() for c in number["n"]) < 2:
                continue
            if any(a < end and start < b for a, b in kept):
                continue
            if own and not marked and number["n"].isdigit() and _COUNTED.match(text, end):
                continue
            found.append(number.span())
        out, done = [], 0
        for start, end in sorted(found):
            out.append(text[done:start] + self.name(text[start:end]))
            done = end
        return "".join(out) + text[done:]

    def hide(self, value, key: str = "", *, argument: bool = False):
        """A tool's result, or with `argument` what the model asked it, as JSON values."""
        if isinstance(value, dict):
            return {self.hide_text(k): self.hide(v, k, argument=argument) for k, v in value.items()
                    if argument or k not in ("link", "ref", "number_ends")}
        if isinstance(value, list):
            return [self.hide(v, key, argument=argument) for v in value]
        if isinstance(value, bool) or value is None or _is_identifier(key):
            return value
        if isinstance(value, int | float):
            if key in NOT_MONEY:
                return value
            return ("-" if value < 0 else "") + self.name(value)
        return self.hide_text(value, own=not argument and key in _APP_WORDS)

    # --- what comes back ---------------------------------------------------------------

    def fill(self, text: str) -> str:
        return _FILL.sub(self._filled, text)

    def _filled(self, found: re.Match) -> str:
        n = int(found["n"])
        entry = self.entries.get(n)
        cur = found["cur"] or found["cur2"]
        if entry is None:
            # Prose ("amount 5 times"), or a name the person typed, is left as written.
            if "AMOUNT" not in found[0] or "_" not in found[0] or n <= self._after:
                return found[0]
            logger.warning("chat | an answer named an amount there is none of")
            return NOT_FOUND
        sign = found["sign"] or found["sign2"]
        if isinstance(entry, str):
            before = found[0][:found.start("sign2") - found.start()] + found["sign2"]
            if cur and re.match(_BEFORE, entry, re.IGNORECASE):
                before = found["sign"] + found["open"]
            return before + entry + (found["tail"] or "")
        if found["scale"]:
            return found["open"] + NOT_FOUND + found["close"]
        return found["open"] + ("-" if sign else "") + money(entry) + (found["close"] or "")

    def _texts(self, value: str) -> str:
        """`value` with each name of a text written as that text."""
        def one(found: re.Match) -> str:
            entry = self.entries.get(int(found["n"]))
            return entry if isinstance(entry, str) else found[0]

        return re.sub(_NAME, one, value, flags=re.IGNORECASE)

    def unhide(self, value, path: tuple[str, ...] = ()):
        """A tool's arguments as the model wrote them, with what its names stand for where
        that belongs: a value in an amount filter, a text where words go. Anywhere else a
        name stays, and validation refuses it."""
        if isinstance(value, dict):
            return {self._texts(k): self.unhide(v, (*path, k)) for k, v in value.items()}
        if isinstance(value, list):
            return [self.unhide(v, path) for v in value]
        if not isinstance(value, str):
            return value
        if path[-3:] in (("filter", "amount", "min"), ("filter", "amount", "max")):
            found = _FILL.fullmatch(value.strip())
            entry = found and self.entries.get(int(found["n"]))
            if isinstance(entry, float):
                entry = -entry if found["sign"] or found["sign2"] else entry
                return int(entry) if entry.is_integer() else entry
            return value
        return self._texts(value) if path and path[-1] in _TEXT_ARGUMENTS else value


class Filler:
    """Fills an answer that arrives in pieces: the end of it is held back until no name can
    still be in the middle of arriving."""

    def __init__(self, names: Names):
        self._names = names
        self._held = ""

    def feed(self, piece: str) -> str:
        self._held += piece
        cut = len(self._held) - _HOLD
        if cut <= 0:
            return ""
        for found in _FILL.finditer(self._held):
            if found.start() < cut < found.end():
                cut = found.start()
        out, self._held = self._held[:cut], self._held[cut:]
        return self._names.fill(out)

    def flush(self) -> str:
        out, self._held = self._held, ""
        return self._names.fill(out)


def hide_messages(messages: list[Message], names: Names) -> list[Message]:
    """What is sent in place of `messages`. The system message is the app's own words, with
    the person's names hidden as they were put in (chat/prompt.py)."""
    for message in messages:
        if message.role == "user":
            names.reserve(message.content)
    out = []
    for m in messages:
        calls = tuple(
            ToolCall(c.id, c.name, names.hide(c.arguments, argument=True) if isinstance(c.arguments, dict)
                     else names.hide_text(c.arguments))
            for c in m.tool_calls)
        content = m.content
        if m.role == "system":
            content = f"{content}\n\n{PROMPT}"
        elif m.role == "assistant":
            content = names.hide_text(content, own=True)
        elif m.role == "tool":
            try:
                content = compact_json(names.hide(json.loads(content)))
            except ValueError:
                content = names.hide_text(content)
        out.append(replace(m, content=content, tool_calls=calls))
    return out


def _hidden_grammar(schema, hide: Callable[[str], str]):
    """A grammar offers the ledger's category names, and one could hold an amount."""
    if isinstance(schema, dict):
        return {k: [hide(v) for v in one] if k == "enum" and all(isinstance(v, str) for v in one)
                else _hidden_grammar(one, hide) for k, one in schema.items()}
    if isinstance(schema, list):
        return [_hidden_grammar(v, hide) for v in schema]
    return schema


class Hidden:
    """`provider`, told no amount."""

    def __init__(self, provider: ChatProvider, names: Names):
        self._provider = provider
        self.names = names

    def __getattr__(self, name: str):
        return getattr(self._provider, name)

    def complete(self, messages: list[Message], tools: list[Tool], *, deadline: float) -> Iterator[TextDelta | Reply]:
        sent = hide_messages(messages, self.names)
        tools = [replace(t, grammar=_hidden_grammar(t.grammar, self.names.hide_text)) if t.grammar else t
                 for t in tools]
        filler = Filler(self.names)
        events = self._provider.complete(sent, tools, deadline=deadline)
        try:
            for event in events:
                if isinstance(event, TextDelta):
                    if text := filler.feed(event.text):
                        yield TextDelta(text)
                    continue
                if text := filler.flush():
                    yield TextDelta(text)
                calls = tuple(
                    ToolCall(c.id, c.name, self.names.unhide(c.arguments) if isinstance(c.arguments, dict)
                             else c.arguments)
                    for c in event.tool_calls)
                yield replace(event, text=self.names.fill(event.text), tool_calls=calls)
        except Exception:
            # What was held back is part of what was said before it went wrong.
            if text := filler.flush():
                yield TextDelta(text)
            raise
        finally:
            if close := getattr(events, "close", None):
                close()
