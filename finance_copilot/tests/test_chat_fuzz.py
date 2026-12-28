"""Seeded random turns over the made-up ledger with secret numbers in it: in amounts,
balances, notes, merchants and names. A hosted model calls the tools at random, with the
names it has seen among its arguments, and no secret may be in anything it is sent. A change
ends its turn; it is then approved (with rows left out), declined, undone or left to wait,
and what became of it is sent too.

A longer run: FC_FUZZ_SEED=1 FC_FUZZ_SECONDS=50 pytest tests/test_chat_fuzz.py
"""
from __future__ import annotations

import json
import os
import random
import re
import time

from finance_copilot import changes
from finance_copilot.actions import ActionError
from finance_copilot.chat import asked, tools
from finance_copilot.chat.amounts import MONEY, Hidden, Names
from finance_copilot.chat.fit import Fitted
from finance_copilot.chat.fixture import TODAY, fixture_ledger
from finance_copilot.chat.loop import run_turn
from finance_copilot.chat.prompt import system_prompt
from finance_copilot.chat.turn import history
from finance_copilot.chat.types import Message, Reply, TextDelta, ToolCall, ToolFinished
from finance_copilot.db.queries.annotations import guess_condition
from finance_copilot.db.queries.app_settings import get_confidence_threshold
from finance_copilot.pipeline.pairing import check_can_pair

CHANGES = set(tools.CHANGES)
NOTES = ["{} for cab", "rent {}", "Rs{}", "{}/-", "\u20b9 {}", "$ {}", "UPI-RAM-{}-OK", "advance {}", "{} each x3",
         "EMI {}/12", "AMT{}", "({})", "owes {}, paid {}", "{}.50", "bal:{}", "Ph {}", "{} payments", "AMOUNT_{}",
         "{}rs", "{} rupaye", "Day 12:{}", "Mar 12 {}", "10/12/{}", "{} pm", "FY {}", "{} debit", "{}'12 Mar 2026"]
LEDGERS = 30


def _secret(random_):
    while True:
        number = str(random_.randint(31_000, 989_999))
        if not number.startswith(("19", "20")):  # could be read as a year
            return number


def _note(random_, secrets):
    form = random_.choice(NOTES)
    values = [_secret(random_) for _ in range(form.count("{}"))]
    secrets.update(values)
    return form.format(*values)


def _ledger(random_):
    conn, secrets = fixture_ledger(), set()
    for (txn,) in conn.execute("SELECT id FROM transactions").fetchall():
        amount, balance = _secret(random_), _secret(random_)
        secrets |= {amount, balance}
        conn.execute("UPDATE transactions SET amount=?, running_balance=?, user_note=? WHERE id=?",
                     (float(amount) + 0.5, float(balance) + 0.25,
                      _note(random_, secrets) if random_.random() < 0.5 else None, txn))
        if random_.random() < 0.3:
            conn.execute("UPDATE annotations SET merchant=? WHERE transaction_id=?",
                         ("P " + _note(random_, secrets), txn))
    for table in ("people", "transaction_groups", "accounts"):
        for (row,) in conn.execute(f"SELECT id FROM {table}").fetchall():
            conn.execute(f"UPDATE {table} SET name=? WHERE id=?", ("N " + _note(random_, secrets), row))
    sub = conn.execute("SELECT id FROM categories WHERE parent_id IS NOT NULL LIMIT 1").fetchone()[0]
    conn.execute("UPDATE categories SET name=? WHERE id=?", ("Sub " + _note(random_, secrets), sub))
    # Some labels are the model's own guesses, so that confirming one is proposed too.
    conn.execute("UPDATE annotations SET source='model', confidence=0.3 WHERE rowid % 3 = 0")
    pair = _pair(conn)
    conn.commit()
    return conn, secrets, pair


def _pair(conn):
    """Two payments made into one that can be paired, so that pairing is proposed too."""
    sides = ("SELECT t.id, s.account_id, t.amount, t.txn_date FROM transactions t "
             "JOIN statements s ON s.id = t.statement_id WHERE t.debit_credit = ?")
    for debit, account, amount, day in conn.execute(sides, ("debit",)).fetchall():
        for credit, other, was_amount, was_day in conn.execute(sides, ("credit",)).fetchall():
            if account == other:
                continue
            # Without the labels the person gave them, which pairing would not write over.
            conn.execute("DELETE FROM annotations WHERE transaction_id IN (?, ?)", (debit, credit))
            put = "UPDATE transactions SET amount=?, txn_date=? WHERE id=?"
            conn.execute(put, (amount, day, credit))
            if check_can_pair(conn, debit, credit):
                return debit, credit
            conn.execute(put, (was_amount, was_day, credit))
    raise AssertionError("nothing in the made-up ledger can be paired")


