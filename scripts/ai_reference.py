"""Write docs/ai-reference.md: every prompt in full and every tool a model is offered.

    uv run python scripts/ai_reference.py           # write the page and the kept texts
    uv run python scripts/ai_reference.py --check   # exit 1 when a committed one is stale

After a change to wording or to a tool, the one thing to do is run it. It also writes
finance_copilot/tests/fixtures/prompts/: assembled texts the page does not show, kept whole
so that a change to what a model is sent is seen in review.

Nothing about a tool is typed here. Names, descriptions, inputs and outputs come from the
action registry as a model is sent them; what a tool runs is read from the source of its
handler. Only where each prompt is used is said below.
"""
from __future__ import annotations

import argparse
import ast
import importlib
import inspect
import os
import sqlite3
import sys
import tempfile
from datetime import date
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
# The page is about the code: no .env and nobody's data folder may change it.
os.environ["FC_IGNORE_DOTENV"] = "1"
os.environ.setdefault("FC_DATA_DIR", tempfile.gettempdir())

from pydantic import ValidationError

from finance_copilot import prompts
from finance_copilot.actions import Period, Result, TransactionFilter, agent, ask, get_action
from finance_copilot.actions.filters import AmountRange
from finance_copilot.assistant import server
from finance_copilot.changes import permissions
from finance_copilot.chat import amounts, asked, fit, loop, turn
from finance_copilot.chat import tools as chat_tools
from finance_copilot.chat.prompt import facts, note, system_prompt
from finance_copilot.chat.providers import common, constrained
from finance_copilot.chat.types import Message
from finance_copilot.db.connection import init_db
from finance_copilot.pipeline import llm

PAGE = ROOT / "docs" / "ai-reference.md"
PACKAGE = "finance_copilot"
ACTIONS = f"{PACKAGE}.actions"
COMMAND = "uv run python scripts/ai_reference.py"
KEPT = ROOT / "finance_copilot" / "tests" / "fixtures" / "prompts"

# The files of finance_copilot/prompts/, grouped by who reads them, in the order sent.
PROMPTS = (
    (
        "The chat",
        "The system message is, in this order: `chat_intro`; the months, accounts and categories "
        "of the ledger (put together in `chat/prompt.py`); one paragraph of `conduct` and `chat_rules`; "
        "`chat_hidden_amounts` when amounts are hidden; and, for a model held to a grammar, the instructions and tool list "
        "further down. It is written from what held when the conversation started, and stays as "
        "it was. What has changed since is said in front of the next question, under `chat_note`.",
        (
            ("chat_intro", "Opens the chat's system message (`chat/prompt.py`)."),
            ("conduct", "Told to every assistant: the chat, and programs connected over MCP (`assistant/conduct.py`)."),
            ("chat_rules", "Follows `conduct` in the chat (`chat/prompt.py`)."),
            ("chat_greeting", "The whole system message when a conversation opens with only a greeting; no tools go "
                              "with it (`chat/turn.py`)."),
            ("chat_note", "Opens the note in front of a question when something has changed (`chat/prompt.py`)."),
            ("chat_only_answers", "In that note, once a conversation is set to \"Only answers\"."),
            ("chat_changes_allowed", "In that note, once it is switched back."),
            (
                "chat_hidden_amounts",
                "Added when the model is an online one and \"Hide amounts from an online model\" is on, in a conversation "
                "and in the model check (`chat/amounts.py`).",
            ),
        ),
    ),
    (
        "Outside assistants (MCP)",
        "The server's instructions are `assistant_instructions` with `conduct` in it.",
        (("assistant_instructions", "The MCP server's instructions (`assistant/server.py`)."),),
    ),
    (
        "The sorting model",
        "All in `pipeline/llm.py`. The system message is `sorting_system`. The question holds, "
        "when there are any, similar transactions with `sorting_examples` under them, then the "
        "transaction and the category list, then `sorting_closing`.",
        (
            ("sorting_system", "The system message of every sorting request."),
            ("sorting_examples", "Under the similar transactions, when there are any."),
            ("sorting_closing", "Ends every sorting question."),
            ("sorting_retry", "Sent after an answer that could not be read as JSON."),
        ),
    ),
)


# --- assembled texts -------------------------------------------------------------------
# Built by the functions the app sends them with, from the invented data below. Nothing
# here is anybody's, and the date is fixed, so the same code writes the same text.

