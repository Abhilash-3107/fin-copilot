"""Tool calls for models that cannot make them themselves: every step is one JSON object,
a tool call or an answer, and a grammar made from the schema holds the model to it.

The tools are described in the system message, never passed to the model's template.
"""
from __future__ import annotations

import json
import re

from finance_copilot.chat.providers import common
from finance_copilot.chat.types import Message, Tool, ToolCall
from finance_copilot.pipeline import llm

_HOW = """\
Reply with exactly one JSON object and nothing else, in one of two forms:
{"tool": "<name>", "arguments": {...}} to use a tool; its result comes back to you.
{"answer": "<text>"} to reply to the person.

In the arguments, leave out what you do not need. Tools (a ? marks an optional argument):"""


def schema_for(tools: list[Tool]) -> dict:
    def step(properties: dict) -> dict:
        return {"type": "object", "properties": properties, "required": list(properties),
                "additionalProperties": False}

    steps = [step({"tool": {"const": t.name}, "arguments": t.grammar or t.schema}) for t in tools]
    steps.append(step({"answer": {"type": "string"}}))
    return {"anyOf": steps}


def _signature(schema: dict, named: dict[str, str]) -> str:
    """A schema in a few characters: {month?: string, direction?: "in"|"out"}."""
    key = json.dumps({k: v for k, v in schema.items() if k not in ("description", "default")}, sort_keys=True)
    if key in named:
        return named[key]
    if "anyOf" in schema:
        return "|".join(_signature(s, named) for s in schema["anyOf"])
    if "enum" in schema:
        return "|".join(json.dumps(v) for v in schema["enum"])
    kind = schema.get("type", "any")
    if kind == "array":
        return f"{_signature(schema['items'], named)}[]"
    if kind == "object":
        fields = []
        for name, one in schema.get("properties", {}).items():
            mark = "" if name in schema.get("required", []) else "?"
            note = f" ({one['description']})" if one.get("description") else ""
            fields.append(f"{name}{mark}: {_signature(one, named)}{note}")
        return "{" + ", ".join(fields) + "}"
    if schema.get("format") == "date":
        return "YYYY-MM-DD"
    return kind


def _repeated(tools: list[Tool]) -> list[tuple[str, str, dict]]:
    """(key, name, schema) for each object that more than one place takes, such as the
    filter, so it is described once. Inner ones first."""
    seen: dict[str, list] = {}

    def walk(name: str, schema: dict) -> None:
        for field, one in schema.get("properties", {}).items():
            walk(field, one)
        for one in [*schema.get("anyOf", []), *([schema["items"]] if "items" in schema else [])]:
            walk(name, one)
        if schema.get("type") == "object" and schema.get("properties"):
            key = json.dumps(
                {k: v for k, v in schema.items() if k not in ("description", "default")}, sort_keys=True)
            seen.setdefault(key, [name, schema, 0])[2] += 1

    for tool in tools:
        for field, one in tool.schema.get("properties", {}).items():
            walk(field, one)
    out, taken = [], set()
    for key, (name, schema, times) in seen.items():
        if times < 2 or len(key) < 200:
            continue
        title = name[:1].upper() + name[1:]
        while title in taken:
            title += "2"
        taken.add(title)
        out.append((key, title, schema))
    return out


def describe(tools: list[Tool]) -> str:
    named: dict[str, str] = {}
    types = []
    for key, name, schema in _repeated(tools):
        types.append(f"{name} = {_signature(schema, named)}")
        named[key] = name
    lines = [_HOW]
    for tool in tools:
        lines.append(f"- {tool.name} {_signature(tool.schema, named)}: {tool.description}")
    if types:
        lines += ["Types used above:", *types]
    return "\n".join(lines)


def _written(value: object) -> str:
    """JSON with "<" escaped, as a tool result is, so that nothing said before can write
    the markers a chat template frames a message with."""
    return json.dumps(value, ensure_ascii=False).replace("<", "\\u003c")


def messages_for(messages: list[Message], tools: list[Tool]) -> list[dict]:
    """The conversation as a model without tool support reads it.

    A result goes in a user message between tool_response marks, which is what Qwen's
    template makes of the tool role, and reaches a model whose template has no tool role."""
    out = []
    for m in messages:
        if m.role == "system":
            out.append({"role": "system", "content": f"{m.content}\n\n{describe(tools)}"})
        elif m.role == "tool":
            out.append({"role": "user", "content": f"<tool_response>\n{m.content}\n</tool_response>"})
        elif m.tool_calls:
            steps = "\n".join(_written({"tool": c.name, "arguments": c.arguments}) for c in m.tool_calls)
            out.append({"role": "assistant", "content": steps})
        elif m.role == "assistant":
            out.append({"role": "assistant", "content": _written({"answer": m.content})})
        else:
            out.append({"role": m.role, "content": m.content})
    return out


