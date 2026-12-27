"""The action registry: every operation a front door (REST, chat, MCP) can offer, by name.

An action is a class with an `Input` and an `Output` (pydantic models) and the methods its
effect calls for, registered with @action:

    @action(name="list_accounts", effect="read", summary="...")
    class ListAccounts:
        class Input(ActionInput): ...
        Output = Result[Facts, Row]

        @staticmethod
        def run(conn, inp) -> Output: ...

A caller needs three things: `actions()` to list them, `get_action(name)` for one (its
`input_schema` is the tool definition a model reads), and `run(conn, name, input)`.

A read has `run` and writes nothing; `run(conn, name, input)` refuses a write, so nothing
can change the ledger by being called as if it were a read.

A write is applied through `finance_copilot.changes`, which records every row it touches,
so it has no preview or inverse of its own to keep in step:

    @action(name="add_note", effect="write", summary="Write a note on one transaction")
    class AddNote:
        class Input(ActionInput):          # plain JSON values: it is stored and run again
            transaction_id: str
            note: str | None = None
        class Output(BaseModel): ...

        @staticmethod
        def apply(conn, inp, change) -> Output:
            ...                            # the checks, then the writes
            change.summary = "Added a note on Blue Tokai"

    out, change_id = changes.apply_now(conn, "add_note", {...})   # change_id None: no change

`apply` runs inside one write transaction with the recorder on. It must not commit
(`write_transaction` inside it joins that transaction), and it raises ActionError to
refuse. Put in it every check that protects the data, so an agent meets it as the
interface does. It also runs for a proposal that is rolled back: with `change.proposing`
set, do nothing outside the database. See actions/write_transactions.py.

Optional, on the same class (all static methods or class attributes):

  AgentInput, from_agent(conn, inp)  what an assistant gives instead of Input, and how it
                                     becomes one (actions/agent.py). Every argument of
                                     either that an assistant sees has a description.

  follow_up(conn, inp, out, change)  work after the commit (embedding, deciding others
                                     again). Writes that belong to the change go inside
                                     `with write_transaction(conn), change.extend(conn):`.
                                     A failure is logged; the change stays.
  after_undo(conn, undone)           work after an undo has committed (changes.Undone).
                                     Machine decisions it writes go inside
                                     `with write_transaction(conn), changes.carrying(conn):`.
  whole = True                       undo everything or nothing.
  check_undo(conn, record)           raise ActionError to refuse an undo. `record.remember`
                                     is what apply or follow_up put in `change.remember`.
  recorded = False                   no rows are logged; then `undo` is required.
  undo(conn, record) -> Undone       instead of the generic undo, inside its transaction.
  undo_until(conn, record)           until when (UTC text), None when it cannot be undone.
  leave_out(inp, ids) -> inp         the input without those transactions, so a person can
                                     untick them on the approval. `change.left_out` then
                                     holds them: follow-up work must leave them alone.
  saves_point = True                 apply saves its own restore point, so the engine
                                     does not save a second one.

A write also says how it is approved (finance_copilot/changes/engine.py, permissions.py):
`tier` "change" (undone row by row), "heavy" (only a restore point brings it back) or
"access" (who may do what); `destructive` (it removes or merges something) and
`idempotent` (asking twice does no more than asking once), which tools tell an agent; and
`always=True` when a standing permission may cover it: a change to something that is there.

An action whose work is not rows of the ledger (deleting everything, the model, access)
sets `outside = True` and, in place of `apply`, has

    describe(conn, inp, change)       the checks, `change.summary` and `change.consequence`.
                                      Writes nothing: this is all a proposal runs.
                                      Every name put into either sentence goes through
                                      `in_summary`: both are read by the person who says yes.
    perform(conn, inp, change) -> Output   the work, after a person approved. It is not
                                      inside a transaction and commits what it writes. It
                                      runs once: nothing runs it again, and it has no undo.
                                      Raise ActionError to refuse; any other failure is
                                      told as "may be only partly done".
"""
from __future__ import annotations

import math
import re
import sqlite3
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, ValidationError, model_validator

from finance_copilot.actions.errors import ActionError
from finance_copilot.db.queries.accounts import MASK

Effect = Literal["read", "write"]
Tier = Literal["change", "heavy", "access"]

_METHODS: dict[str, tuple[str, ...]] = {
    "read": ("run",),
    "write": ("apply",),
}


class ActionInput(BaseModel):
    """Base of every action's Input. An argument that does not exist is refused: a
    misspelt filter that was ignored would answer a wider question with total confidence."""

    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="after")
    def _finite_numbers(self):
        """No Infinity and no NaN, however deep: they are no amount, and an answer or a
        stored change that holds one cannot be written as JSON."""
        _refuse_unfinite(self, "input")
        return self


def _refuse_unfinite(value: Any, where: str) -> None:
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError(f"{where} has to be an ordinary number")
    if isinstance(value, BaseModel):
        value = value.__dict__
    if isinstance(value, dict):
        for key, inner in value.items():
            _refuse_unfinite(inner, str(key))
    elif isinstance(value, (list, tuple, set)):
        for inner in value:
            _refuse_unfinite(inner, where)


