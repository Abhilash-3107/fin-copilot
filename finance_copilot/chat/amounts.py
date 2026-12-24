"""Amounts kept from a model that is not on this computer.

Everything sent to it has each amount written as AMOUNT_1, AMOUNT_2 and so on, and what it
writes back has the real figures put in again before anyone sees it. `Hidden` is that
boundary: it wraps a provider, so the loop, the tools and what is stored only ever hold
real figures, and the whole history goes through it each time.

Closed by default: a number in a result is an amount unless its key is in NOT_MONEY. In
text (notes, names, bank lines, messages, the model's own earlier answers) figures.py says
what is an amount. What the person typed is sent as typed.
"""
from __future__ import annotations

import json
import logging
import re
from collections.abc import Iterable, Iterator
from dataclasses import replace

from finance_copilot.chat.figures import numbers
from finance_copilot.chat.loop import compact_json
from finance_copilot.chat.types import ChatProvider, Message, Reply, TextDelta, Tool, ToolCall

logger = logging.getLogger(__name__)

# The numbers in what the tools answer (and are asked) that are not money: counts, days of a
# month, a year, and a share. A test holds every number the tools can answer to one of the
# two lists, and only the first changes what is sent.
NOT_MONEY = frozenset({
    "count", "more", "groups", "statements", "transactions", "payments", "unsorted", "guessed", "skipped",
    "waiting", "questions", "to_confirm", "days_left", "usual_day", "times_sorted", "monthly_count",
    "your_rules", "remembered_payees", "small_payment_rules", "kept_rate",
    "limit", "financial_year",  # asked, never answered
})
MONEY = frozenset({
    "amount", "balance", "balance_after", "before_refunds", "change", "earned", "invested", "kept", "max_amount",
    "money_in", "money_out", "monthly_total", "owed_to_you", "previous", "received", "sent", "spent", "total",
    "total_balance", "total_in", "total_out", "unsorted_out", "unsorted_total", "you_owe", "your_share",
})

PROMPT = ("Amounts are hidden from you: each is written as a name such as AMOUNT_1. Write that name, exactly, "
          "where the amount belongs, and the app shows the person the real figure.")
NOT_FOUND = "an amount I could not find"

_CURRENCY = r"(?:\u20b9|\bRs\.?|\bINR)[ \u00a0]?"
_NAME = re.compile(rf"(?:{_CURRENCY})?([-\u2212]?)(?:{_CURRENCY})?AMOUNT\\?_(\d+)")
# The end of a piece that could be the start of a name, held until the next piece says.
_STARTED = r"(?:\u20b9|\bR(?:s\.?)?|\bI(?:N(?:R)?)?)[ \u00a0]?"
_UNFINISHED = re.compile(
    rf"(?:{_STARTED})?[-\u2212]?(?:{_STARTED})?(?:A(?:M(?:O(?:U(?:N(?:T(?:\\?(?:_\d*)?)?)?)?)?)?)?)?$")
_TYPED = re.compile(r"AMOUNT\\?_(\d+)")
# A ULID or a UUID, whose digits are no amount. Ids in results are known by their keys.
_ID = re.compile(r"\b(?:[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{32})\b")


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
    return key in ("id", "number_ends", "currency") or key.endswith(("_id", "_ids"))


