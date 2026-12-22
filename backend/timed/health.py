from typing import Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

router = APIRouter(prefix="/v1/health", tags=["health"])


class HealthStatus(BaseModel):
    status: Literal["ok", "unavailable"]


@router.get("/live")
def live() -> HealthStatus:
    return HealthStatus(status="ok")


@router.get("/ready", responses={503: {"model": HealthStatus}})
def ready(request: Request, response: Response) -> HealthStatus:
    try:
        with request.app.state.database.transaction() as session:
            # Exercise the runtime role and migrated schema through the real pool.
            if session.scalar(text("SELECT app.actor()")) is None:
                return HealthStatus(status="ok")
    except SQLAlchemyError:
        pass
    response.status_code = 503
    return HealthStatus(status="unavailable")