class Model:
    provider, model, hosted, context_tokens, constrained = "openai", "m", True, None, False

    def __init__(self, random_, conn, secrets, pair, seen):
        self.random, self.secrets, self.pair, self.seen = random_, set(secrets), pair, seen
        self.left, self.local = 0, False
        one = lambda sql: [r[0] for r in conn.execute(sql)]  # noqa: E731
        self.txns = one("SELECT id FROM transactions LIMIT 60")
        condition, params = guess_condition(get_confidence_threshold(conn))
        self.guesses = [r[0] for r in conn.execute(
            f"SELECT t.id FROM transactions t LEFT JOIN annotations a ON a.transaction_id = t.id WHERE {condition}",
            params)]
        self.groups, self.people = one("SELECT id FROM transaction_groups"), one("SELECT id FROM people")
        self.accounts = one("SELECT id FROM accounts")
        self.parents = one("SELECT id FROM categories WHERE parent_id IS NULL")

    def _check(self, messages, offered):
        for m in messages:
            if m.role == "user":
                continue
            text = m.content + " " + " ".join(json.dumps(c.arguments, ensure_ascii=False) for c in m.tool_calls)
            for number in re.finditer(r"(?<![A-Za-z0-9_])\d[\d,]*|\d{4,}", re.sub(r"AMOUNT_\d+", "", text)):
                if number[0].replace(",", "") in self.secrets:
                    self.seen["leaks"].setdefault((m.role, m.tool_name), text[max(0, number.start() - 60):][:120])
        for tool in offered:
            grammar = json.dumps(tool.grammar or {}, ensure_ascii=False)
            for secret in self.secrets:
                if secret in grammar:
                    self.seen["leaks"].setdefault(("grammar", tool.name), secret)

    def _value(self, key, schema, names):
        r = self.random
        if r.random() < 0.3 and names:
            return r.choice(["{}", "-{}", "\u20b9{}", "x {}"]).format(r.choice(names))
        ids = {"transaction_ids": self.txns, "transaction_id": self.txns, "with_transaction_id": self.txns,
               "id": self.groups + self.people + self.txns, "group_id": self.groups, "person": self.people,
               "account": self.accounts, "parent_id": self.parents}.get(key)
        if ids and schema.get("type") != "array":
            return r.choice(ids)
        if "enum" in schema:
            return r.choice(schema["enum"])
        if "anyOf" in schema:
            return self._value(key, r.choice(schema["anyOf"]), names)
        kind = schema.get("type")
        if kind == "object":
            return {k: self._value(k, v, names) for k, v in schema.get("properties", {}).items()
                    if k in schema.get("required", []) or r.random() < 0.25}
        if kind == "array":
            return [r.choice(ids) if ids else self._value(key, schema["items"], names) for _ in range(r.randint(1, 2))]
        if kind in ("number", "integer"):
            return r.choice([5, 2026, 100])
        if kind == "boolean":
            return True
        if key == "month":
            return r.choice(["2026-03", "April"])
        if key in ("category", "categories"):
            return "Food & Dining"
        return r.choice(["a", "Groceries", "new name"])

    def _arguments(self, tool, names):
        """Mostly at random; sometimes what the harder changes need to go through."""
        if self.random.random() < 0.5:
            if tool.name == "set_category":
                return {"category": "Food & Dining", "transaction_ids": self.random.sample(self.txns, 3)}
            if tool.name == "confirm_guess":
                return {"transaction_ids": [self.random.choice(self.guesses)]}
            if tool.name == "pair_movements":
                return {"transaction_id": self.pair[0], "with_transaction_id": self.pair[1]}
            if tool.name == "create_subcategory":
                return {"parent_id": self.random.choice(self.parents), "name": f"Kind {self.random.choice('abcdef')}"}
        return self._value("", tool.schema, names) if self.random.random() < 0.8 else {}

    def complete(self, messages, offered, *, deadline):
        if not self.local:
            self._check(messages, offered)
        names = list(dict.fromkeys(re.findall(r"AMOUNT_\d+", " ".join(m.content for m in messages))))
        if self.left <= 0:
            text = "You have " + ", ".join(self.random.sample(names, min(6, len(names)))) + " there."
            for i in range(0, len(text), 7):
                yield TextDelta(text[i:i + 7])
            yield Reply(text)
            return
        self.left -= 1
        calls = []
        for i in range(3):
            tool = self.random.choice(offered)
            calls.append(ToolCall(f"c{self.left}_{i}", tool.name, self._arguments(tool, names)))
        yield Reply("", tuple(calls))


