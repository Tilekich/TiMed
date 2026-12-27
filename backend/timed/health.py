import logging
from collections.abc import Callable
from threading import Lock
from typing import Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

router = APIRouter(prefix="/v1/health", tags=["health"])
logger = logging.getLogger(__name__)


class HealthStatus(BaseModel):
    status: Literal["ok", "unavailable", "schema_incompatible"]


class Readiness:
    """One check at a time, however many ask: the address is open and every check reads the whole schema.

    A request that had to wait shares a check only if it began after the request arrived, so an answer is
    never older than its question.
    """

    def __init__(self):
        self._lock = Lock()
        self._started = 0
        self._status: str | None = None

    def status(self, check: Callable[[], str]) -> str:
        arrived = self._started
        with self._lock:
            if self._started == arrived or self._status is None:
                self._started += 1
                self._status = None
                self._status = check()
            return self._status


@router.get("/live")
def live() -> HealthStatus:
    return HealthStatus(status="ok")


@router.get("/ready", responses={503: {"model": HealthStatus}})
def ready(request: Request, response: Response) -> HealthStatus:
    state = request.app.state

    def check() -> str:
        try:
            with state.database.transaction() as session:
                # Exercise the runtime role and migrated schema through the real pool.
                if not state.schema_contract.holds(session, fresh=True):
                    logger.error("The database schema is not one this server was tested with")
                    return "schema_incompatible"
                return "ok" if session.scalar(text("SELECT app.actor()")) is None else "unavailable"
        except SQLAlchemyError:
            return "unavailable"

    status = state.readiness.status(check)
    if status != "ok":
        response.status_code = 503
    return HealthStatus(status=status)
