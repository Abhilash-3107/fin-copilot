"""A first message that is only a greeting. It needs no tools and nothing from the ledger."""
from __future__ import annotations

import unicodedata

# The whole message, whatever its case and punctuation. Anything more is a question.
_GREETINGS = frozenset({
    "hi", "hello", "hey", "hii", "yo", "namaste", "hi there", "hello there", "hey there",
    "good morning", "good afternoon", "good evening",
})


def is_greeting(text: str) -> bool:
    # Letters, marks and digits are words; punctuation and emoji only part them.
    words = "".join(c if unicodedata.category(c)[0] in "LMN" else " " for c in text.casefold())
    return " ".join(words.split()) in _GREETINGS