TODAY = date(2026, 5, 5)
CATEGORIES = ["Food & Dining > Food Delivery", "Food & Dining > Groceries", "Miscellaneous", "Transport"]


def _ledger(*, empty: bool = False) -> sqlite3.Connection:
    """The app's own tables and default categories, with one account and one payment.
    The account's name holds a number, so that hiding amounts shows."""
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    init_db(conn)
    if empty:
        return conn
    conn.execute("INSERT INTO accounts (id, bank_name, account_ref, name) "
                 "VALUES ('acc_1', 'kotak', 'XXXXXXXX0001', 'Saving for 50000 trip')")
    conn.execute(
        "INSERT INTO statements (id, bank_name, parser_version, statement_month, account_id, printed_start, "
        "printed_end) VALUES ('st_1', 'kotak', '1', '2026-04', 'acc_1', '2026-04-01', '2026-04-30')")
    conn.execute(
        "INSERT INTO transactions (id, statement_id, txn_date, amount, debit_credit, raw_description) "
        "VALUES ('tx_1', 'st_1', '2026-04-03', 250, 'debit', 'CARD CORNER STALL')")
    return conn


def _txn(raw: str, debit_credit: str = "debit") -> dict:
    return {"id": "tx_1", "txn_date": "2026-04-03", "amount": 250.0, "debit_credit": debit_credit,
            "raw_description": raw, "upi_meta": None}


def _similar(raw: str, category: str, subcategory: str | None, merchant: str | None) -> dict:
    return {"txn_date": "2026-03-02", "amount": 199.0, "debit_credit": "debit", "raw_description": raw,
            "upi_note": None, "category": category, "subcategory": subcategory, "merchant": merchant}


SIMILAR = [
    _similar("CARD CORNER STALL", "Food & Dining", "Cafe & Snacks", "Corner Stall"),
    _similar("CARD NORTH FUELS", "Transport", None, None),
]


def _hidden_system_message() -> str:
    names = amounts.Names()
    system = system_prompt(_ledger(), TODAY, names.hide_text)
    return amounts.hide_messages([Message("system", system)], names)[0].content


def examples() -> list[tuple[str, str]]:
    """The assembled texts the page shows."""
    return [
        ("A chat's system message", system_prompt(_ledger(), TODAY)),
        ("The same with amounts hidden", _hidden_system_message()),
        (
            "A sorting question, with similar transactions",
            llm._build_fewshot_user_prompt(_txn("CARD CORNER STALL"), CATEGORIES, SIMILAR, "Food & Dining", 1),
        ),
    ]


def _note() -> str:
    """A note that says everything it can."""
    now = facts(_ledger(), TODAY, answers_only=True)
    before = {"today": "2026-05-04", "months": ["2026-04", "2026-03"], "accounts": [],
              "categories": [["Old", ["Older"]], *now["categories"][1:]], "answers_only": False}
    return note(before, now)


def kept() -> dict[str, str]:
    """The assembled texts that differ from those, by the file each is kept in."""
    return {
        "mcp_instructions": server.INSTRUCTIONS,
        "chat_note": _note(),
        "chat_system_empty": system_prompt(_ledger(empty=True), TODAY),
        "sorting_user": llm._build_user_prompt(_txn("CARD CORNER STALL"), CATEGORIES),
        "sorting_user_no_catch_all": llm._build_user_prompt(_txn("CARD X", "credit"), ["Transport"]),
        "sorting_user_examples_no_majority": llm._build_fewshot_user_prompt(
            _txn("CARD CORNER STALL"), CATEGORIES, SIMILAR),
    }


# Fixed replies kept in a constant: when a model reads each, and its words.
REPLIES = (
    ("A call of a tool that is not to be called now", "chat/loop.py", loop._NOT_ALLOWED),
    ("A change asked for in an \"Only answers\" conversation", "chat/turn.py", turn._ONLY_ANSWERS),
    ("A change of an earlier turn that there is no record of any more", "chat/asked.py", asked._GONE),
    ("On a `search_payments` result that does not show every row, when changes are offered", "chat/tools.py",
     chat_tools._REACH),
    ("A change made at once because it is always allowed", "chat/tools.py", chat_tools._ALLOWED.format("<id>")),
    ("After a question is asked of the person", "actions/ask.py", ask._ASKED),
    ("Added when `confirm_guess` is refused because a transaction has no real guess", "chat/tools.py",
     chat_tools._ASK_THEM),
    ("No restore point could be saved", "actions/agent.py", agent._NO_POINT),
    ("The ledger is busy", "actions/agent.py", agent._BUSY),
    ("The disk is full", "actions/agent.py", agent._DISK_FULL),
    ("A failure the app has no words for", "actions/agent.py", agent._FAILED),
    ("Added to an answer cut off at its length limit, and sent back with it later", "chat/providers/common.py",
     common.CUT_OFF.strip()),
)