@dataclass(frozen=True)
class Action:
    name: str
    summary: str
    effect: Effect
    handler: type
    tier: Tier | None = None  # None only for reads (a test holds every write to that)
    destructive: bool | None = None
    idempotent: bool | None = None
    always: bool = False  # may a standing permission cover it?

    @property
    def outside(self) -> bool:
        return getattr(self.handler, "outside", False)

    @property
    def chat_only(self) -> bool:
        """It needs the app's chat on the screen, so no other front door has it."""
        return getattr(self.handler, "chat_only", False)

    @property
    def can_leave_out(self) -> bool:
        return getattr(self.handler, "leave_out", None) is not None

    @property
    def input_model(self) -> type[BaseModel]:
        return self.handler.Input

    @property
    def output_model(self) -> type[BaseModel]:
        return self.handler.Output

    @property
    def agent_input_model(self) -> type[BaseModel]:
        """What an assistant gives: `AgentInput` when the action's own Input is made for a
        screen, and then `from_agent(conn, inp)` turns it into one, fixing ids then."""
        return getattr(self.handler, "AgentInput", self.handler.Input)

    @property
    def input_schema(self) -> dict[str, Any]:
        return schema_of(self.input_model)

    @property
    def output_schema(self) -> dict[str, Any]:
        return _untitled(self.output_model.model_json_schema(mode="serialization"))


def schema_of(model: type[BaseModel]) -> dict[str, Any]:
    return _untitled(model.model_json_schema())


def _untitled(schema: Any) -> Any:
    """The schema without the titles pydantic makes up from the names: a model pays for
    every word of a tool definition and they say nothing new. A property that is itself
    called "title" holds a schema, not text, and stays."""
    if isinstance(schema, dict):
        return {k: _untitled(v) for k, v in schema.items() if not (k == "title" and isinstance(v, str))}
    if isinstance(schema, list):
        return [_untitled(v) for v in schema]
    return schema


_registry: dict[str, Action] = {}

# Nine digits or more in a row can be an account number (a printed line, a name the user
# typed). A change's summary is kept for a year, so only the last four stay, written as
# the app writes an account number.
_LONG_NUMBER = re.compile(r"\d{5,}(\d{4})")


def mask_numbers(text: str) -> str:
    """`text` with any run that can be an account number cut to its last four."""
    return _LONG_NUMBER.sub(f"{MASK}\\1", text)


NAME_LENGTH = 60
FACT_LENGTH = 200
SUMMARY_LENGTH = 300

# A name is printed by a bank or typed by someone, and it is read back by the person who
# approves and by a model. What nobody can see is taken out of it: control, direction and
# zero-width characters (all of Unicode's Cc, Cf, Cs and Co), the fillers that draw as
# nothing, the tag characters and the extra variation selectors. Kept, because ordinary
# text needs them: the Arabic number signs, a joiner between two characters that are not
# ASCII (an emoji family, an Indic or Persian word) or after a virama, and the one
# variation selector that follows an emoji. None of those can hold a message.
_JOINERS = "\u200c\u200d"
_VISIBLE_FORMAT = frozenset("\u0600\u0601\u0602\u0603\u0604\u0605\u06dd\u0890\u0891\u08e2")
_BLANK = re.compile(
    "[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2065\u2800\u3164\ufe00-\ufe0d\uffa0\ufff0-\ufff8"
    "\U000e0000-\U000e0fff]")
_VIRAMA = 9  # the combining class


def _emoji_base(c: str) -> bool:
    return not c.isascii() and unicodedata.category(c)[0] in "SP"


def readable(text: str) -> str:
    """`text` whole, with what cannot be seen taken out. Lines and tabs stay."""
    return "".join(part if part in ("\n", "\t") else _visible(part) for part in re.split("([\n\t])", text))


def spelled(text: str) -> str:
    """`text` with what cannot be told apart by eye written out: for showing two values
    that would otherwise read the same."""
    return "".join(
        "\u2423" if c == " " else "\u21b5" if c == "\n"
        else f"[U+{ord(c):04X}]" if not c.isprintable() or _BLANK.match(c) or c == "\ufe0f" else c
        for c in text)


def _visible(text: str) -> str:
    text = "".join(
        c for c in _BLANK.sub("", text)
        if c in _JOINERS or c in _VISIBLE_FORMAT or unicodedata.category(c) not in ("Cc", "Cf", "Cs", "Co"))

    def letter(c: str) -> bool:  # something a joiner can join
        return not (c.isascii() or c.isdigit() or c in _JOINERS)

    out: list[str] = []
    for i, c in enumerate(text):
        before, after = out[-1] if out else " ", text[i + 1] if i + 1 < len(text) else " "
        if c in _JOINERS:
            if not (letter(before) and (letter(after) or unicodedata.combining(before) == _VIRAMA)):
                continue
        elif c == "\ufe0f" and not (_emoji_base(before) or (before in "0123456789#*" and after == "\u20e3")):
            continue
        out.append(c)
    return "".join(out)


