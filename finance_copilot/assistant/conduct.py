"""What every assistant is told, over any front door.

Kept short and self-contained: one client keeps only the first 512 characters of the
server's instructions (test_assistant_endpoint holds it to that). No ledger text ever
goes in here.
"""
from __future__ import annotations

from finance_copilot.prompts import load

CONDUCT = load("conduct")
