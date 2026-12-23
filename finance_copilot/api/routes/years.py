"""Years: a year's figures, and its evidence as a list and as a CSV file. Read only."""
from __future__ import annotations

import csv
import io
import sqlite3

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse

from finance_copilot.api.csv_cells import csv_cell
from finance_copilot.api.deps import get_db
from finance_copilot.db.queries.years import evidence, list_years, parse_year, summarize_year

router = APIRouter()

_COLUMNS = ["Group", "Date", "Payee", "Amount", "Category", "Subcategory", "Reference", "Account",
            "Statement line", "Checked"]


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
    """The evidence items, one row each. "Checked" is "no" for a best guess still waiting in Check."""
    year = _year(key)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(_COLUMNS)
    for group in evidence(conn, year):
        for i in group["items"]:
            writer.writerow(map(csv_cell, (
                group["label"], i["date"], i["payee"], i["amount"], i["category"], i["subcategory"], i["ref"],
                i["account"], i["line"], "no" if i["guess"] else "yes",
            )))
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f"attachment; filename=evidence-{year['key']}.csv"},
    )