def clean_text(text: str, limit: int | None = NAME_LENGTH, *, mask: bool = True) -> str:
    """`text` as it may be shown: what cannot be seen taken out, on one line, account
    numbers masked (unless told not to), at most `limit` characters with an ellipsis."""
    # Lines and tabs become spaces before the rest of the control characters go.
    text = " ".join(_visible(" ".join(text.split())).split())
    if mask:
        text = mask_numbers(text)
    if limit is not None and len(text) > limit:
        text = text[: limit - 1].rstrip(" " + _JOINERS) + "\u2026"
    return text


# What would let a name read as a sentence of the summary it stands in.
_SENTENCE = re.compile(r"[.!?\u2026]\s|[:\uff1a\u3002\uff01\uff1f]")


# Every mark that could pass for the end of a quoted name.
_QUOTES = re.compile('["\u00ab\u00bb\u02ba\u02ee\u201c\u201d\u201e\u201f\u2033\u2036\u3003\u301d\u301e\u301f\uff02]')


def quoted(text: str) -> str:
    """`text` in quotes, with nothing inside that could close them."""
    said = _QUOTES.sub("'", text)
    return f'"{said}"'


def in_summary(name: str | None, limit: int | None = NAME_LENGTH, *, mask: bool = True) -> str:
    """A name as a summary says it: cleaned, and in quotes when it could read as part of
    the sentence around it: it holds the end of a sentence, a comma or a quote mark, or it
    is more than four words."""
    name = clean_text(name or "", limit, mask=mask)
    if _SENTENCE.search(name) or "," in name or _QUOTES.search(name) or len(name.split()) > 4:
        return quoted(name)
    return name


def _with_masked_text(method: Callable) -> Callable:
    def masked(conn, inp, change):
        out = method(conn, inp, change)
        # An action that names a file says so: the person must see which one, digits and
        # all, and it has checked that nothing in the path is hidden.
        if change.verbatim:
            return out
        # Whatever an action put together, the whole of it is cleaned once more.
        change.summary = clean_text(change.summary, SUMMARY_LENGTH)
        change.consequence = clean_text(change.consequence, None)
        return out

    return masked


def action(
    *, name: str, effect: Effect, summary: str, tier: Tier | None = None, destructive: bool | None = None,
    idempotent: bool | None = None, always: bool = False,
) -> Callable[[type], type]:
    """Register the decorated class as the action `name`."""

    def register(handler: type) -> type:
        if name in _registry:
            raise ValueError(f"action {name!r} is already registered")
        for model in ("Input", "Output"):
            found = getattr(handler, model, None)
            if not (isinstance(found, type) and issubclass(found, BaseModel)):
                raise TypeError(f"action {name!r} needs a pydantic {model}")
        outside = effect == "write" and getattr(handler, "outside", False)
        methods = ("describe", "perform") if outside else _METHODS[effect]
        for method in methods:
            if not callable(getattr(handler, method, None)):
                raise TypeError(f"action {name!r} ({effect}) needs {method}()")
        if not getattr(handler, "recorded", True) and not callable(getattr(handler, "undo", None)):
            raise TypeError(f"action {name!r} records nothing, so it needs its own undo()")
        if always and (tier != "change" or outside):
            raise TypeError(f"action {name!r}: only a plain change can be allowed for good")
        if effect == "write":
            for method in methods:
                setattr(handler, method, staticmethod(_with_masked_text(getattr(handler, method))))
        _registry[name] = Action(
            name=name, summary=summary, effect=effect, handler=handler, tier=tier, destructive=destructive,
            idempotent=idempotent, always=always)
        return handler

    return register


def actions() -> list[Action]:
    """Every registered action, by name."""
    return [_registry[name] for name in sorted(_registry)]


def get_action(name: str) -> Action:
    try:
        return _registry[name]
    except KeyError:
        raise ActionError("unknown_action", f"There is no action called {name!r}.") from None


def parse_input(found: Action, data: BaseModel | dict | None) -> BaseModel:
    """`data` as the action's Input, or an ActionError naming each argument that is wrong."""
    return validate(found.input_model, data)


def validate(model: type[BaseModel], data: BaseModel | dict | None) -> BaseModel:
    if isinstance(data, model):
        return data
    try:
        return model.model_validate(data or {})
    except ValidationError as e:
        problems = "; ".join(
            f"{'.'.join(str(part) for part in err['loc']) or 'input'}: {err['msg'].removeprefix('Value error, ')}"
            for err in e.errors()
        )
        raise ActionError("invalid_input", problems) from None


def run(conn: sqlite3.Connection, name: str, data: BaseModel | dict | None = None) -> BaseModel:
    """Run a read action and return its Output. Raises ActionError.

    The whole read sees one state of the ledger: a write that lands between the totals and
    the rows would otherwise make them disagree."""
    found = get_action(name)
    if found.effect != "read":
        raise TypeError(f"{name} writes, so it cannot be run as a read")
    inp = parse_input(found, data)
    if conn.in_transaction:
        return found.handler.run(conn, inp)
    conn.execute("BEGIN")
    try:
        return found.handler.run(conn, inp)
    finally:
        conn.rollback()