def _assembled_section() -> list[str]:
    lines = [
        "## Assembled examples",
        "",
        "Invented data, put together by the functions the app uses.",
        "",
    ]
    for title, text in examples():
        lines += [f"### {title}", "", *_fenced(text)]
    return lines


def _replies_section() -> list[str]:
    lines = ["## Fixed replies", "", "Words the app gives a model while it works, besides what tools find.", ""]
    for when, where, words in REPLIES:
        lines += [f"{when} (`{where}`):", "", *_fenced(words)]
    return lines + [
        "Left out, because each is written in the line that sends it:",
        "",
        "- `chat/loop.py`: a reply that could not be read, a tool that does not exist, arguments that are not "
        "complete, a tool that failed, too many calls at once, and a turn that ended before a call was run.",
        "- `chat/amounts.py`, `Names.refusal`: a hidden amount's name used where it cannot be.",
        "- `actions/agent.py`, `_message` and `_write`: what a change that waits, was made or changed nothing "
        "answers.",
        "- `chat/asked.py`, `outcome`: how an earlier change stands now, put together from the change.",
        "- Each refusal an action raises (`ActionError`, in `actions/`), and the argument errors that "
        "validation writes.",
        "- `assistant/server.py`: what an outside assistant is told when it is refused.",
        "",
    ]


# --- what a tool runs ------------------------------------------------------------------


def _short(found) -> str:
    return f"{found.__module__.removeprefix(PACKAGE + '.')}.{found.__qualname__}"


def _source(module: str) -> dict[str, ast.AST]:
    """Every function of a module, by qualified name."""
    if module not in _SOURCES:
        found: dict[str, ast.AST] = {}

        def index(body, prefix: str) -> None:
            for node in body:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    found[prefix + node.name] = node
                elif isinstance(node, ast.ClassDef):
                    index(node.body, f"{prefix}{node.name}.")

        index(ast.parse(inspect.getsource(importlib.import_module(module))).body, "")
        _SOURCES[module] = found
    return _SOURCES[module]


_SOURCES: dict[str, dict[str, ast.AST]] = {}


def _method(cls: type, name: str) -> tuple[str, str] | None:
    """(module, qualified name) of the function behind cls.name. The registry wraps a
    write's methods, so the source is asked first and the object only when the class takes
    the method from another one."""
    if f"{cls.__qualname__}.{name}" in _source(cls.__module__):
        return cls.__module__, f"{cls.__qualname__}.{name}"
    value = inspect.getattr_static(cls, name, None)
    value = getattr(value, "__func__", value)
    if not inspect.isfunction(value):
        return None
    if "<locals>" in value.__qualname__:
        raise LookupError(f"the source of {cls.__qualname__}.{name} cannot be found")
    return value.__module__, value.__qualname__


def _models(annotation, seen: set[type]) -> None:
    """The models of this package's actions that a type holds, however deep."""
    from typing import get_args

    from pydantic import BaseModel

    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        if annotation in seen or not annotation.__module__.startswith(ACTIONS):
            return
        seen.add(annotation)
        for field in annotation.model_fields.values():
            _models(field.annotation, seen)
    for inner in get_args(annotation):
        _models(inner, seen)


def _bound_here(node: ast.AST) -> set[str]:
    """Names the function makes for itself, which are not the module's."""
    out = set()
    for one in ast.walk(node):
        if isinstance(one, ast.arg):
            out.add(one.arg)
        elif isinstance(one, ast.Name) and isinstance(one.ctx, ast.Store):
            out.add(one.id)
    return out


def _imports(node: ast.AST) -> dict[str, object]:
    """What the function imports for itself."""
    out: dict[str, object] = {}
    for one in ast.walk(node):
        if isinstance(one, ast.ImportFrom) and one.module and one.module.startswith(PACKAGE):
            module = importlib.import_module(one.module)
            for alias in one.names:
                value = getattr(module, alias.name, None)
                if value is None:
                    value = importlib.import_module(f"{one.module}.{alias.name}")
                out[alias.asname or alias.name] = value
    return out


