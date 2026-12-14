"""Turn the month lock's refusals into plain 409 answers, whichever route hit them.

The database refuses a write into a closed month (migration 046 triggers) by aborting with
the message 'month_closed'; the queries refuse earlier, naming the month, with MonthConflict.
Either way nothing is committed: the route's connection (api/deps.get_db) is closed on the
way out, which rolls back whatever the request had started.
"""
from __future__ import annotations

import sqlite3

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from finance_copilot.db.queries.months import CLOSED_PAYMENT_MESSAGE, MonthConflict


def install(app: FastAPI) -> None:
    @app.exception_handler(MonthConflict)
    async def month_conflict(request: Request, exc: MonthConflict):
        return JSONResponse(status_code=409, content={"detail": exc.detail, "code": exc.code, **exc.extra})

    @app.exception_handler(sqlite3.IntegrityError)
    async def integrity_error(request: Request, exc: sqlite3.IntegrityError):
        if str(exc) == "month_closed":
            return JSONResponse(
                status_code=409, content={"detail": CLOSED_PAYMENT_MESSAGE, "code": "month_closed"}
            )
        # Any other constraint failure keeps today's behaviour: an unhandled 500.
        raise exc
