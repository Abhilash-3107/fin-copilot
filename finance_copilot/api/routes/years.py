"""Years: a year's figures, and its evidence as a list and as a CSV file. Read only."""
from __future__ import annotations

import csv
import io
import sqlite3

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse

from finance_copilot.api.csv_cells import csv_cell
from finance_copilot.api.deps import get_db
from finance_copilot.db.queries.years import evidence_rows, list_years, parse_year, summarize_year

router = APIRouter()

_COLUMNS = ["Group", "Date", "Payee", "Amount", "Direction", "Category", "Subcategory", "Reference", "Account",
            "Statement line", "Best guess"]


def _year(key: str) -> dict:
    year = parse_year(key)
    if year is None:
        raise HTTPException(status_code=422, detail="A year is written as 2026 or 2026-27")
    return year


@router.get("")
def get_years(conn: sqlite3.Connection = Depends(get_db)):
    return {"years": list_years(conn)}


@router.get("/{key}")
def get_year(key: str, conn: sqlite3.Connection = Depends(get_db)):
    return summarize_year(conn, _year(key))


@router.get("/{key}/evidence.csv")
def get_evidence_csv(key: str, conn: sqlite3.Connection = Depends(get_db)):
    """The evidence, came_back included, one row each. "Best guess" is "yes" while it waits in Check."""
    year = _year(key)
    buf = io.StringIO()
    buf.write("\ufeff")  # Excel reads a CSV without one in the machine's own code page
    writer = csv.writer(buf)
    writer.writerow(_COLUMNS)
    for group, i, way in evidence_rows(conn, year):
        writer.writerow(map(csv_cell, (
            group["label"], i["date"], i["payee"], i["amount"], way, i["category"], i["subcategory"], i["ref"],
            i["account"], i["line"], "yes" if i["guess"] else "no",
        )))
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f"attachment; filename=evidence-{year['key']}.csv"},
    )