def reached(handler: type, *names: str) -> list[str]:
    """The app's functions that the handler's methods `names` come to, outside the actions
    themselves. Helpers of the actions are walked into; anything else is named and left.
    A function counts when it is mentioned at all, so one handed to another to be called,
    or imported inside a function, is counted.

    It reads source and runs nothing, so it has limits. It does not see a function looked
    up by its name in a string or out of a dict or list, or a method called on an object it
    was handed (a change, a connection), except a method of a model the action takes. And
    it does not follow what an app function outside the actions calls in its turn."""
    models: set[type] = set()
    for attribute in ("Input", "AgentInput"):
        _models(getattr(handler, attribute, None), models)
    queue = [at for name in names if (at := _method(handler, name)) is not None]
    walked: set[tuple[str, str]] = set()
    found: set[str] = set()
    methods: set[str] = set()  # attribute names that could be methods of a model

    def take(value) -> None:
        if inspect.ismethod(value):
            value = value.__func__
        if isinstance(value, type):
            if value.__module__.startswith(ACTIONS):
                _models(value, models)
            return
        if not callable(value):
            return
        value = inspect.unwrap(value)
        if not inspect.isfunction(value) or not value.__module__.startswith(PACKAGE):
            return
        if value.__module__.startswith(ACTIONS):
            queue.append((value.__module__, value.__qualname__))
        else:
            found.add(_short(value))

    while queue:
        while queue:
            module, qualname = at = queue.pop()
            if at in walked:
                continue
            walked.add(at)
            # A function inside a function is read with the one that holds it.
            node = _source(module)[qualname.split(".<locals>")[0]]
            imports = _imports(node)
            globals_ = vars(importlib.import_module(module))
            local = _bound_here(node) - set(imports)

            def resolve(expr, imports=imports, globals_=globals_, local=local):
                if isinstance(expr, ast.Name):
                    if expr.id in imports:
                        return imports[expr.id]
                    return None if expr.id in local else globals_.get(expr.id)
                if isinstance(expr, ast.Attribute):
                    base = resolve(expr.value)
                    if base is None:
                        return None
                    if isinstance(base, type):
                        if not base.__module__.startswith(PACKAGE):
                            return None
                        if at_method := _method(base, expr.attr):
                            if at_method[0].startswith(ACTIONS):
                                queue.append(at_method)
                                return None
                    elif not (inspect.ismodule(base) and base.__name__.startswith(PACKAGE)
                              or type(base).__module__.startswith(PACKAGE)):
                        return None
                    return getattr(base, expr.attr, None)
                return None

            for one in ast.walk(node):
                if isinstance(one, ast.Name) and isinstance(one.ctx, ast.Load):
                    take(resolve(one))
                elif isinstance(one, ast.Attribute):
                    methods.add(one.attr)
                    take(resolve(one))
        # `inp.filter.query(conn)`: a method of a model the function holds.
        for model in list(models):
            for name in methods:
                value = vars(model).get(name)
                if inspect.isfunction(value) and (model.__module__, value.__qualname__) not in walked:
                    queue.append((model.__module__, value.__qualname__))
    return sorted(found)


def _runs(handler: type, *names: str) -> list[str]:
    """What a call of a tool comes to. Every tool works through the app, so none found means
    the walk has lost its way, and the page would say something untrue."""
    found = reached(handler, *names)
    if not found:
        raise LookupError(f"{handler.__name__} comes to no function of the app: see reached() in {Path(__file__).name}")
    return found


def follow_up_words(handler: type) -> str | None:
    at = _method(handler, "follow_up")
    if at is None:
        return None
    words = ast.get_docstring(_source(at[0])[at[1]])
    if not words:
        raise LookupError(f"{at[1]} has to say in its docstring what it does: the reference prints it")
    return " ".join(words.split())


# --- schemas ---------------------------------------------------------------------------


def _deref(schema: dict, defs: dict) -> dict:
    while "$ref" in schema:
        rest = {k: v for k, v in schema.items() if k != "$ref"}
        schema = {**defs[schema["$ref"].rsplit("/", 1)[-1]], **rest}
    return schema


