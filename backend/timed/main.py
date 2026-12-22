from contextlib import asynccontextmanager

from fastapi import FastAPI

from timed.config import Settings
from timed.db import Database
from timed.health import router as health_router


def create_app(settings: Settings | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        database = Database(settings if settings is not None else Settings())
        app.state.database = database
        try:
            yield
        finally:
            database.close()

    app = FastAPI(title="TiMed", version="0.1.0", lifespan=lifespan)
    app.include_router(health_router)
    return app