# The name of the call that stands for a reply nothing could be read from. It is no
# tool: the loop tells the model, and the person is shown nothing of it.
UNREADABLE = "unreadable_reply"

_THOUGHT = r"(?:\s*<think>(?:(?!</think>).)*</think>)*\s*"
_ANSWER_START = re.compile(rf'\A{_THOUGHT}\{{\s*"answer"\s*:\s*"', re.DOTALL)
_TOOL_START = re.compile(r'\{\s*"tool"\s*:\s*"([^"]*)"')
_ESCAPES = {'"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}
_HEX = set("0123456789abcdefABCDEF")


def _objects(text: str):
    """Every JSON object that starts somewhere in `text`."""
    reader = json.JSONDecoder(parse_int=common.number)
    for found in re.finditer(r"\{", text):
        try:
            value, _ = reader.raw_decode(text, found.start())
        except (ValueError, RecursionError):
            continue
        if isinstance(value, dict):
            yield value


class Decoder:
    """Takes the model's JSON as it is written and gives back the answer's text as it
    becomes readable, never the JSON around it."""

    def __init__(self):
        self.raw = ""
        self.text: list[str] = []
        self._at: int | None = None  # the next unread character of the answer's string
        self._closed = False

    def feed(self, piece: str) -> str:
        self.raw += piece
        if self._at is None:
            found = _ANSWER_START.match(self.raw)
            if not found:
                return ""
            self._at = found.end()
        out = []
        while not self._closed and self._at < len(self.raw):
            char = self.raw[self._at]
            if char == '"':
                self._closed = True
            elif char != "\\":
                out.append(char)
                self._at += 1
            else:
                decoded = self._escape()
                if decoded is None:
                    break  # the rest of the escape has not arrived
                out.append(decoded)
        new = "".join(out)
        self.text.append(new)
        return new

    def _escape(self) -> str | None:
        rest = self.raw[self._at + 1:]
        if not rest:
            return None
        if rest[0] != "u":
            self._at += 2
            return _ESCAPES.get(rest[0], rest[0])
        digits = rest[1:5]
        if not set(digits) <= _HEX:
            self._at += 2
            return "u"
        if len(digits) < 4:
            return None
        code = int(digits, 16)
        length = 6
        if 0xD800 <= code < 0xDC00:  # the first half of a pair: wait for the second
            pair = self.raw[self._at + 6:self._at + 12]
            if len(pair) < 6 and "\\u".startswith(pair[:2]) and set(pair[2:]) <= _HEX:
                return None
            if pair.startswith("\\u") and len(pair) == 6 and set(pair[2:]) <= _HEX:
                low = int(pair[2:], 16)
                if 0xDC00 <= low < 0xE000:
                    code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
                    length = 12
        self._at += length
        return "\ufffd" if 0xD800 <= code < 0xE000 else chr(code)

    def finish(self) -> tuple[str, tuple[ToolCall, ...]]:
        """(the answer's text, the tool calls) once the model has stopped. Both empty when
        it wrote nothing."""
        if self._at is not None:
            return "".join(self.text), ()
        rest = llm._strip_code_fence(re.sub(rf"\A{_THOUGHT}", "", self.raw, flags=re.DOTALL)).strip()
        for step in _objects(common.shallow(rest)):
            if isinstance(step.get("answer"), str):
                return step["answer"], ()  # after other text, or inside a code fence
            if isinstance(step.get("tool"), str):
                arguments = step.get("arguments", {})
                if not isinstance(arguments, dict):
                    arguments = json.dumps(arguments)
                return "", (common.tool_call(0, step["tool"], arguments),)
        thinking = "<think>" in rest or "</think>" in rest
        if not thinking and (found := _TOOL_START.search(rest)):
            # Cut off: a call whose arguments cannot be read.
            return "", (common.tool_call(0, found.group(1), self.raw),)
        if thinking or "{" in rest:
            return "", (common.tool_call(0, UNREADABLE, self.raw),)
        return rest, ()  # not held to the grammar: plain words
