"""Turn refusals raised below the routes into plain 409 answers, whichever route hit them:
the month lock's, the statement bin's, and an action whose restore point could not be saved.

The database refuses a write into a closed month (migration 046 triggers) by aborting with
the message 'month_closed'; the queries refuse earlier, naming the month, with MonthConflict.
Either way nothing is committed: the route's connection (api/deps.get_db) is closed on the
way out, which rolls back whatever the request had started.
"""
from __future__ import annotations

import math
import sqlite3

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from finance_copilot.actions.errors import ActionError
from finance_copilot.db.queries.months import CLOSED_PAYMENT_MESSAGE, MonthConflict
from finance_copilot.db.queries.statement_bin import BinError
from finance_copilot.db.restore_points import RestorePointError

_ACTION_STATUS = {"not_found": 404, "unknown_action": 404, "invalid_input": 422, "conflict": 409, "month_closed": 409}


def _sayable(number: float):
    return number if math.isfinite(number) else str(number)


def install(app: FastAPI) -> None:
    # FastAPI's own answer repeats what was sent, and Infinity or NaN cannot be written
    # as JSON: the refusal would be a crash.
    @app.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, exc: RequestValidationError):
        return JSONResponse(
            status_code=422, content={"detail": jsonable_encoder(exc.errors(), custom_encoder={float: _sayable})})

    @app.exception_handler(ActionError)
    async def action_error(request: Request, exc: ActionError):
        return JSONResponse(
            status_code=_ACTION_STATUS[exc.code], content={"detail": exc.message, "code": exc.code, **exc.extra})

    @app.exception_handler(MonthConflict)
    async def month_conflict(request: Request, exc: MonthConflict):
        return JSONResponse(status_code=409, content={"detail": exc.detail, "code": exc.code, **exc.extra})

    @app.exception_handler(BinError)
    async def bin_error(request: Request, exc: BinError):
        status = 404 if exc.code == "not_in_bin" else 409
        return JSONResponse(status_code=status, content={"detail": exc.detail, "code": exc.code})

    # 409, not 500: the page shows the reason of a refusal and hides that of a crash.
    @app.exception_handler(RestorePointError)
    async def restore_point_error(request: Request, exc: RestorePointError):
        return JSONResponse(status_code=409, content={"detail": str(exc), "code": "restore_point_failed"})

    @app.exception_handler(sqlite3.IntegrityError)
    async def integrity_error(request: Request, exc: sqlite3.IntegrityError):
        if str(exc) == "month_closed":
            return JSONResponse(
                status_code=409, content={"detail": CLOSED_PAYMENT_MESSAGE, "code": "month_closed"}
            )
        # Any other constraint failure keeps today's behaviour: an unhandled 500.
        raise exc