def _type(schema: dict, defs: dict) -> str:
    schema = _deref(schema, defs)
    if "anyOf" in schema:
        return " or ".join(_type(one, defs) for one in schema["anyOf"])
    if "enum" in schema:
        return "one of " + ", ".join(f"`{v}`" for v in schema["enum"])
    if "const" in schema:
        return f"always `{schema['const']}`"
    if schema.get("type") == "array":
        each = _limits(schema.get("items", {}))
        return f"list of {_type(schema.get('items', {}), defs)}{each.replace(' (', ' (each ', 1)}"
    return schema.get("type", "any")


_LIMITS = (
    ("minimum", "at least {}"), ("maximum", "at most {}"),
    ("minItems", "{} items or more"), ("maxItems", "{} items or fewer"),
    ("pattern", "matching `{}`"), ("format", "format {}"),
)


def _limits(schema: dict) -> str:
    """A value's limits, those of each form it may take included."""
    said = []
    for one in (schema, *schema.get("anyOf", [])):
        low, high = one.get("minLength"), one.get("maxLength")
        if low is not None and high is not None:
            said.append(f"{low} to {high} characters")
        elif low is not None:
            said.append(f"shortest length {low}")
        elif high is not None:
            said.append(f"longest length {high}")
        said += [words.format(one[key]) for key, words in _LIMITS if key in one]
    return f" ({', '.join(said)})" if said else ""


def _inside(schema: dict, defs: dict) -> dict:
    """The object a value holds, itself or in a list, with its fields."""
    schema = _deref(schema, defs)
    if "properties" in schema:
        return schema
    for one in [*schema.get("anyOf", []), *([schema["items"]] if "items" in schema else [])]:
        if found := _inside(one, defs):
            return found
    return {}


def _fields(
    schema: dict, defs: dict, *, given: bool, indent: str = "", shared: tuple = (),
) -> list[str]:
    """One line a field. `given` is for an input, where being required and a default matter.
    `shared` holds (lines, link) for objects described once: one whose fields read exactly
    like that is linked instead."""
    lines = []
    required = schema.get("required", [])
    for name, raw in schema.get("properties", {}).items():
        one = _deref(raw, defs)
        said = _type(one, defs) + _limits(one)
        if given:
            said += ", required" if name in required else ", optional"
            if "default" in one and one["default"] is not None:
                default = one["default"]
                said += f", default `{str(default).lower() if isinstance(default, bool) else default}`"
        line = f"{indent}- `{name}`: {said}"
        if words := one.get("description"):
            line += f". {' '.join(words.split())}"
        below = _fields(_inside(one, defs), defs, given=given, shared=shared)
        link = next((link for same, link in shared if below == same), None)
        if link:
            line = f"{line.rstrip('.')}. Fields: {link}"
            below = []
        lines.append(line)
        lines += [f"{indent}  {inner}" for inner in below]
    return lines


# --- described once --------------------------------------------------------------------

_FILTER_LINK = "[the payment filter](#the-payment-filter)"
_PERIOD_LINK = "[the period](#the-period)"
_READ_ANSWER = ("more", "link", "link_omits", "ref")  # actions/results.py, Result
_READ_LINK = "[what every read answers with](#what-every-read-answers-with)"
_CHANGE_LINK = "[what every change answers](#what-every-change-answers)"


def _refused(model: type, values: dict) -> str:
    """The words a model is refused with for `values`, which break a rule across fields."""
    try:
        model.model_validate(values)
    except ValidationError as error:
        return error.errors()[0]["msg"].removeprefix("Value error, ")
    raise LookupError(f"{model.__name__} now takes {values}: the reference states a rule it no longer has")


