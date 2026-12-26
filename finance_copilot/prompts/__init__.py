"""The wording a model is told, one text file for each instruction.

A model reads a file whole, so nothing but the wording goes in one: the reasons for it are
comments beside the code that loads it. Words in braces are filled in by that code. What
needs the ledger is put together in code too. docs/ai-reference.md shows every file and
where it is used.
"""
from __future__ import annotations

from importlib import resources


def load(name: str) -> str:
    """The text of <name>.md, without the newline that ends the file."""
    return resources.files(__package__).joinpath(f"{name}.md").read_text(encoding="utf-8").removesuffix("\n")