def _money(value, out, key=""):
    """The sums a result holds, which are secrets too."""
    if isinstance(value, dict):
        for k, v in value.items():
            _money(v, out, k)
    elif isinstance(value, list):
        for v in value:
            _money(v, out, key)
    elif isinstance(value, int | float) and not isinstance(value, bool) and key in MONEY and abs(value) >= 1000:
        out.add(str(abs(int(value))))


def _answer(random_, conn, change_id, seen):
    """The person's answer to a change. Whether the turn goes on from it."""
    choice = random_.random()
    if choice < 0.15:
        return False  # left to wait
    try:
        if choice < 0.3:
            changes.decide(conn, change_id, False)
            return False
        detail = changes.get_change(conn, change_id)
        rows = [r["transaction_id"] for r in detail["rows"] if r.get("transaction_id")]
        left = [rows[0]] if detail["can_leave_out"] and random_.random() < 0.7 else []
        changes.decide(conn, change_id, True, without=left)
        seen["decided"] += 1
        seen["left_out"] += bool(left)
        if detail["origin"] == "chat" and random_.random() < 0.2:
            changes.undo(conn, change_id)
    except (ActionError, KeyError):
        conn.rollback()
        return False
    return True


def _conversation(random_, seen):
    """One ledger, four turns of one conversation."""
    conn, secrets, pair = _ledger(random_)
    model = Model(random_, conn, secrets, pair, seen)
    offered, stored, turns = tools.chat_tools(conn), "{}", []

    def run(name, arguments):
        try:
            result = tools.run(conn, name, arguments, conversation_id="conv")
            seen["worked"].add(name)
        finally:
            conn.rollback()
        _money(result, model.secrets)
        return result

    for _ in range(4):
        names = Names(json.loads(stored))
        model.left = 3
        # Some turns go to a model on this machine, whose answers the hosted one is sent later.
        model.local = random_.random() < 0.3
        hide = str if model.local else names.hide_text
        provider = model if model.local else Hidden(Fitted(model), names)
        question, added = "what about it?", []
        while True:
            # What became of earlier changes is added, as the app adds it.
            added += asked.news(conn, [m for turn_ in [*turns, added] for m in turn_])
            said = history(system_prompt(conn, TODAY, hide), [*turns, added], question)
            events = list(run_turn(provider, said, offered, run=run, end_on_waiting=True))
            done = events[-1]
            shown = "".join(e.text for e in events if isinstance(e, TextDelta))
            if done.stopped == "answered" and shown != done.text:
                seen["wrong"].setdefault("stream", (shown[-200:], done.text[-200:]))
            if "AMOUNT_" in done.text and not model.local:
                seen["wrong"].setdefault("unfilled", done.text[:300])
            seen["failed"] += sum(isinstance(e, ToolFinished) and e.error for e in events)
            added += [*([Message("user", question)] if question else []), *done.messages]
            if done.stopped != "waiting":
                break
            change = next((e.result["change_id"] for e in events
                           if isinstance(e, ToolFinished) and e.result.get("status") == "waiting"), None)
            # A question alone leaves nothing to decide or go on from.
            if change is None or not _answer(random_, conn, change, seen):
                break
            question, model.left = None, random_.randint(0, 2)
        turns.append(added)
        stored = json.dumps(names.entries)
    conn.close()


def test_no_secret_reaches_a_hosted_model(monkeypatch):
    monkeypatch.setenv("FC_TODAY", TODAY.isoformat())
    seed, seconds = int(os.environ.get("FC_FUZZ_SEED", "7")), float(os.environ.get("FC_FUZZ_SECONDS", "0"))
    random_ = random.Random(seed)
    seen = {"leaks": {}, "wrong": {}, "worked": set(), "failed": 0, "decided": 0, "left_out": 0}
    end, ledgers = time.monotonic() + seconds, 0
    while ledgers < LEDGERS or time.monotonic() < end:
        _conversation(random_, seen)
        ledgers += 1
    print(f"ledgers {ledgers}, tools that worked {len(seen['worked'])}, calls refused or failed {seen['failed']}, "
          f"never worked {sorted(set(tools.NAMES) - seen['worked'])}")
    print(f"approved {seen['decided']}, with a row left out {seen['left_out']}")
    assert not seen["leaks"] and not seen["wrong"]
    assert seen["decided"] and seen["left_out"]
    assert CHANGES <= seen["worked"], CHANGES - seen["worked"]