def _shared_shapes(sent) -> tuple[tuple, list[str]]:
    """((lines, link) for each shared object, the section that describes them)."""
    tools = {tool.name: tool for tool in sent}
    filtered = tools["search_payments"].schema["properties"]["filter"]
    period_lines = _fields(filtered["properties"]["period"], {}, given=True)
    shared = ((period_lines, _PERIOD_LINK),)
    filter_lines = _fields(filtered, {}, given=True, shared=shared)
    shared += ((filter_lines, _FILTER_LINK),)
    read = get_action("search_payments").output_schema
    read_fields = {"properties": {name: dict(read["properties"][name]) for name in _READ_ANSWER}}
    read_fields["properties"]["ref"]["description"] = "An id made for this one answer"
    change = agent.WriteAnswer.model_json_schema()
    lines = [
        "## Described once",
        "",
        "### The payment filter",
        "",
        inspect.cleandoc(TransactionFilter.__doc__),
        "",
        *filter_lines,
        "",
        "A range of amounts the wrong way round is refused: "
        f"\"{_refused(AmountRange, {'min': 2, 'max': 1})}\".",
        "",
        "### The period",
        "",
        inspect.cleandoc(Period.__doc__),
        "",
        *period_lines,
        "",
        "Refused: none or more than one of the three, with "
        f"\"{_refused(Period, {})}\"; and a range the wrong way round, with "
        f"\"{_refused(Period, {'from': '2026-02-01', 'to': '2026-01-01'})}\".",
        "",
        "### What every read answers with",
        "",
        inspect.cleandoc(Result.__doc__),
        "",
        *_fields(read_fields, {}, given=False),
        "",
        "### What every change answers",
        "",
        inspect.cleandoc(agent.WriteAnswer.__doc__ or ""),
        "",
        *_fields(change, change.get("$defs", {}), given=False),
        "",
    ]
    return shared, lines


def _always(found) -> str:
    return "can be always allowed" if permissions._allowable(found) else "asks every time"


# --- the page --------------------------------------------------------------------------


def _fenced(text: str) -> list[str]:
    return ["```text", text, "```", ""]


def _cell(text: str) -> str:
    return " ".join(text.split()).replace("|", "\\|")


def _place(handler: type) -> str:
    path = handler.__module__.removeprefix(PACKAGE + ".").replace(".", "/") + ".py"
    return f"`{path}`, class `{handler.__name__}`"


def _bullets(names: list[str]) -> list[str]:
    return [f"- `{name}`" for name in names] or ["- No function of the app outside the actions."]


def _prompt_section() -> list[str]:
    listed = {name for _, _, files in PROMPTS for name, _ in files}
    there = {path.stem for path in Path(prompts.__file__).parent.glob("*.md")}
    if listed != there:
        raise LookupError(f"PROMPTS in {Path(__file__).name} and the folder differ: {sorted(listed ^ there)}")
    lines = [
        "## Prompts",
        "",
        "A name in braces, such as `{today}`, is filled in when the text is sent. "
        "The braces in `sorting_system` are part of its text.",
        "",
    ]
    for title, order, files in PROMPTS:
        lines += [f"### {title}", "", order, ""]
        for name, used in files:
            lines += [f"#### {name}", "", f"`prompts/{name}.md`. {used}", "", *_fenced(prompts.load(name))]
    lines += [
        "### A model that cannot call tools itself",
        "",
        "A model held to a grammar (the built-in one, and Ollama models without tool support) gets "
        "this after the chat's system message, followed by a line for each tool. "
        "It is in `chat/providers/constrained.py`, not in the prompts folder.",
        "",
        *_fenced(constrained.describe([]).strip()),
    ]
    return lines


def _tool_section(name: str, sent, shared: tuple) -> list[str]:
    found = get_action(name)
    handler = found.handler
    lines = [f"### {name}", "", sent.description.rstrip(".") + ".", ""]
    kind = "Read" if found.effect == "read" else f"Change that {_always(found)}"
    if found.chat_only:
        kind = "A question to the person, only in the app's chat; it changes nothing"
    lines += [f"{kind}. Defined in {_place(handler)}.", ""]
    lines += ["**Input**", ""]
    lines += _fields(sent.schema, {}, given=True, shared=shared) or ["Nothing."]
    lines += ["", "**Output**", ""]
    if found.chat_only:  # not the answer a read gives
        output = found.output_schema
        lines += _fields(output, output.get("$defs", {}), given=False)
        lines += ["", "The model is not told `transaction_ids`: the chat takes them out.", ""]
    elif found.effect == "read":
        output = found.output_schema
        own = {**output, "properties": {k: v for k, v in output["properties"].items() if k not in _READ_ANSWER}}
        lines += [*_fields(own, output.get("$defs", {}), given=False), f"- and {_READ_LINK}", ""]
    else:
        lines += [f"Exactly {_CHANGE_LINK}.", ""]
    if found.effect == "read":
        lines += ["**Runs**", "", *_bullets(_runs(handler, "run")), ""]
        return lines
    lines += ["**Runs when asked and when made**", "", *_bullets(_runs(handler, "from_agent", "apply")), ""]
    lines += ["**Runs after the change is made**", ""]
    words = follow_up_words(handler)
    if words is None:
        return [*lines, "Nothing more.", ""]
    return [*lines, words, "", *_bullets(reached(handler, "follow_up")), ""]


