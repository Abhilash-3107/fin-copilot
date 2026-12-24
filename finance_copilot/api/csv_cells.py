"""What every CSV download does to a cell."""
from __future__ import annotations

# A spreadsheet runs a cell that starts with one of these as a formula, and
# payees, notes and printed lines are text the user (or a stranger paying them)
# typed. A leading apostrophe makes the cell plain text; the apostrophe itself is
# not shown in a spreadsheet.
_FORMULA_STARTS = ("=", "+", "-", "@", "\t", "\r")


def csv_cell(value):
    """A cell safe to open in a spreadsheet. Numbers pass through as numbers."""
    if isinstance(value, str) and value.startswith(_FORMULA_STARTS):
        return "'" + value
    return value