class Names:
    """One name for each value in a conversation. `values` is what is stored: the amount at
    place n is AMOUNT_{n+1}. A place is None where the person typed that name themselves,
    so that it never comes to mean an amount."""

    def __init__(self, values: Iterable[float | None] = ()):
        self.values = list(values)
        self._of = {v: n for n, v in enumerate(self.values, 1) if v is not None}
        self.typed: set[int] = set()

    def keep_free(self, text: str) -> None:
        self.typed.update(int(n) for n in _TYPED.findall(text))

    def name(self, value: float) -> str:
        value = round(abs(float(value)), 2)
        if value not in self._of:
            while len(self.values) + 1 in self.typed:
                self.values.append(None)
            self.values.append(value)
            self._of[value] = len(self.values)
        return f"AMOUNT_{self._of[value]}"

    def knows(self, value: float) -> bool:
        return round(abs(value), 2) in self._of

    # --- what is sent ------------------------------------------------------------------

    def hide_text(self, text: str) -> str:
        """`text` with each amount in it written as its name."""
        text = _TYPED.sub(lambda m: f"AMOUNT-{m[1]}", text)  # a note cannot name an amount
        ids = [m.span() for m in _ID.finditer(text)]
        out, end = [], 0
        for figure in numbers(text):
            stop = figure.start + len(figure.text)
            if figure.kind == "percent" or any(a <= figure.start < b for a, b in ids):
                continue
            # A bare number is an amount when it is one already known.
            if figure.kind == "plain" and not (figure.value >= 10 and self.knows(figure.value)):
                continue
            minus = "-" if re.match(r"\D*[-\u2212]", figure.text) else ""
            out.append(text[end:figure.start] + minus + self.name(figure.value))
            end = stop
        return "".join(out) + text[end:]

    def hide(self, value, key: str = ""):
        """A tool's result or arguments, as JSON values."""
        if isinstance(value, dict):
            return {self.hide_text(k): self.hide(v, k) for k, v in value.items() if k not in ("link", "ref")}
        if isinstance(value, list):
            return [self.hide(v, key) for v in value]
        if isinstance(value, bool) or value is None or _is_identifier(key):
            return value
        if isinstance(value, int | float):
            if key in NOT_MONEY:
                return value
            return ("-" if value < 0 else "") + self.name(value)
        return self.hide_text(value)

    # --- what comes back ---------------------------------------------------------------

    def fill(self, text: str) -> str:
        def one(found: re.Match) -> str:
            n = int(found[2])
            value = self.values[n - 1] if 0 < n <= len(self.values) else None
            if value is None:
                if n in self.typed:
                    return found[0]
                logger.warning("chat | an answer named an amount there is none of")
                return NOT_FOUND
            return ("-" if found[1] else "") + money(value)

        return _NAME.sub(one, text)

    def unhide(self, value):
        """A tool's arguments as the model wrote them, with numbers where it named them."""
        if isinstance(value, dict):
            return {self.fill(k): self.unhide(v) for k, v in value.items()}
        if isinstance(value, list):
            return [self.unhide(v) for v in value]
        if not isinstance(value, str):
            return value
        if found := _NAME.fullmatch(value.strip()):
            n = int(found[2])
            if 0 < n <= len(self.values) and (number := self.values[n - 1]) is not None:
                number = -number if found[1] else number
                return int(number) if number.is_integer() else number
        return self.fill(value)


class Filler:
    """Fills an answer that arrives in pieces, a name split over two of them included."""

    def __init__(self, names: Names):
        self._names = names
        self._held = ""

    def feed(self, piece: str) -> str:
        self._held += piece
        cut = _UNFINISHED.search(self._held).start()
        out, self._held = self._held[:cut], self._held[cut:]
        return self._names.fill(out)

    def flush(self) -> str:
        out, self._held = self._held, ""
        return self._names.fill(out)


def _content(message: Message, names: Names) -> str:
    if message.role == "tool":
        try:
            result = json.loads(message.content)
        except ValueError:
            return names.hide_text(message.content)
        return compact_json(names.hide(result))
    return message.content if message.role == "user" else names.hide_text(message.content)


def hide_messages(messages: list[Message], names: Names) -> list[Message]:
    for message in messages:
        if message.role == "user":
            names.keep_free(message.content)

    def pass_over() -> list[Message]:
        out = []
        for m in messages:
            calls = tuple(
                ToolCall(c.id, c.name, names.hide(c.arguments) if isinstance(c.arguments, dict)
                         else names.hide_text(c.arguments))
                for c in m.tool_calls)
            content = _content(m, names)
            if m.role == "system":
                content = f"{content}\n\n{PROMPT}"
            out.append(replace(m, content=content, tool_calls=calls))
        return out

    pass_over()  # first, so that a bare number is known wherever its amount is written
    return pass_over()


def _hidden_grammar(schema, names: Names):
    """A grammar offers the ledger's category names, and one could hold an amount."""
    if isinstance(schema, dict):
        return {k: [names.hide_text(v) for v in one] if k == "enum" and all(isinstance(v, str) for v in one)
                else _hidden_grammar(one, names) for k, one in schema.items()}
    if isinstance(schema, list):
        return [_hidden_grammar(v, names) for v in schema]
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
        tools = [replace(t, grammar=_hidden_grammar(t.grammar, self.names)) if t.grammar else t for t in tools]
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
                             else self.names.fill(c.arguments))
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