def build() -> str:
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    init_db(conn)
    sent = chat_tools.chat_tools(conn)  # as a model is sent them
    conn.close()
    hosted = SimpleNamespace(provider="openai")

    lines = [
        "# AI reference",
        "",
        "Tools are defined in `finance_copilot/actions/` and prompts in `finance_copilot/prompts/`.",
        f"This page is generated from them by `scripts/ai_reference.py`: do not edit it, run `{COMMAND}`.",
        "",
        "- [Prompts](#prompts)",
        "- [Assembled examples](#assembled-examples)",
        "- [Fixed replies](#fixed-replies)",
        "- [Chat tools](#chat-tools)",
        "- [Described once](#described-once)",
        "- [The tools one by one](#the-tools-one-by-one)",
        "- [Tools only for outside assistants](#tools-only-for-outside-assistants)",
        "",
        *_prompt_section(),
        *_assembled_section(),
        *_replies_section(),
        "## Chat tools",
        "",
        "Each runs Python functions of the app on the ledger on this computer, and none is a wrapper "
        "on a web API. The one model a tool reaches is the matching model, after some changes.",
        "A change is made only after the person approves it, unless Always allow covers it, and "
        "the rows it writes are recorded so that it can be undone (`finance_copilot/changes/`).",
        "Which changes can be always allowed is said for each, from the registry. A permission covers at most "
        "one payee and one other thing, such as a group, so a change to more than that still asks.",
        "What a tool runs is read from the source: every function of the app it mentions, directly "
        "or through a helper of the actions, some of them only for some inputs or only when one of the app's own screens uses it.",
        "",
        f"The chat gives a model at most {chat_tools.MAX_ROWS_GIVEN} rows of a result and counts the rest in `more`.",
        "A `search_payments` result can also have a `note`, and a change made at once has a `message` "
        "of its own: see [fixed replies](#fixed-replies).",
        "",
        "Size is the app's own careful estimate, in tokens, of what a tool's name, description and "
        "input schema add to a request. Providers count fewer, and a model held to a grammar is sent "
        "a shorter form.",
        "",
        "| Tool | Kind | Size | What it does |",
        "|---|---|---|---|",
    ]
    for tool in sent:
        found = get_action(tool.name)
        kind = "question" if found.chat_only else "read" if found.effect == "read" else f"change, {_always(found)}"
        lines.append(
            f"| [`{tool.name}`](#{tool.name}) | {kind} | {fit.tools_size([tool], hosted)} | {_cell(tool.description)} |")
    lines += [f"| **All {len(sent)}** | | **{fit.tools_size(sent, hosted)}** | |", ""]
    shared, described = _shared_shapes(sent)
    lines += described
    lines += ["## The tools one by one", ""]
    for tool in sent:
        lines += _tool_section(tool.name, tool, shared)

    lines += [
        "## Tools only for outside assistants",
        "",
        "A program connected over MCP is offered the chat's tools, except `ask_about_transactions`, and these. With its access set to read "
        "only, it is offered the reads alone.",
        "",
        "| Tool | Kind | Defined in | What it does |",
        "|---|---|---|---|",
    ]
    for tool in agent.tools("mcp", "change"):
        if tool.name not in chat_tools.NAMES:
            kind = "read" if tool.read_only else f"change, {_always(tool.action)}"
            lines.append(f"| `{tool.name}` | {kind} | {_place(tool.action.handler)} | {_cell(tool.summary)} |")
    return "\n".join(lines) + "\n"


def files() -> dict[Path, str]:
    """Everything the command writes."""
    return {PAGE: build(), **{KEPT / f"{name}.txt": text + "\n" for name, text in kept().items()}}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="write nothing; fail when a file is stale")
    args = parser.parse_args(argv)
    wanted = files()
    stale = [path for path, text in wanted.items()
             if not path.is_file() or path.read_text(encoding="utf-8") != text]
    over = [path for path in KEPT.glob("*.txt") if path not in wanted]
    if not args.check:
        for path in stale:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(wanted[path], encoding="utf-8", newline="\n")
        for path in over:
            path.unlink()
        return 0
    if not stale and not over:
        return 0
    named = ", ".join(sorted(str(path.relative_to(ROOT)) for path in [*stale, *over]))
    print(f"Out of date: {named}. Run: {COMMAND}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
